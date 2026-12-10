'use strict';
// Platform (SaaS owner) API: every business on StockFlow, its subscription,
// modules, limits, users, and the platform team. Mounted at /api/platform.
//
// These routes deliberately read across businesses, so they never use the
// business auth/tenantScope middleware. Access is limited to platform accounts
// (middleware/platformAuth.js); changes require the "owner" role.
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const express = require('express');
const db = require('../db/pool');
const PlatformAdmin = require('../models/PlatformAdmin');
const rateLimit = require('../middleware/rateLimit');
const { platformAuth, platformOwner, issueSession, clearSession } = require('../middleware/platformAuth');
const {
  FEATURES, PLANS, PLAN_KEYS, STATUSES, enabledFeatures, limitOf, accessState,
  sanitizeFeatures, sanitizeLimits,
} = require('../services/subscription');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: Number(process.env.PLATFORM_LOGIN_RATE_LIMIT_MAX) || 10 });

const wrap = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const adminView = admin => ({
  id: String(admin._id), username: admin.username, email: admin.email || '', role: admin.role,
  status: admin.status, lastLoginAt: admin.lastLoginAt || null, createdAt: admin.createdAt || null,
});

async function audit(req, action, businessId = null, details = null) {
  try {
    await db.query(
      'insert into platform_audit_logs (actor_id, actor_name, action, business_id, details) values ($1, $2, $3, $4, $5::jsonb)',
      [req.platformAdmin?._id || null, req.platformAdmin?.username || null, action, businessId, details ? JSON.stringify(details) : null],
    );
  } catch (error) {
    console.error('Platform audit write failed:', error.message);
  }
}

const num = value => Number(value) || 0;

function businessRow(row) {
  const business = {
    status: row.status, plan: row.plan, features: row.features || {}, limits: row.limits || {},
    subscriptionEndsAt: row.subscription_ends_at,
  };
  return {
    id: row.id, name: row.name, email: row.email || '', phone: row.phone || '', address: row.address || '',
    website: row.website || '', currency: row.currency, status: row.status, plan: row.plan,
    planLabel: PLANS[row.plan]?.label || row.plan,
    features: enabledFeatures(business),
    limits: { maxStaff: limitOf(business, 'maxStaff'), maxProducts: limitOf(business, 'maxProducts') },
    subscriptionEndsAt: row.subscription_ends_at || null,
    suspendedReason: row.suspended_reason || '', suspendedAt: row.suspended_at || null,
    createdAt: row.created_at,
    access: accessState(business),
    owner: row.owner_username ? { username: row.owner_username, email: row.owner_email || '' } : null,
    usage: {
      staff: num(row.staff_count), products: num(row.product_count), sales: num(row.sales_count),
      sales30d: num(row.sales_30d), lastActivityAt: row.last_activity_at || null,
    },
  };
}

// One query used by the list and the detail view.
const BUSINESS_SELECT = `
  select b.*, o.username as owner_username, o.email as owner_email,
    (select count(*)::int from users u where u.tenant_id = b.id and u.role = 'staff') as staff_count,
    (select count(*)::int from products p where p.tenant_id = b.id and p.status <> 'trashed') as product_count,
    (select count(*)::int from sales s where s.tenant_id = b.id) as sales_count,
    (select coalesce(sum(s.net_amount), 0)::float8 from sales s where s.tenant_id = b.id and s.created_at > now() - interval '30 days') as sales_30d,
    (select max(a.created_at) from audit_logs a where a.tenant_id = b.id) as last_activity_at
  from businesses b
  left join lateral (
    select username, email from users u
    where u.tenant_id = b.id and u.role = 'admin'
    order by (u.id = b.owner_id) desc
    limit 1
  ) o on true`;

async function loadBusiness(id) {
  if (!UUID.test(String(id))) return null;
  const { rows } = await db.query(`${BUSINESS_SELECT} where b.id = $1`, [id]);
  return rows[0] || null;
}

// --- Session -----------------------------------------------------------------

router.post('/auth/login', loginLimiter, wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ message: 'Username and password are required' });
  const admin = await PlatformAdmin.findOne({ username: username.trim() });
  if (!admin || !(await admin.comparePassword(password))) return res.status(400).json({ message: 'Invalid credentials' });
  if (admin.status !== 'active') return res.status(403).json({ message: 'This platform account is disabled' });
  admin.lastLoginAt = new Date();
  await admin.save();
  issueSession(res, admin);
  req.platformAdmin = admin;
  await audit(req, 'Signed in');
  res.json({ admin: adminView(admin) });
}));

router.post('/auth/logout', (req, res) => {
  clearSession(res);
  res.json({ message: 'Signed out' });
});

// No console cookie at all: "nobody signed in" without a 401 (see routes/auth.js).
router.get('/auth/session', (req, res, next) => (req.cookies?.stockflow_platform_token ? next() : res.json({ admin: null })));

router.use(wrap(platformAuth));

router.get('/auth/session', (req, res) => res.json({ admin: adminView(req.platformAdmin) }));

router.post('/auth/change-password', wrap(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!(await req.platformAdmin.comparePassword(String(currentPassword || '')))) return res.status(400).json({ message: 'Current password is incorrect' });
  if (typeof newPassword !== 'string' || newPassword.length < 12 || Buffer.byteLength(newPassword, 'utf8') > 72) {
    return res.status(400).json({ message: 'New password must be at least 12 characters' });
  }
  req.platformAdmin.password = newPassword;
  req.platformAdmin.passwordVersion = (req.platformAdmin.passwordVersion || 0) + 1;
  await req.platformAdmin.save();
  issueSession(res, req.platformAdmin);
  await audit(req, 'Changed own password');
  res.json({ message: 'Password changed' });
}));

// Plans, modules and statuses the dashboard can offer.
router.get('/meta', (req, res) => {
  res.json({
    features: FEATURES,
    plans: PLAN_KEYS.map(key => ({ key, label: PLANS[key].label, limits: PLANS[key].limits, features: PLANS[key].features })),
    statuses: STATUSES,
  });
});

// --- Overview ----------------------------------------------------------------

router.get('/overview', wrap(async (req, res) => {
  const [byStatus, byPlan, users, salesByCurrency, signups, expiring, top, recent] = await Promise.all([
    db.query('select status, count(*)::int as count from businesses group by status'),
    db.query('select plan, count(*)::int as count from businesses group by plan'),
    db.query(`select count(*) filter (where role = 'admin')::int as admins, count(*) filter (where role = 'staff')::int as staff from users`),
    db.query(`select b.currency, count(s.id)::int as sales, coalesce(sum(s.net_amount), 0)::float8 as total
      from sales s join businesses b on b.id = s.tenant_id
      where s.created_at > now() - interval '30 days' group by b.currency order by total desc`),
    db.query(`select to_char(date_trunc('month', created_at), 'YYYY-MM') as month, count(*)::int as count
      from businesses where created_at > date_trunc('month', now()) - interval '11 months' group by 1 order by 1`),
    db.query(`select id, name, status, plan, subscription_ends_at from businesses
      where subscription_ends_at is not null and subscription_ends_at < now() + interval '14 days'
        and status in ('active', 'trial') order by subscription_ends_at limit 10`),
    db.query(`select b.id, b.name, b.currency, count(s.id)::int as sales, coalesce(sum(s.net_amount), 0)::float8 as total
      from businesses b join sales s on s.tenant_id = b.id and s.created_at > now() - interval '30 days'
      group by b.id order by sales desc limit 5`),
    db.query('select id, name, plan, status, created_at from businesses order by created_at desc limit 5'),
  ]);
  const statusCounts = Object.fromEntries(STATUSES.map(status => [status, 0]));
  byStatus.rows.forEach(row => { statusCounts[row.status] = num(row.count); });
  res.json({
    businesses: { total: Object.values(statusCounts).reduce((a, b) => a + b, 0), byStatus: statusCounts },
    plans: byPlan.rows.map(row => ({ plan: row.plan, label: PLANS[row.plan]?.label || row.plan, count: num(row.count) })),
    users: { admins: num(users.rows[0]?.admins), staff: num(users.rows[0]?.staff) },
    sales30d: salesByCurrency.rows.map(row => ({ currency: row.currency, sales: num(row.sales), total: num(row.total) })),
    signupsByMonth: signups.rows.map(row => ({ month: row.month, count: num(row.count) })),
    expiringSoon: expiring.rows.map(row => ({ id: row.id, name: row.name, status: row.status, plan: row.plan, subscriptionEndsAt: row.subscription_ends_at })),
    topBusinesses: top.rows.map(row => ({ id: row.id, name: row.name, currency: row.currency, sales: num(row.sales), total: num(row.total) })),
    recentBusinesses: recent.rows.map(row => ({ id: row.id, name: row.name, plan: row.plan, status: row.status, createdAt: row.created_at })),
  });
}));

// --- Businesses (clients) ------------------------------------------------------

router.get('/businesses', wrap(async (req, res) => {
  const where = [];
  const params = [];
  const search = String(req.query.search || '').trim();
  if (search) {
    params.push(`%${search.toLowerCase()}%`);
    where.push(`(lower(b.name) like $${params.length} or lower(coalesce(b.email, '')) like $${params.length} or lower(coalesce(o.username, '')) like $${params.length})`);
  }
  if (STATUSES.includes(req.query.status)) { params.push(req.query.status); where.push(`b.status = $${params.length}`); }
  if (PLAN_KEYS.includes(req.query.plan)) { params.push(req.query.plan); where.push(`b.plan = $${params.length}`); }
  const { rows } = await db.query(`${BUSINESS_SELECT} ${where.length ? `where ${where.join(' and ')}` : ''} order by b.created_at desc limit 500`, params);
  res.json({ businesses: rows.map(businessRow) });
}));

router.get('/businesses/:id', wrap(async (req, res) => {
  const row = await loadBusiness(req.params.id);
  if (!row) return res.status(404).json({ message: 'Business not found' });
  const id = row.id;
  const [users, counts, activity, platformLog] = await Promise.all([
    db.query(`select id, username, email, role, shop_name, selling_point, phone from users where tenant_id = $1 order by (role = 'admin') desc, username`, [id]),
    db.query(`select
        (select count(*)::int from customers where tenant_id = $1) as customers,
        (select count(*)::int from vendors where tenant_id = $1) as vendors,
        (select count(*)::int from purchase_orders where tenant_id = $1) as purchase_orders,
        (select coalesce(sum(net_amount), 0)::float8 from sales where tenant_id = $1) as sales_total`, [id]),
    db.query(`select a.created_at, a.action, a.resource, a.status_code, u.username
      from audit_logs a left join users u on u.id = a.actor_id
      where a.tenant_id = $1 order by a.created_at desc limit 25`, [id]),
    db.query('select created_at, actor_name, action, details from platform_audit_logs where business_id = $1 order by created_at desc limit 25', [id]),
  ]);
  const extra = counts.rows[0] || {};
  const business = businessRow(row);
  res.json({
    business: {
      ...business,
      notes: row.platform_notes || '',
      usage: { ...business.usage, customers: num(extra.customers), vendors: num(extra.vendors), purchaseOrders: num(extra.purchase_orders), salesTotal: num(extra.sales_total) },
    },
    users: users.rows.map(user => ({ id: user.id, username: user.username, email: user.email || '', role: user.role, shopName: user.shop_name || '', sellingPoint: user.selling_point || '', phone: user.phone || '' })),
    activity: activity.rows.map(entry => ({ createdAt: entry.created_at, action: entry.action, resource: entry.resource, statusCode: entry.status_code, actor: entry.username || '' })),
    platformLog: platformLog.rows.map(entry => ({ createdAt: entry.created_at, actor: entry.actor_name || '', action: entry.action, details: entry.details || null })),
  });
}));

// Edit a business: details, plan, modules, limits, subscription end, notes.
router.patch('/businesses/:id', platformOwner, wrap(async (req, res) => {
  const row = await loadBusiness(req.params.id);
  if (!row) return res.status(404).json({ message: 'Business not found' });
  const body = req.body || {};
  const sets = [];
  const params = [];
  const changed = {};
  // Only changed values are written and logged.
  const comparable = value => {
    if (value === null || value === undefined || value === '') return '';
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  };
  const set = (column, value, label = column, cast = '') => {
    // Compare modules and limits by meaning ({} and {all: true} are the same).
    const normalize = (raw) => {
      if (column === 'features') return JSON.stringify(enabledFeatures({ features: typeof raw === 'string' ? JSON.parse(raw) : raw }));
      if (column === 'limits') {
        const limits = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        return JSON.stringify({ maxStaff: limitOf({ limits }, 'maxStaff'), maxProducts: limitOf({ limits }, 'maxProducts') });
      }
      if (column === 'subscription_ends_at') return raw ? new Date(raw).toISOString() : '';
      return comparable(raw);
    };
    const current = normalize(row[column]);
    const next = normalize(value);
    if (current === next) return;
    params.push(value);
    sets.push(`${column} = $${params.length}${cast}`);
    changed[label] = value;
  };
  try {
    if ('name' in body) {
      const name = String(body.name || '').normalize('NFKC').trim();
      if (!name || name.length > 120) throw new Error('Business name is required (up to 120 characters)');
      const normalized = name.toLocaleLowerCase('en');
      const clash = await db.query('select 1 from businesses where normalized_name = $1 and id <> $2', [normalized, row.id]);
      if (clash.rows.length) throw new Error('Another business already uses this name');
      set('name', name, 'name');
      set('normalized_name', normalized, '_normalized');
      delete changed._normalized;
    }
    if ('email' in body) {
      const email = String(body.email || '').trim().toLowerCase();
      if (email && !EMAIL.test(email)) throw new Error('Enter a valid email address');
      set('email', email || null, 'email');
    }
    for (const field of ['phone', 'address', 'website']) {
      if (field in body) set(field, String(body[field] || '').trim().slice(0, 300) || null, field);
    }
    if ('currency' in body) {
      const currency = String(body.currency || '').trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Currency must be a 3-letter code such as PKR or USD');
      set('currency', currency, 'currency');
    }
    if ('plan' in body) {
      if (!PLAN_KEYS.includes(body.plan)) throw new Error('Unknown plan');
      set('plan', body.plan, 'plan');
    }
    if ('status' in body) {
      // Suspension has its own endpoint so a reason is always recorded.
      if (!['active', 'trial', 'cancelled'].includes(body.status)) throw new Error('Status must be active, trial or cancelled');
      set('status', body.status, 'status');
    }
    if ('features' in body) set('features', JSON.stringify({ ...(row.features || {}), ...sanitizeFeatures(body.features) }), 'features', '::jsonb');
    if ('limits' in body) set('limits', JSON.stringify({ ...(row.limits || {}), ...sanitizeLimits(body.limits) }), 'limits', '::jsonb');
    if ('subscriptionEndsAt' in body) {
      const value = body.subscriptionEndsAt;
      if (value === null || value === '') set('subscription_ends_at', null, 'subscriptionEndsAt');
      else {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) throw new Error('Subscription end date is not valid');
        set('subscription_ends_at', date.toISOString(), 'subscriptionEndsAt');
      }
    }
    if ('notes' in body) set('platform_notes', String(body.notes || '').slice(0, 5000), 'notes');
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  if (!sets.length) return res.json({ business: businessRow(row), unchanged: true });
  params.push(row.id);
  await db.query(`update businesses set ${sets.join(', ')}, updated_at = now() where id = $${params.length}`, params);
  const summary = { ...changed };
  if (summary.features) summary.features = JSON.parse(summary.features);
  if (summary.limits) summary.limits = JSON.parse(summary.limits);
  if ('notes' in summary) summary.notes = '(updated)';
  await audit(req, 'Updated business', row.id, summary);
  res.json({ business: businessRow(await loadBusiness(row.id)) });
}));

router.post('/businesses/:id/suspend', platformOwner, wrap(async (req, res) => {
  const row = await loadBusiness(req.params.id);
  if (!row) return res.status(404).json({ message: 'Business not found' });
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!reason) return res.status(400).json({ message: 'Give a reason for the suspension' });
  await db.query(`update businesses set status = 'suspended', suspended_reason = $1, suspended_at = now(), updated_at = now() where id = $2`, [reason, row.id]);
  await audit(req, 'Suspended business', row.id, { reason });
  res.json({ business: businessRow(await loadBusiness(row.id)) });
}));

router.post('/businesses/:id/reactivate', platformOwner, wrap(async (req, res) => {
  const row = await loadBusiness(req.params.id);
  if (!row) return res.status(404).json({ message: 'Business not found' });
  const status = req.body?.status === 'trial' ? 'trial' : 'active';
  await db.query(`update businesses set status = $1, suspended_reason = null, suspended_at = null, updated_at = now() where id = $2`, [status, row.id]);
  await audit(req, 'Reactivated business', row.id, { status });
  res.json({ business: businessRow(await loadBusiness(row.id)) });
}));

// Give a business user a new temporary password (shown once) and sign them out everywhere.
router.post('/businesses/:id/users/:userId/reset-password', wrap(async (req, res) => {
  if (!UUID.test(String(req.params.id)) || !UUID.test(String(req.params.userId))) return res.status(404).json({ message: 'User not found' });
  const { rows } = await db.query('select id, username from users where id = $1 and tenant_id = $2', [req.params.userId, req.params.id]);
  if (!rows[0]) return res.status(404).json({ message: 'User not found' });
  const temporaryPassword = `${crypto.randomBytes(9).toString('base64url')}-${crypto.randomInt(100, 999)}`;
  const hash = await bcrypt.hash(temporaryPassword, 12);
  await db.query('update users set password = $1, password_version = password_version + 1 where id = $2', [hash, rows[0].id]);
  await audit(req, 'Reset user password', req.params.id, { username: rows[0].username });
  res.json({ username: rows[0].username, temporaryPassword });
}));

// --- Platform team --------------------------------------------------------------

router.get('/team', platformOwner, wrap(async (req, res) => {
  const admins = await PlatformAdmin.find({}).sort({ createdAt: 1 });
  res.json({ team: admins.map(adminView) });
}));

router.post('/team', platformOwner, wrap(async (req, res) => {
  const { username, email, password, role } = req.body || {};
  if (typeof username !== 'string' || username.trim().length < 3) return res.status(400).json({ message: 'Username must be at least 3 characters' });
  if (email && !EMAIL.test(String(email))) return res.status(400).json({ message: 'Enter a valid email address' });
  if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) return res.status(400).json({ message: 'Password must be at least 12 characters' });
  if (!['owner', 'support'].includes(role)) return res.status(400).json({ message: 'Role must be owner or support' });
  if (await PlatformAdmin.findOne({ username: username.trim() })) return res.status(409).json({ message: 'That username is already taken' });
  const admin = await PlatformAdmin.create({ username: username.trim(), email: email || null, password, role });
  await audit(req, 'Added team member', null, { username: admin.username, role });
  res.status(201).json({ admin: adminView(admin) });
}));

router.patch('/team/:id', platformOwner, wrap(async (req, res) => {
  if (!UUID.test(String(req.params.id))) return res.status(404).json({ message: 'Team member not found' });
  const admin = await PlatformAdmin.findById(req.params.id);
  if (!admin) return res.status(404).json({ message: 'Team member not found' });
  const { role, status } = req.body || {};
  const isSelf = String(admin._id) === String(req.platformAdmin._id);
  if (role !== undefined && !['owner', 'support'].includes(role)) return res.status(400).json({ message: 'Role must be owner or support' });
  if (status !== undefined && !['active', 'disabled'].includes(status)) return res.status(400).json({ message: 'Status must be active or disabled' });
  if (isSelf && (status === 'disabled' || role === 'support')) return res.status(400).json({ message: 'You cannot disable or demote your own account' });
  const losesOwner = admin.role === 'owner' && (role === 'support' || status === 'disabled');
  if (losesOwner && (await PlatformAdmin.countDocuments({ role: 'owner', status: 'active' })) <= 1) {
    return res.status(400).json({ message: 'Keep at least one active owner' });
  }
  if (role !== undefined) admin.role = role;
  if (status !== undefined) {
    admin.status = status;
    if (status === 'disabled') admin.passwordVersion = (admin.passwordVersion || 0) + 1; // ends their sessions
  }
  await admin.save();
  await audit(req, 'Updated team member', null, { username: admin.username, role: admin.role, status: admin.status });
  res.json({ admin: adminView(admin) });
}));

// --- Activity log ----------------------------------------------------------------

router.get('/audit-logs', wrap(async (req, res) => {
  const params = [];
  let where = '';
  if (UUID.test(String(req.query.businessId || ''))) { params.push(req.query.businessId); where = `where l.business_id = $1`; }
  const { rows } = await db.query(`select l.created_at, l.actor_name, l.action, l.details, l.business_id, b.name as business_name
    from platform_audit_logs l left join businesses b on b.id = l.business_id ${where}
    order by l.created_at desc limit 300`, params);
  res.json({ logs: rows.map(row => ({ createdAt: row.created_at, actor: row.actor_name || '', action: row.action, details: row.details || null, businessId: row.business_id, businessName: row.business_name || '' })) });
}));

module.exports = router;
