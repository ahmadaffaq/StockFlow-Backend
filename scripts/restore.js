if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db/pool');

// Restores a `npm run db:backup` archive (pg_dump custom format) over the database
// in DATABASE_URL. Existing objects are dropped first, so the target host has to be
// confirmed explicitly.
// Supabase poolers share one host across many projects and identify the project by
// the user name (postgres.<project-ref>), so host, database and user must all match.
function getRestoreConfig({ uri, confirmedHost, confirmedDatabase, confirmedUser, archive }) {
  if (!uri || !confirmedHost || !confirmedDatabase || !confirmedUser || !archive || !fs.existsSync(archive)) {
    throw new Error('Set DATABASE_URL, RESTORE_CONFIRM_HOST, RESTORE_CONFIRM_DATABASE and RESTORE_CONFIRM_USER, and pass an existing archive');
  }
  const { host: targetHost, database: targetDatabase } = db.describeTarget(uri);
  let targetUser = '';
  try { targetUser = decodeURIComponent(new URL(uri).username); } catch (_error) { /* unparseable */ }
  if (!targetHost || confirmedHost !== targetHost) {
    throw new Error(`Restore blocked: RESTORE_CONFIRM_HOST must exactly match the target host ${targetHost || '(missing)'}`);
  }
  if (!targetDatabase || confirmedDatabase !== targetDatabase) {
    throw new Error(`Restore blocked: RESTORE_CONFIRM_DATABASE must exactly match the target database ${targetDatabase || '(missing)'}`);
  }
  if (!targetUser || confirmedUser !== targetUser) {
    throw new Error(`Restore blocked: RESTORE_CONFIRM_USER must exactly match the target database user ${targetUser || '(missing)'}`);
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
      confirmedDatabase: process.env.RESTORE_CONFIRM_DATABASE,
      confirmedUser: process.env.RESTORE_CONFIRM_USER,
      archive: process.argv[2]
    });
    console.warn(`Restoring ${path.resolve(process.argv[2])} into ${config.targetHost} / ${process.env.RESTORE_CONFIRM_DATABASE}. Existing tables will be dropped and recreated.`);
    const child = spawn(process.env.PG_RESTORE_PATH || 'pg_restore', config.args, { stdio: 'inherit' });
    child.on('error', error => { console.error('pg_restore could not start:', error.message); process.exitCode = 1; });
    child.on('exit', code => { if (code !== 0) { console.error('pg_restore failed'); process.exitCode = code || 1; } });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { getRestoreConfig };
