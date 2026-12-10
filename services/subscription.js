'use strict';
// Subscription rules shared by login, every authenticated request and the
// platform (SaaS owner) API: plans, module switches, usage limits, and whether a
// business may use the app right now.

// Modules a business's admin dashboard can have switched on or off.
// Products and sales are the core of the product and always stay on.
const FEATURES = [
  { key: 'purchases', label: 'Purchases & vendors', description: 'Purchase orders, purchase report and vendor management' },
  { key: 'customerLedger', label: 'Customer ledger', description: 'Customer balances, statements, payments and outstanding dues' },
  { key: 'accounting', label: 'Accounting', description: 'Chart of accounts, journal entries and financial reports' },
  { key: 'staff', label: 'Staff accounts', description: 'Create staff logins and give them permissions' },
  { key: 'refunds', label: 'Refunds & warranty', description: 'Refunds and warranty claims on sales' },
];
const FEATURE_KEYS = FEATURES.map(feature => feature.key);

// Plan presets. The platform owner can still override limits and modules per business.
const PLANS = {
  trial: { label: 'Free trial', limits: { maxStaff: 2, maxProducts: 100 }, features: {} },
  basic: { label: 'Basic', limits: { maxStaff: 3, maxProducts: 500 }, features: { accounting: false } },
  standard: { label: 'Standard', limits: { maxStaff: null, maxProducts: null }, features: {} },
  enterprise: { label: 'Enterprise', limits: { maxStaff: null, maxProducts: null }, features: {} },
};
const PLAN_KEYS = Object.keys(PLANS);
const STATUSES = ['active', 'trial', 'suspended', 'cancelled'];

// Which module each API area belongs to.
const ROUTE_FEATURES = [
  ['/api/purchase-orders', 'purchases'],
  ['/api/vendors', 'purchases'],
  ['/api/customers', 'customerLedger'],
  ['/api/accounting', 'accounting'],
];

const featureEnabled = (business, key) => (business?.features || {})[key] !== false;

const enabledFeatures = business => Object.fromEntries(FEATURE_KEYS.map(key => [key, featureEnabled(business, key)]));

const limitOf = (business, key) => {
  const value = (business?.limits || {})[key];
  return value === null || value === undefined || value === '' ? null : Number(value);
};

// Can this business use the app right now? Returns { allowed, code, message }.
function accessState(business, now = new Date()) {
  if (!business) return { allowed: false, code: 'BUSINESS_NOT_FOUND', message: 'Business account is unavailable' };
  if (business.status === 'suspended') {
    return { allowed: false, code: 'BUSINESS_SUSPENDED', message: 'This business account has been suspended. Contact support to restore access.' };
  }
  if (business.status === 'cancelled') {
    return { allowed: false, code: 'BUSINESS_CANCELLED', message: 'This business account has been closed. Contact support to reopen it.' };
  }
  const endsAt = business.subscriptionEndsAt ? new Date(business.subscriptionEndsAt) : null;
  if (endsAt && !Number.isNaN(endsAt.getTime()) && endsAt <= now) {
    return business.status === 'trial'
      ? { allowed: false, code: 'TRIAL_EXPIRED', message: 'Your free trial has ended. Contact support to choose a plan.' }
      : { allowed: false, code: 'SUBSCRIPTION_EXPIRED', message: 'Your subscription has expired. Contact support to renew.' };
  }
  return { allowed: true };
}

function featureForPath(path = '') {
  const match = ROUTE_FEATURES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  return match ? match[1] : null;
}

// What the business itself may see about its subscription (no private notes).
function publicSubscription(business) {
  return {
    plan: business.plan || 'standard',
    planLabel: PLANS[business.plan]?.label || business.plan || 'Standard',
    status: business.status,
    subscriptionEndsAt: business.subscriptionEndsAt || null,
    features: enabledFeatures(business),
    limits: { maxStaff: limitOf(business, 'maxStaff'), maxProducts: limitOf(business, 'maxProducts') },
  };
}

// Validate a features object from the platform API; returns a clean copy or throws.
function sanitizeFeatures(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('features must be an object');
  const clean = {};
  for (const [key, value] of Object.entries(input)) {
    if (!FEATURE_KEYS.includes(key)) throw new Error(`Unknown module: ${key}`);
    if (typeof value !== 'boolean') throw new Error(`Module ${key} must be true or false`);
    clean[key] = value;
  }
  return clean;
}

function sanitizeLimits(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('limits must be an object');
  const clean = {};
  for (const key of ['maxStaff', 'maxProducts']) {
    if (!(key in input)) continue;
    const value = input[key];
    if (value === null || value === '') { clean[key] = null; continue; }
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0 || number > 1000000) throw new Error(`${key} must be a whole number of 0 or more, or empty for unlimited`);
    clean[key] = number;
  }
  return clean;
}

// Initial plan for a new signup. TRIAL_DAYS > 0 starts a time-limited trial;
// otherwise the business starts on the trial plan with no end date.
function newBusinessDefaults(env = process.env, now = new Date()) {
  const trialDays = Number(env.TRIAL_DAYS) || 0;
  return {
    plan: 'trial',
    status: trialDays > 0 ? 'trial' : 'active',
    limits: { ...PLANS.trial.limits },
    features: {},
    subscriptionEndsAt: trialDays > 0 ? new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000) : null,
  };
}

module.exports = {
  FEATURES, FEATURE_KEYS, PLANS, PLAN_KEYS, STATUSES,
  featureEnabled, enabledFeatures, limitOf, accessState, featureForPath,
  publicSubscription, sanitizeFeatures, sanitizeLimits, newBusinessDefaults,
};
