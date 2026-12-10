const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { admin } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Business = require('../models/Business');
const { auth } = require('../middleware/auth');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { getRestoreConfig } = require('../scripts/restore');

test('admin authorization rejects staff and accepts tenant admins', async () => {
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  const staffResponse = response();
  let staffNext = false;
  admin({ user: { role: 'staff' } }, staffResponse, () => { staffNext = true; });
  assert.equal(staffResponse.statusCode, 403);
  assert.equal(staffNext, false);

  const adminResponse = response();
  let adminNext = false;
  admin({ user: { role: 'admin' } }, adminResponse, () => { adminNext = true; });
  assert.equal(adminNext, true);
});

test('valid token user lookup bypasses tenant scoping only before tenant context exists', async () => {
  const oldSecret = process.env.JWT_SECRET;
  const originalFindUser = User.findById;
  const originalFindBusiness = Business.findById;
  const tenantId = randomUUID();
  const user = { _id: randomUUID(), tenantId, passwordVersion: 0, role: 'admin' };
  let skipTenantIsolation = false;
  process.env.JWT_SECRET = 'test-secret-for-auth-middleware';
  User.findById = () => ({
    setOptions(options) { skipTenantIsolation = options.skipTenantIsolation; return Promise.resolve(user); }
  });
  Business.findById = async () => ({ status: 'active' });
  try {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    const req = { header: () => `Bearer ${jwt.sign({ id: user._id, passwordVersion: 0 }, process.env.JWT_SECRET)}` };
    let nextCalled = false;
    await auth(req, res, () => { nextCalled = true; });
    assert.equal(skipTenantIsolation, true);
    assert.equal(req.user, user);
    assert.equal(nextCalled, true);
  } finally {
    User.findById = originalFindUser;
    Business.findById = originalFindBusiness;
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  }
});

test('auth middleware accepts the HttpOnly session cookie', async () => {
  const oldSecret = process.env.JWT_SECRET;
  const originalFindUser = User.findById;
  const originalFindBusiness = Business.findById;
  const tenantId = randomUUID();
  const user = { _id: randomUUID(), tenantId, passwordVersion: 0, role: 'admin' };
  process.env.JWT_SECRET = 'test-secret-for-cookie-auth';
  User.findById = () => ({ setOptions: () => Promise.resolve(user) });
  Business.findById = async () => ({ status: 'active' });
  try {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    const req = { header: () => undefined, cookies: { stockflow_token: jwt.sign({ id: user._id, passwordVersion: 0 }, process.env.JWT_SECRET) } };
    let nextCalled = false;
    await auth(req, res, () => { nextCalled = true; });
    assert.equal(req.user, user);
    assert.equal(nextCalled, true);
  } finally {
    User.findById = originalFindUser;
    Business.findById = originalFindBusiness;
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  }
});

test('all business routers require authentication and tenant scope', () => {
  for (const name of ['products', 'productRoutes', 'purchaseOrders', 'vendors', 'suppliers', 'sales', 'customerRoutes', 'glRoutes', 'upload', 'users', 'business']) {
    const router = require(`../routes/${name}`);
    assert.equal(router.stack[0].handle.name, 'auth', `${name} auth middleware`);
    assert.equal(router.stack[1].handle.name, 'tenantScope', `${name} tenant middleware`);
  }
});

test('authentication and onboarding routes retain the existing login/register paths and add recovery', () => {
  const router = require('../routes/auth');
  const paths = router.stack.filter(layer => layer.route).map(layer => layer.route.path);
  for (const path of ['/login', '/register', '/signup', '/update/:id', '/delete/:id', '/forgot-password', '/reset-password']) {
    assert.ok(paths.includes(path), `auth route ${path} exists`);
  }
});

test('sensitive write routes require admin authorization or an explicit permission check', () => {
  const checks = [
    ['products', 'post', '/'], ['products', 'put', '/:id'], ['products', 'delete', '/:id'],
    ['purchaseOrders', 'post', '/'], ['purchaseOrders', 'put', '/:id'], ['purchaseOrders', 'delete', '/:id'],
    ['vendors', 'post', '/'], ['vendors', 'put', '/:id'], ['vendors', 'delete', '/:id'],
    ['sales', 'post', '/:id/refund'], ['sales', 'post', '/:id/warranty-claim'], ['sales', 'put', '/:id'],
    ['sales', 'delete', '/:id']
  ];
  for (const [name, method, routePath] of checks) {
    const route = require(`../routes/${name}`).stack.find(layer => layer.route?.path === routePath && layer.route.methods[method])?.route;
    assert.ok(route, `${name} ${method} ${routePath} exists`);
    assert.ok(route.stack.some(layer => layer.name === 'admin' || layer.name === 'permissionCheck'), `${name} ${method} ${routePath} requires authorization`);
  }
});

test('rate limiter returns 429 after the configured request budget', () => {
  const limiter = rateLimit({ windowMs: 60000, max: 1, key: req => req.ip });
  const call = () => {
    const res = { statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    let nextCalled = false;
    limiter({ ip: 'test-client' }, res, () => { nextCalled = true; });
    return { res, nextCalled };
  };
  assert.equal(call().nextCalled, true);
  const second = call();
  assert.equal(second.res.statusCode, 429);
  assert.equal(second.nextCalled, false);
});

test('restore requires the target host to be explicitly confirmed and an existing archive', () => {
  const archive = path.join(os.tmpdir(), `stockflow-${Date.now()}.dump`);
  fs.writeFileSync(archive, 'test');
  const uri = 'postgresql://postgres:secret@db.example.supabase.co:5432/postgres';
  try {
    const ok = { uri, confirmedHost: 'db.example.supabase.co', confirmedDatabase: 'postgres', confirmedUser: 'postgres', archive };
    const config = getRestoreConfig(ok);
    assert.equal(config.targetHost, 'db.example.supabase.co');
    assert.ok(config.args.includes('--clean') && config.args.includes('--if-exists'));
    assert.ok(config.args.includes(`--dbname=${uri}`));
    assert.throws(() => getRestoreConfig({ ...ok, confirmedHost: 'other-host.example.com' }), /RESTORE_CONFIRM_HOST/);
    assert.throws(() => getRestoreConfig({ ...ok, confirmedDatabase: 'staging' }), /RESTORE_CONFIRM_DATABASE/);
    assert.throws(() => getRestoreConfig({ ...ok, confirmedUser: 'postgres.otherproject' }), /RESTORE_CONFIRM_USER/);
    assert.throws(() => getRestoreConfig({ ...ok, archive: `${archive}.missing` }), /existing archive/);
  } finally {
    fs.unlinkSync(archive);
  }
});
