if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db/pool');

// Restores a `npm run db:backup` archive (pg_dump custom format) over the database
// in DATABASE_URL. Existing objects are dropped first, so the target host has to be
// confirmed explicitly.
function getRestoreConfig({ uri, confirmedHost, archive }) {
  if (!uri || !confirmedHost || !archive || !fs.existsSync(archive)) {
    throw new Error('Set DATABASE_URL and RESTORE_CONFIRM_HOST, and pass an existing archive');
  }
  const targetHost = db.describeTarget(uri).host;
  if (!targetHost || confirmedHost !== targetHost) {
    throw new Error(`Restore blocked: RESTORE_CONFIRM_HOST must exactly match the target host ${targetHost || '(missing)'}`);
  }
  return {
    targetHost,
    args: [
      `--dbname=${uri}`,
      '--clean', '--if-exists', '--no-owner', '--no-acl',
      '--exit-on-error',
      path.resolve(archive)
    ]
  };
}

if (require.main === module) {
  try {
    const config = getRestoreConfig({
      uri: db.getDatabaseUrl(),
      confirmedHost: process.env.RESTORE_CONFIRM_HOST,
      archive: process.argv[2]
    });
    console.warn(`Restoring ${path.resolve(process.argv[2])} into ${config.targetHost}. Existing tables will be dropped and recreated.`);
    const child = spawn(process.env.PG_RESTORE_PATH || 'pg_restore', config.args, { stdio: 'inherit' });
    child.on('error', error => { console.error('pg_restore could not start:', error.message); process.exitCode = 1; });
    child.on('exit', code => { if (code !== 0) { console.error('pg_restore failed'); process.exitCode = code || 1; } });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { getRestoreConfig };
