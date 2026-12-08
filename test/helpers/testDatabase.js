'use strict';
// In-process PostgreSQL (PGlite) loaded with the real Supabase migration, so the
// tests exercise the same SQL and constraints the production database runs.
const fs = require('node:fs');
const path = require('node:path');
const db = require('../../db/pool');

const migrationsDir = path.join(__dirname, '..', '..', 'supabase', 'migrations');

async function useTestDatabase() {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  for (const file of fs.readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort()) {
    await pg.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  const query = async (text, params) => {
    const result = await pg.query(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  // PGlite has one connection, so a "client" shares it with everything else.
  db.setBackend({ query, connect: async () => ({ query, release() {} }) });
  return {
    pg,
    async close() { db.setBackend(null); await pg.close(); }
  };
}

module.exports = { useTestDatabase };
