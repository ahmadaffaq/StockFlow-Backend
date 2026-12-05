if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const uri = process.env.MONGO_URI;
if (!uri) throw new Error('MONGO_URI is required');
const outputDir = path.resolve(process.env.BACKUP_DIR || 'backups');
fs.mkdirSync(outputDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const archive = path.join(outputDir, `stockflow-${stamp}.archive.gz`);
const child = spawn(process.env.MONGODUMP_PATH || 'mongodump', ['--uri', uri, `--archive=${archive}`, '--gzip'], { stdio: 'inherit' });
child.on('error', error => { console.error('mongodump could not start:', error.message); process.exitCode = 1; });
child.on('exit', code => {
  if (code !== 0) { console.error('mongodump failed'); process.exitCode = code || 1; return; }
  const database = new URL(uri).pathname.replace(/^\//, '').split('?')[0] || 'default';
  console.log(`Backup created for database ${database}: ${archive}`);
});
