if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db/pool');

// Creates a pg_dump custom-format archive of the public schema. Use the direct or
// session-pooler connection string; pg_dump does not work through the transaction pooler.
const uri = db.getDatabaseUrl();
if (!uri) throw new Error('DATABASE_URL is required');
const outputDir = path.resolve(process.env.BACKUP_DIR || 'backups');
fs.mkdirSync(outputDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const archive = path.join(outputDir, `stockflow-${stamp}.dump`);
const child = spawn(process.env.PG_DUMP_PATH || 'pg_dump', [
  `--dbname=${uri}`, '--format=custom', '--schema=public', '--no-owner', '--no-acl', `--file=${archive}`
], { stdio: 'inherit' });
child.on('error', error => { console.error('pg_dump could not start:', error.message); process.exitCode = 1; });
child.on('exit', code => {
  if (code !== 0) { console.error('pg_dump failed'); process.exitCode = code || 1; return; }
  console.log(`Backup created for ${db.describeTarget(uri).host}: ${archive}`);
});
