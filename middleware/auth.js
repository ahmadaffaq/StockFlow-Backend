const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Business = require('../models/Business');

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
  if (!business || business.status !== 'active') {
    return res.status(403).json({ message: 'Business account is unavailable' });
  }

  // If passwordVersion in token doesn't match current user's passwordVersion, password was changed
  const tokenPasswordVersion = decoded.passwordVersion || 0;
  const userPasswordVersion = user.passwordVersion || 0;
  if (tokenPasswordVersion !== userPasswordVersion) {
    return res.status(401).json({ message: 'Password changed. Please login again.' });
  }

  req.user = user;
  next();
}

function admin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin access required' });
  next();
}

module.exports = { auth, admin };
