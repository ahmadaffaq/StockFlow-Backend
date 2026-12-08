if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
// Applies the SQL files in supabase/migrations to DATABASE_URL, once each, in order.
// (If you use the Supabase CLI instead, `supabase db push` applies the same files.)
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db/pool');

const migrationsDir = path.join(__dirname, '..', 'supabase', 'migrations');

async function main() {
  if (!db.getDatabaseUrl()) throw new Error('DATABASE_URL is required');
  const target = db.describeTarget();
  console.log(`Applying migrations to ${target.host} / ${target.database}`);
  const client = await db.connect();
  try {
    await client.query(`
      create table if not exists stockflow_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      );
      alter table stockflow_migrations enable row level security;`);
    const { rows } = await client.query('select name from stockflow_migrations');
    const applied = new Set(rows.map(row => row.name));
    const files = fs.readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort();
    let count = 0;
    for (const file of files) {
      if (applied.has(file)) { console.log(`  already applied  ${file}`); continue; }
      await client.query('BEGIN');
      try {
        await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
        await client.query('insert into stockflow_migrations (name) values ($1)', [file]);
        await client.query('COMMIT');
        console.log(`  applied          ${file}`);
        count += 1;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`${file} failed: ${error.message}`);
      }
    }
    console.log(count ? `Done. ${count} migration(s) applied.` : 'Database schema is up to date.');
  } finally {
    client.release();
    await db.close();
  }
}

main().catch(error => { console.error('Migration failed:', error.message); process.exitCode = 1; });
