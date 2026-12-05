const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const tenantContext = require('../utils/tenantContext');
const tenantIsolation = require('../utils/tenantIsolation');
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

const schema = new mongoose.Schema({ name: String });
schema.plugin(tenantIsolation);
const ScopedRecord = mongoose.models.ScopedRecord || mongoose.model('ScopedRecord', schema);

function runPre(query, hookName) {
  return new Promise((resolve, reject) => {
    query.model.schema.s.hooks.execPre(hookName, query, error => error ? reject(error) : resolve());
  });
}

test('query filters are constrained to the active tenant', async () => {
  const tenantId = new mongoose.Types.ObjectId();
  const query = tenantContext.run({ tenantId }, () => ScopedRecord.find({ name: 'item' }));
  await tenantContext.run({ tenantId }, () => runPre(query, 'find'));
  const filter = query.getQuery();
  assert.equal(filter.$and[0].name, 'item');
  assert.equal(String(filter.$and[1].tenantId), String(tenantId));
});

test('scoped model queries fail closed without tenant context', async () => {
  const query = ScopedRecord.find({});
  await assert.rejects(runPre(query, 'find'), /Tenant context is required/);
});

test('updates cannot move records to a different tenant', async () => {
  const tenantId = new mongoose.Types.ObjectId();
  const query = tenantContext.run({ tenantId }, () => ScopedRecord.updateOne({}, { $set: { tenantId: new mongoose.Types.ObjectId(), name: 'updated' } }));
  await tenantContext.run({ tenantId }, () => runPre(query, 'updateOne'));
  assert.equal(String(query.getUpdate().$set.tenantId), String(tenantId));
  assert.equal(String(query.getQuery().$and[1].tenantId), String(tenantId));
});

test('save rejects a record assigned to another tenant', async () => {
  const activeTenant = new mongoose.Types.ObjectId();
  const otherTenant = new mongoose.Types.ObjectId();
  const doc = new ScopedRecord({ name: 'item', tenantId: otherTenant });
  await assert.rejects(new Promise((resolve, reject) => {
    tenantContext.run({ tenantId: activeTenant }, () => doc.$__schema.s.hooks.execPre('save', doc, error => error ? reject(error) : resolve()));
  }), /another tenant/);
});

test('tenant context supplies tenantId before document validation', async () => {
  const tenantId = new mongoose.Types.ObjectId();
  const doc = new ScopedRecord({ name: 'new record' });
  await tenantContext.run({ tenantId }, () => new Promise((resolve, reject) => {
    doc.$__schema.s.hooks.execPre('validate', doc, error => error ? reject(error) : resolve());
  }));
  assert.equal(String(doc.tenantId), String(tenantId));
});

test('aggregation pipelines are constrained to the active tenant', async () => {
  const tenantId = new mongoose.Types.ObjectId();
  const aggregate = tenantContext.run({ tenantId }, () => ScopedRecord.aggregate([{ $group: { _id: '$name' } }]));
  await tenantContext.run({ tenantId }, () => new Promise((resolve, reject) => {
    aggregate._model.schema.s.hooks.execPre('aggregate', aggregate, error => error ? reject(error) : resolve());
  }));
  assert.equal(String(aggregate.pipeline()[0].$match.tenantId), String(tenantId));
});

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
  const tenantId = new mongoose.Types.ObjectId();
  const user = { _id: new mongoose.Types.ObjectId(), tenantId, passwordVersion: 0, role: 'admin' };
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
  const tenantId = new mongoose.Types.ObjectId();
  const user = { _id: new mongoose.Types.ObjectId(), tenantId, passwordVersion: 0, role: 'admin' };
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

test('restore remaps the source archive into the explicitly confirmed test database', () => {
  const archive = path.join(os.tmpdir(), `stockflow-${Date.now()}.archive.gz`);
  fs.writeFileSync(archive, 'test');
  try {
    const config = getRestoreConfig({
      uri: 'mongodb://localhost:27017/Inventory_test', sourceDatabase: 'Inventory',
      confirmedDatabase: 'Inventory_test', archive
    });
    assert.ok(config.args.includes('--nsFrom=Inventory.*'));
    assert.ok(config.args.includes('--nsTo=Inventory_test.*'));
    assert.throws(() => getRestoreConfig({
      uri: 'mongodb://localhost:27017/Inventory', sourceDatabase: 'Inventory',
      confirmedDatabase: 'Inventory', archive
    }), /Source and target databases match/);
  } finally {
    fs.unlinkSync(archive);
  }
});
