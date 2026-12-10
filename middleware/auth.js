const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Business = require('../models/Business');
const { accessState, featureEnabled, featureForPath } = require('../services/subscription');

async function auth(req, res, next) {
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ message: 'Authentication is not configured' });
  }
  const authorization = req.header('Authorization') || '';
  const token = authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : req.cookies?.stockflow_token;
  if (!token) return res.status(401).json({ message: 'No token, authorization denied' });
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (_error) {
    return res.status(401).json({ message: 'Token is not valid' });
  }

  // Auth runs before tenantScope, so this signed user lookup must be the only
  // tenant-isolation bypass in request middleware.
  const user = await User.findById(decoded.id).setOptions({ skipTenantIsolation: true });
  if (!user) return res.status(401).json({ message: 'User not found' });
  if (!user.tenantId) return res.status(403).json({ message: 'Business data migration is required' });
  const business = await Business.findById(user.tenantId);
  // Suspended, closed and expired businesses are refused on every request.
  const access = accessState(business);
  if (!access.allowed) {
    return res.status(403).json({ message: access.message, code: access.code });
  }
  // Modules the platform owner switched off are refused here, not just hidden.
  const feature = featureForPath(req.baseUrl);
  if (feature && !featureEnabled(business, feature)) {
    return res.status(403).json({ message: 'This feature is not included in your plan. Contact support to enable it.', code: 'FEATURE_DISABLED', feature });
  }

  // If passwordVersion in token doesn't match current user's passwordVersion, password was changed
  const tokenPasswordVersion = decoded.passwordVersion || 0;
  const userPasswordVersion = user.passwordVersion || 0;
  if (tokenPasswordVersion !== userPasswordVersion) {
    return res.status(401).json({ message: 'Password changed. Please login again.' });
  }

  req.user = user;
  req.business = business;
  next();
}

// Route guard for a module that lives inside a broader router (e.g. refunds in /api/sales).
function requireFeature(key) {
  return function featureCheck(req, res, next) {
    if (featureEnabled(req.business, key)) return next();
    return res.status(403).json({ message: 'This feature is not included in your plan. Contact support to enable it.', code: 'FEATURE_DISABLED', feature: key });
  };
}

function admin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin access required' });
  next();
}

module.exports = { auth, admin, requireFeature };
