'use strict';
// Plan usage limits set by the platform owner (services/subscription.js).
// Run after auth + tenantScope, so counts are scoped to the current business.
const Product = require('../models/Product');
const User = require('../models/User');
const { limitOf } = require('../services/subscription');

function limitReached(res, what, limit) {
  return res.status(403).json({
    message: `Your plan allows up to ${limit} ${what}. Contact support to upgrade your plan.`,
    code: 'PLAN_LIMIT_REACHED',
    limit,
  });
}

// Trashed products do not count towards the product limit.
async function productLimit(req, res, next) {
  const limit = limitOf(req.business, 'maxProducts');
  if (limit === null) return next();
  const used = await Product.countDocuments({ status: { $ne: 'trashed' } });
  if (used >= limit) return limitReached(res, 'products', limit);
  next();
}

async function staffLimit(req, res, next) {
  const limit = limitOf(req.business, 'maxStaff');
  if (limit === null) return next();
  const used = await User.countDocuments({ role: 'staff' });
  if (used >= limit) return limitReached(res, 'staff accounts', limit);
  next();
}

module.exports = { productLimit, staffLimit };
