if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const { MongoClient, ObjectId } = require('mongodb');

const collections = [
  'users', 'products', 'sales', 'purchaseorders', 'vendors', 'customers',
  'customerpayments', 'customerledgers', 'accounts', 'journalentries',
  'generalledgers', 'auditlogs'
];

async function main() {
  const args = process.argv.slice(2);
  const flag = name => args.includes(name);
  const value = name => args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const targetDatabase = value('--target-database');
  const businessName = value('--business-name')?.trim();
  if (!process.env.MONGO_URI || !targetDatabase || !businessName) {
    throw new Error('Required: MONGO_URI, --target-database=<database>, --business-name=<name>. Default mode is read-only dry run.');
  }

  const client = new MongoClient(process.env.MONGO_URI);
  await client.connect();
  try {
    const db = client.db();
    if (db.databaseName !== targetDatabase) {
      throw new Error(`Target mismatch: URI selects database "${db.databaseName}", but confirmation names "${targetDatabase}"`);
    }
    const businesses = db.collection('businesses');
    const businessCount = await businesses.countDocuments();
    const existingTenants = [];
    const counts = {};
    for (const name of collections) {
      const exists = (await db.listCollections({ name }, { nameOnly: true }).toArray()).length > 0;
      if (!exists) { counts[name] = 0; continue; }
      const collection = db.collection(name);
      counts[name] = await collection.countDocuments({ tenantId: { $exists: false } });
      if (await collection.countDocuments({ tenantId: { $exists: true } })) existingTenants.push(name);
    }

    console.log(JSON.stringify({ mode: flag('--apply') ? 'apply' : 'dry-run', database: db.databaseName, businessName, existingBusinessCount: businessCount, recordsToAssign: counts, collectionsAlreadyTenantScoped: existingTenants }, null, 2));
    if (!flag('--apply')) return;
    if (!flag('--confirm-single-business') || !flag('--backup-verified')) {
      throw new Error('Apply requires --confirm-single-business and --backup-verified after reviewing the dry-run and a restorable backup.');
    }
    if (businessCount !== 0 || existingTenants.length !== 0) {
      throw new Error('This database is not an untouched legacy single-business database. Stop and plan a per-business migration.');
    }

    const users = db.collection('users');
    const owner = await users.findOne({}, { sort: { _id: 1 } });
    if (!owner) throw new Error('No existing users found; use normal signup instead');
    const tenantId = new ObjectId();
    await businesses.insertOne({ _id: tenantId, name: businessName, ownerId: owner._id, status: 'active', createdAt: new Date(), updatedAt: new Date() });
    await users.updateOne({ _id: owner._id }, { $set: { role: 'admin' } });

    for (const name of collections) {
      if (!counts[name]) continue;
      const collection = db.collection(name);
      await collection.updateMany({ tenantId: { $exists: false } }, { $set: { tenantId } });
      await collection.createIndex({ tenantId: 1 });
      if (['products', 'accounts', 'purchaseorders'].includes(name)) {
        for (const index of await collection.listIndexes().toArray()) {
          const keys = Object.keys(index.key || {});
          if (index.unique && keys.length === 1 && ['SKU', 'name', 'code', 'poNumber'].includes(keys[0])) {
            await collection.dropIndex(index.name);
          }
        }
      }
    }
    await db.collection('products').createIndex({ tenantId: 1, SKU: 1 }, { unique: true });
    await db.collection('accounts').createIndex({ tenantId: 1, code: 1 }, { unique: true });
    await db.collection('purchaseorders').createIndex({ tenantId: 1, poNumber: 1 }, { unique: true });
    console.log(`Migration completed for tenant ${tenantId}. Verify data and login before opening traffic.`);
  } finally {
    await client.close();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
