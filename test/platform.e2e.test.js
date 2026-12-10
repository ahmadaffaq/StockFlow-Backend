// Platform (SaaS owner) API end to end, against the real Express app and the
// real migrations on PGlite: owner sign-in, managing a business's plan, modules,
// limits, suspension and expiry, and that the business API enforces them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { useTestDatabase } = require('./helpers/testDatabase');

process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'e2e-secret-that-is-long-enough-for-tests';
process.env.NODE_ENV = 'test';

const ORIGIN = 'http://localhost:5173';
let testDb;
let server;
let base;

async function api(method, path, body, { token, cookie } = {}) {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch (_error) { json = text; }
  return { status: response.status, body: json, headers: response.headers };
}

const cookieFrom = response => (response.headers.get('set-cookie') || '').split(';')[0];

// Business logins use the cookie too; pull the token out for Bearer auth.
async function businessLogin(username, password) {
  const response = await api('POST', '/auth/login', { username, password });
  const cookie = cookieFrom(response);
  return { ...response, token: cookie.split('=')[1] };
}

test.before(async () => {
  testDb = await useTestDatabase();
  const app = require('../server');
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  await testDb.close();
});

const state = {};
const PASSWORD = 'a-very-long-password';

test('signup stores the chosen currency and starts on the trial plan', async () => {
  const registered = await api('POST', '/auth/register', {
    username: 'shopowner', password: PASSWORD, email: 'shop@example.com', businessName: 'Corner Shop', currency: 'usd',
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  state.businessId = registered.body.tenantId;
  const login = await businessLogin('shopowner', PASSWORD);
  assert.equal(login.status, 200);
  state.businessToken = login.token;
  const profile = await api('GET', '/business/profile', undefined, { token: state.businessToken });
  assert.equal(profile.body.currency, 'USD');
  assert.equal(profile.body.subscription.plan, 'trial');
  assert.equal(profile.body.subscription.features.accounting, true);
});

test('platform routes reject business users and anonymous requests', async () => {
  assert.equal((await api('GET', '/platform/overview')).status, 401);
  assert.equal((await api('GET', '/platform/overview', undefined, { token: state.businessToken })).status, 401);
});

test('platform owner signs in and sees the business', async () => {
  const PlatformAdmin = require('../models/PlatformAdmin');
  await PlatformAdmin.create({ username: 'saasowner', password: PASSWORD, role: 'owner' });
  await PlatformAdmin.create({ username: 'helpdesk', password: PASSWORD, role: 'support' });

  assert.equal((await api('POST', '/platform/auth/login', { username: 'saasowner', password: 'wrong-password-123' })).status, 400);
  const login = await api('POST', '/platform/auth/login', { username: 'saasowner', password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  state.owner = cookieFrom(login);
  assert.match(state.owner, /^stockflow_platform_token=/);

  const session = await api('GET', '/platform/auth/session', undefined, { cookie: state.owner });
  assert.equal(session.body.admin.role, 'owner');

  const overview = await api('GET', '/platform/overview', undefined, { cookie: state.owner });
  assert.equal(overview.status, 200, JSON.stringify(overview.body));
  assert.equal(overview.body.businesses.total, 1);

  const list = await api('GET', '/platform/businesses?search=corner', undefined, { cookie: state.owner });
  assert.equal(list.body.businesses.length, 1);
  assert.equal(list.body.businesses[0].owner.username, 'shopowner');

  const detail = await api('GET', `/platform/businesses/${state.businessId}`, undefined, { cookie: state.owner });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.users.length, 1);
});

test('a platform session cookie does not work on business routes', async () => {
  const response = await api('GET', '/products', undefined, { cookie: state.owner.replace('stockflow_platform_token', 'stockflow_token') });
  assert.equal(response.status, 401);
});

test('switching off a module blocks it in the business API', async () => {
  assert.equal((await api('GET', '/accounting/trial-balance', undefined, { token: state.businessToken })).status, 200);
  const patch = await api('PATCH', `/platform/businesses/${state.businessId}`, { features: { accounting: false } }, { cookie: state.owner });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.equal(patch.body.business.features.accounting, false);
  const blocked = await api('GET', '/accounting/trial-balance', undefined, { token: state.businessToken });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'FEATURE_DISABLED');
  const profile = await api('GET', '/business/profile', undefined, { token: state.businessToken });
  assert.equal(profile.body.subscription.features.accounting, false);
});

test('plan limits stop new staff accounts', async () => {
  await api('PATCH', `/platform/businesses/${state.businessId}`, { plan: 'basic', limits: { maxStaff: 0 } }, { cookie: state.owner });
  const staff = await api('POST', '/users/staff', { username: 'cashier1', password: PASSWORD, email: 'c@example.com' }, { token: state.businessToken });
  assert.equal(staff.status, 403);
  assert.equal(staff.body.code, 'PLAN_LIMIT_REACHED');
  await api('PATCH', `/platform/businesses/${state.businessId}`, { limits: { maxStaff: null } }, { cookie: state.owner });
  const allowed = await api('POST', '/users/staff', { username: 'cashier1', password: PASSWORD, email: 'c@example.com' }, { token: state.businessToken });
  assert.equal(allowed.status, 201, JSON.stringify(allowed.body));
});

test('support staff can view but not change businesses', async () => {
  const login = await api('POST', '/platform/auth/login', { username: 'helpdesk', password: PASSWORD });
  const support = cookieFrom(login);
  assert.equal((await api('GET', '/platform/businesses', undefined, { cookie: support })).status, 200);
  assert.equal((await api('PATCH', `/platform/businesses/${state.businessId}`, { plan: 'enterprise' }, { cookie: support })).status, 403);
  assert.equal((await api('POST', `/platform/businesses/${state.businessId}/suspend`, { reason: 'x' }, { cookie: support })).status, 403);
  assert.equal((await api('GET', '/platform/team', undefined, { cookie: support })).status, 403);
});

test('suspending a business blocks sign-in and live sessions until reactivated', async () => {
  assert.equal((await api('POST', `/platform/businesses/${state.businessId}/suspend`, {}, { cookie: state.owner })).status, 400);
  const suspended = await api('POST', `/platform/businesses/${state.businessId}/suspend`, { reason: 'Unpaid invoice' }, { cookie: state.owner });
  assert.equal(suspended.body.business.status, 'suspended');

  const live = await api('GET', '/products', undefined, { token: state.businessToken });
  assert.equal(live.status, 403);
  assert.equal(live.body.code, 'BUSINESS_SUSPENDED');
  const login = await api('POST', '/auth/login', { username: 'shopowner', password: PASSWORD });
  assert.equal(login.status, 403);
  assert.equal(login.body.code, 'BUSINESS_SUSPENDED');

  await api('POST', `/platform/businesses/${state.businessId}/reactivate`, {}, { cookie: state.owner });
  assert.equal((await api('GET', '/products', undefined, { token: state.businessToken })).status, 200);
});

test('an expired subscription blocks access', async () => {
  await api('PATCH', `/platform/businesses/${state.businessId}`, { subscriptionEndsAt: '2020-01-01' }, { cookie: state.owner });
  const expired = await api('GET', '/products', undefined, { token: state.businessToken });
  assert.equal(expired.status, 403);
  assert.equal(expired.body.code, 'SUBSCRIPTION_EXPIRED');
  await api('PATCH', `/platform/businesses/${state.businessId}`, { subscriptionEndsAt: null }, { cookie: state.owner });
  assert.equal((await api('GET', '/products', undefined, { token: state.businessToken })).status, 200);
});

test('resetting a user password gives a working temporary password and ends old sessions', async () => {
  const detail = await api('GET', `/platform/businesses/${state.businessId}`, undefined, { cookie: state.owner });
  const owner = detail.body.users.find(user => user.username === 'shopowner');
  const reset = await api('POST', `/platform/businesses/${state.businessId}/users/${owner.id}/reset-password`, {}, { cookie: state.owner });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal((await api('GET', '/products', undefined, { token: state.businessToken })).status, 401);
  assert.equal((await api('POST', '/auth/login', { username: 'shopowner', password: PASSWORD })).status, 400);
  assert.equal((await api('POST', '/auth/login', { username: 'shopowner', password: reset.body.temporaryPassword })).status, 200);
});

test('team management keeps at least one active owner and logs actions', async () => {
  const team = await api('GET', '/platform/team', undefined, { cookie: state.owner });
  assert.equal(team.status, 200, JSON.stringify(team.body));
  const me = team.body.team.find(member => member.username === 'saasowner');
  assert.equal((await api('PATCH', `/platform/team/${me.id}`, { status: 'disabled' }, { cookie: state.owner })).status, 400);
  const added = await api('POST', '/platform/team', { username: 'second', password: PASSWORD, role: 'support' }, { cookie: state.owner });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const logs = await api('GET', '/platform/audit-logs', undefined, { cookie: state.owner });
  const actions = logs.body.logs.map(entry => entry.action);
  for (const action of ['Suspended business', 'Reactivated business', 'Updated business', 'Reset user password', 'Added team member']) {
    assert.ok(actions.includes(action), `missing log entry: ${action}`);
  }
});

test('saving unchanged values writes nothing and logs only real changes', async () => {
  const before = await api('GET', `/platform/audit-logs?businessId=${state.businessId}`, undefined, { cookie: state.owner });
  const detail = await api('GET', `/platform/businesses/${state.businessId}`, undefined, { cookie: state.owner });
  const same = await api('PATCH', `/platform/businesses/${state.businessId}`, { plan: detail.body.business.plan, features: detail.body.business.features }, { cookie: state.owner });
  assert.equal(same.status, 200);
  assert.equal(same.body.unchanged, true);
  const changed = await api('PATCH', `/platform/businesses/${state.businessId}`, { plan: 'enterprise', features: detail.body.business.features }, { cookie: state.owner });
  assert.equal(changed.status, 200);
  const after = await api('GET', `/platform/audit-logs?businessId=${state.businessId}`, undefined, { cookie: state.owner });
  assert.equal(after.body.logs.length, before.body.logs.length + 1);
  assert.deepEqual(Object.keys(after.body.logs[0].details), ['plan']);
});

test('session checks without any login answer normally instead of 401', async () => {
  const business = await api('GET', '/auth/session');
  assert.equal(business.status, 200);
  assert.equal(business.body.user, null);
  const platform = await api('GET', '/platform/auth/session');
  assert.equal(platform.status, 200);
  assert.equal(platform.body.admin, null);
  assert.equal((await api('GET', '/auth/session', undefined, { token: 'not-a-real-token' })).status, 401);
  assert.equal((await api('GET', '/platform/auth/session', undefined, { cookie: 'stockflow_platform_token=forged' })).status, 401);
});
