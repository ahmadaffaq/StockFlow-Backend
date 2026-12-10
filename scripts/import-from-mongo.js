if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
// One-off import of the legacy MongoDB data into the Supabase Postgres schema.
//
//   npm run db:import-mongo                 dry run: read, convert, validate, report. Writes nothing.
//   npm run db:import-mongo -- --apply      write everything in ONE transaction (all or nothing)
//
// Options
//   --skip-orphans   drop rows whose foreign keys point at records that no longer exist
//   --mongo-db NAME  database name when it is not part of MONGO_URI
//   --default-business ID  assign rows with no tenantId (data from before multi-tenancy)
//                    to this business (its _id in the MongoDB `businesses` collection)
//
// Needs MONGO_URI (source) and DATABASE_URL (target). The target tables must be empty.
const { MongoClient } = require('mongodb');
const db = require('../db/pool');
const { IMPORT_PLAN, transformDocument, findOrphans } = require('./lib/mongoImport');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const skipOrphans = args.includes('--skip-orphans');
const mongoDbName = args.includes('--mongo-db') ? args[args.indexOf('--mongo-db') + 1] : process.env.MONGO_DB_NAME;
const defaultTenantId = args.includes('--default-business') ? args[args.indexOf('--default-business') + 1] : process.env.IMPORT_DEFAULT_BUSINESS_ID;

function printTarget(label, target) {
  console.log(`${label}: ${target.host || '(unset)'}${target.database ? ` / ${target.database}` : ''}`);
}

async function main() {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.MONGODB_URL;
  if (!mongoUri) throw new Error('MONGO_URI is required (the MongoDB database to read from)');
  if (!db.getDatabaseUrl()) throw new Error('DATABASE_URL is required (the Supabase Postgres database to write to)');

  const mongo = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 8000 });
  await mongo.connect();
  try {
    const source = mongoDbName ? mongo.db(mongoDbName) : mongo.db();
    printTarget('Source (MongoDB)', { host: new URL(mongoUri).hostname, database: source.databaseName });
    printTarget('Target (Postgres)', db.describeTarget());
    console.log(apply ? '\nMode: APPLY (writes in a single transaction)\n' : '\nMode: DRY RUN (nothing is written)\n');

    const available = new Set((await source.listCollections().toArray()).map(entry => entry.name));
    const converted = {};
    const rowsByCollection = {};
    const idsByCollection = {};
    const problems = [];

    for (const { collection, Model } of IMPORT_PLAN) {
      const raw = available.has(collection) ? await source.collection(collection).find({}).toArray() : [];
      const docs = [];
      for (const document of raw) {
        const data = transformDocument(Model, document, { defaultTenantId });
        const doc = new Model(data);
        try {
          await doc.validate();
          docs.push(doc);
        } catch (error) {
          problems.push({ collection, id: data._id, problem: error.message });
        }
      }
      converted[collection] = docs;
      rowsByCollection[collection] = docs.map(doc => doc.toObject());
      idsByCollection[collection] = new Set(docs.map(doc => String(doc._id)));
      console.log(`${collection.padEnd(18)} read ${String(raw.length).padStart(6)}   valid ${String(docs.length).padStart(6)}${available.has(collection) ? '' : '   (collection not found)'}`);
    }

    const orphans = findOrphans(idsByCollection, rowsByCollection);
    if (orphans.length) {
      console.log(`\n${orphans.length} row(s) reference records that do not exist:`);
      for (const orphan of orphans.slice(0, 20)) console.log(`  ${orphan.collection} ${orphan.id}: ${orphan.field} -> missing in ${orphan.missingIn}`);
      if (orphans.length > 20) console.log(`  ...and ${orphans.length - 20} more`);
    }
    if (problems.length) {
      console.log(`\n${problems.length} row(s) failed validation:`);
      for (const problem of problems.slice(0, 20)) console.log(`  ${problem.collection} ${problem.id}: ${problem.problem}`);
      if (problems.length > 20) console.log(`  ...and ${problems.length - 20} more`);
    }

    const blocked = problems.length > 0 || (orphans.length > 0 && !skipOrphans);
    if (!apply) {
      if (blocked) {
        console.log('\nFix the issues above (or pass --skip-orphans for orphaned rows) before running with --apply.');
        process.exitCode = 1;
      } else {
        console.log('\nDry run clean. Back up both databases, then run again with --apply.');
      }
      return;
    }
    if (blocked) throw new Error('Refusing to write while validation problems or orphaned rows exist');

    // Drop orphaned rows only when explicitly asked.
    const orphanKeys = new Set(orphans.map(orphan => `${orphan.collection}:${orphan.id}`));
    const session = await db.startSession();
    await session.startTransaction();
    try {
      for (const { Model } of IMPORT_PLAN) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${Model.table}`);
        if (rows[0].n > 0) throw new Error(`Target table ${Model.table} is not empty; the import expects an empty database`);
      }
      const written = {};
      for (const { collection, Model } of IMPORT_PLAN) {
        const docs = converted[collection].filter(doc => !orphanKeys.has(`${collection}:${doc._id}`));
        await Model.insertMany(docs, { session });
        written[collection] = docs.length;
        console.log(`${collection.padEnd(18)} wrote ${String(docs.length).padStart(6)}`);
      }
      for (const { collection, Model } of IMPORT_PLAN) {
        const { rows } = await session.client.query(`SELECT count(*)::int AS n FROM ${Model.table}`);
        if (rows[0].n !== written[collection]) throw new Error(`Row count mismatch in ${Model.table}: wrote ${written[collection]}, found ${rows[0].n}`);
      }
      await session.commitTransaction();
      console.log('\nImport committed. Row counts match what was written.');
    } catch (error) {
      await session.abortTransaction().catch(() => {});
      console.error('\nImport rolled back; the target database was not changed.');
      throw error;
    } finally {
      await session.endSession();
    }
  } finally {
    await mongo.close();
    await db.close();
  }
}

main().catch(error => { console.error('Import failed:', error.message); process.exitCode = 1; });
