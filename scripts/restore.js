if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

function getRestoreConfig({ uri, sourceDatabase, confirmedDatabase, allowSourceOverwrite, archive }) {
  if (!uri || !sourceDatabase || !confirmedDatabase || !archive || !fs.existsSync(archive)) {
    throw new Error('Set MONGO_URI, RESTORE_SOURCE_DATABASE, RESTORE_CONFIRM_DATABASE, and pass an existing archive');
  }
  const targetDatabase = decodeURIComponent(new URL(uri).pathname.replace(/^\//, '').split('?')[0]);
  if (!targetDatabase || confirmedDatabase !== targetDatabase) {
    throw new Error(`Restore blocked: RESTORE_CONFIRM_DATABASE must exactly match target database ${targetDatabase || '(missing)'}`);
  }
  if (sourceDatabase === targetDatabase && allowSourceOverwrite !== 'true') {
    throw new Error('Source and target databases match. Set RESTORE_ALLOW_SOURCE_OVERWRITE=true only for an intentional production restore.');
  }
  return {
    targetDatabase,
    args: [
      '--uri', uri,
      `--archive=${path.resolve(archive)}`,
      '--gzip', '--drop',
      `--nsFrom=${sourceDatabase}.*`,
      `--nsTo=${targetDatabase}.*`
    ]
  };
}

if (require.main === module) {
  try {
    const config = getRestoreConfig({
      uri: process.env.MONGO_URI,
      sourceDatabase: process.env.RESTORE_SOURCE_DATABASE,
      confirmedDatabase: process.env.RESTORE_CONFIRM_DATABASE,
      allowSourceOverwrite: process.env.RESTORE_ALLOW_SOURCE_OVERWRITE,
      archive: process.argv[2]
    });
    console.warn(`Restoring ${path.resolve(process.argv[2])}: ${process.env.RESTORE_SOURCE_DATABASE} -> ${config.targetDatabase}. Target collections will be dropped.`);
    const child = spawn(process.env.MONGORESTORE_PATH || 'mongorestore', config.args, { stdio: 'inherit' });
    child.on('error', error => { console.error('mongorestore could not start:', error.message); process.exitCode = 1; });
    child.on('exit', code => { if (code !== 0) { console.error('mongorestore failed'); process.exitCode = code || 1; } });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { getRestoreConfig };
