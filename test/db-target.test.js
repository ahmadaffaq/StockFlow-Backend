const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db/pool');

test('database diagnostics report host/database without exposing credentials', () => {
  const target = db.describeTarget(
    'postgresql://postgres.abcd:private-password@aws-0-eu.pooler.supabase.com:6543/postgres',
    { DATABASE_URL: 'set' }
  );
  assert.deepEqual(target, { variable: 'DATABASE_URL', host: 'aws-0-eu.pooler.supabase.com', port: '6543', database: 'postgres' });
  assert.equal(JSON.stringify(target).includes('private'), false);
});

test('connection string resolution prefers DATABASE_URL and accepts Supabase aliases', () => {
  assert.equal(db.getDatabaseUrl({ SUPABASE_DB_URL: 'supabase' }), 'supabase');
  assert.equal(db.getDatabaseUrl({ DATABASE_URL: 'explicit', SUPABASE_DB_URL: 'supabase' }), 'explicit');
});

test('TLS is on for hosted databases and off for localhost unless overridden', () => {
  assert.deepEqual(db.sslOptions('postgresql://u:p@db.abc.supabase.co:5432/postgres', {}), { rejectUnauthorized: true });
  assert.deepEqual(db.sslOptions('postgresql://u:p@db.abc.supabase.co:5432/postgres', { DATABASE_SSL: 'no-verify' }), { rejectUnauthorized: false });
  assert.equal(db.sslOptions('postgresql://u:p@localhost:5432/postgres', {}), false);
  assert.equal(db.sslOptions('postgresql://u:p@db.abc.supabase.co:5432/postgres', { DATABASE_SSL: 'disable' }), false);
  const verified = db.sslOptions('postgresql://u:p@db.abc.supabase.co:5432/postgres', { DATABASE_SSL_CA: 'PEM' });
  assert.equal(verified.rejectUnauthorized, true);
  assert.equal(verified.ca, 'PEM');
});