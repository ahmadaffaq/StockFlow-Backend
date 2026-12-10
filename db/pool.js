'use strict';
// Postgres connection management for Supabase.
//
// Use the Supabase *connection pooler* string (Project Settings > Database >
// Connection string > "Transaction pooler", port 6543) for serverless hosts such
// as Vercel, or the direct/session string for a long-running host such as Railway.
const { Pool } = require('pg');

let pool = null;
let backend = null; // test hook: any object with query() and connect()

function getDatabaseUrl(env = process.env) {
  return env.DATABASE_URL || env.SUPABASE_DB_URL || env.POSTGRES_URL;
}

function describeTarget(url = getDatabaseUrl(), env = process.env) {
  if (!url) return { variable: null, host: null, database: null };
  const variable = env.DATABASE_URL ? 'DATABASE_URL' : env.SUPABASE_DB_URL ? 'SUPABASE_DB_URL' : 'POSTGRES_URL';
  try {
    const parsed = new URL(url);
    return {
      variable,
      host: parsed.hostname,
      port: parsed.port || '5432',
      database: decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'postgres'
    };
  } catch (_error) {
    return { variable, host: 'unparseable', database: null };
  }
}

function sslOptions(url, env = process.env) {
  const mode = String(env.DATABASE_SSL || '').toLowerCase();
  if (mode === 'disable' || mode === 'false') return false;
  let host = '';
  try { host = new URL(url).hostname; } catch (_error) { /* fall through */ }
  if (!mode && (host === 'localhost' || host === '127.0.0.1' || host === '::1')) return false;
  // Certificates are verified by default. Supabase's chain is not in Node's
  // default store, so set DATABASE_SSL_CA (PEM contents of the CA downloaded from
  // Project Settings > Database > SSL Configuration). Skipping verification is an
  // explicit opt-out: DATABASE_SSL=no-verify (encrypted, but not identity-checked).
  if (mode === 'no-verify') return { rejectUnauthorized: false };
  if (env.DATABASE_SSL_CA) return { ca: env.DATABASE_SSL_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true };
  return { rejectUnauthorized: true };
}

// SSL query parameters in the URL (e.g. ?sslmode=require) are parsed by `pg` and
// override the `ssl` option below, turning on strict certificate verification that
// fails against Supabase's chain. Strip them so sslOptions() alone decides.
function stripSslParams(url) {
  try {
    const parsed = new URL(url);
    ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey', 'sslnegotiation'].forEach(key => parsed.searchParams.delete(key));
    return parsed.toString();
  } catch (_error) {
    return url;
  }
}

function getPool() {
  if (backend) return backend;
  if (pool) return pool;
  const connectionString = getDatabaseUrl();
  if (!connectionString) throw new Error('Missing required environment variable: DATABASE_URL');
  pool = new Pool({
    connectionString: stripSslParams(connectionString),
    ssl: sslOptions(connectionString),
    max: Number(process.env.DATABASE_POOL_MAX) || 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECT_TIMEOUT_MS) || 8000
  });
  // An idle client erroring (e.g. the pooler restarting) must not crash the process.
  pool.on('error', error => console.error('Postgres pool error:', error.message));
  return pool;
}

const db = {
  getDatabaseUrl,
  describeTarget,
  isConfigured: () => Boolean(backend || getDatabaseUrl()),
  query: (text, params) => getPool().query(text, params),
  connect: () => getPool().connect(),
  async ping() {
    await getPool().query('SELECT 1');
    return true;
  },
  async close() {
    if (pool) { const old = pool; pool = null; await old.end(); }
  },
  // Tests inject an in-process Postgres (PGlite) here.
  setBackend(next) { backend = next; },
  sslOptions
};

// A transaction handle shaped like a MongoDB client session so existing
// controller code (`const session = await startSession()`) keeps its structure.
class Session {
  constructor() { this.client = null; }
  get inTransaction() { return Boolean(this.client); }

  async startTransaction() {
    if (this.client) return;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
    } catch (error) {
      client.release();
      throw error;
    }
    this.client = client;
  }

  async commitTransaction() {
    if (!this.client) return;
    const client = this.client;
    this.client = null;
    try {
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async abortTransaction() {
    if (!this.client) return;
    const client = this.client;
    this.client = null;
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }

  async withTransaction(fn) {
    await this.startTransaction();
    try {
      const result = await fn(this);
      await this.commitTransaction();
      return result;
    } catch (error) {
      await this.abortTransaction().catch(() => {});
      throw error;
    }
  }

  async endSession() {
    // Anything still open at this point was never committed.
    await this.abortTransaction().catch(() => {});
  }
}

db.startSession = async () => new Session();
db.Session = Session;

module.exports = db;
