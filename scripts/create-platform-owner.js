if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
// Creates (or resets the password of) a platform owner account for the SaaS
// owner dashboard at /platform. There is deliberately no web signup for this.
//
//   npm run platform:create-owner -- --username yourname --email you@example.com
//
// The password comes from PLATFORM_OWNER_PASSWORD if set (at least 12
// characters); otherwise a strong one is generated and printed once.
// Add --reset-password to replace the password of an existing account.
const crypto = require('node:crypto');
const db = require('../db/pool');
const PlatformAdmin = require('../models/PlatformAdmin');

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index > -1 ? process.argv[index + 1] : undefined;
}

async function main() {
  if (!db.getDatabaseUrl()) throw new Error('DATABASE_URL is required');
  const username = String(arg('username') || '').trim();
  const email = arg('email') ? String(arg('email')).trim().toLowerCase() : null;
  const reset = process.argv.includes('--reset-password');
  if (username.length < 3) throw new Error('Pass --username with at least 3 characters');

  const fromEnv = process.env.PLATFORM_OWNER_PASSWORD;
  if (fromEnv && (fromEnv.length < 12 || Buffer.byteLength(fromEnv, 'utf8') > 72)) throw new Error('PLATFORM_OWNER_PASSWORD must be 12 to 72 characters');
  const password = fromEnv || crypto.randomBytes(18).toString('base64url');

  const target = db.describeTarget();
  console.log(`Database: ${target.host} / ${target.database}`);
  const existing = await PlatformAdmin.findOne({ username });
  if (existing && !reset) throw new Error(`Platform account "${username}" already exists. Add --reset-password to set a new password.`);
  if (existing) {
    existing.password = password;
    existing.passwordVersion = (existing.passwordVersion || 0) + 1;
    existing.role = 'owner';
    existing.status = 'active';
    if (email) existing.email = email;
    await existing.save();
    console.log(`Password reset for platform owner "${username}".`);
  } else {
    await PlatformAdmin.create({ username, email, password, role: 'owner' });
    console.log(`Platform owner "${username}" created.`);
  }
  if (!fromEnv) console.log(`Password (shown once, store it safely): ${password}`);
  console.log('Sign in at <your frontend URL>/platform/login');
}

main()
  .catch(error => { console.error('Could not create platform owner:', error.message); process.exitCode = 1; })
  .finally(() => db.close());
