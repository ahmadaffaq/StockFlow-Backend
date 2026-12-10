'use strict';
// Authentication for the platform (SaaS owner) dashboard. Uses its own cookie,
// its own signing key and a "platform" scope claim, so a business user's token
// can never be used here and a platform token is useless on business routes.
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const PlatformAdmin = require('../models/PlatformAdmin');

const COOKIE_NAME = 'stockflow_platform_token';
const SESSION_HOURS = 12;

// PLATFORM_JWT_SECRET if set, otherwise a key derived from JWT_SECRET.
function signingKey() {
  if (process.env.PLATFORM_JWT_SECRET) return process.env.PLATFORM_JWT_SECRET;
  if (!process.env.JWT_SECRET) return null;
  return crypto.createHmac('sha256', process.env.JWT_SECRET).update('stockflow-platform-v1').digest('hex');
}

function cookieOptions() {
  const production = process.env.NODE_ENV === 'production';
  return { httpOnly: true, secure: production, sameSite: production ? 'none' : 'lax', path: '/api/platform', maxAge: SESSION_HOURS * 60 * 60 * 1000 };
}

function issueSession(res, admin) {
  const token = jwt.sign({ pid: String(admin._id), scope: 'platform', pv: admin.passwordVersion || 0 }, signingKey(), { expiresIn: `${SESSION_HOURS}h` });
  res.cookie(COOKIE_NAME, token, cookieOptions());
}

function clearSession(res) {
  const { maxAge, ...options } = cookieOptions();
  res.clearCookie(COOKIE_NAME, options);
}

async function platformAuth(req, res, next) {
  const key = signingKey();
  if (!key) return res.status(503).json({ message: 'Authentication is not configured' });
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) return res.status(401).json({ message: 'Platform sign-in required' });
  let decoded;
  try {
    decoded = jwt.verify(token, key);
  } catch (_error) {
    return res.status(401).json({ message: 'Platform session is not valid' });
  }
  if (decoded.scope !== 'platform' || !decoded.pid) return res.status(401).json({ message: 'Platform session is not valid' });
  const admin = await PlatformAdmin.findById(decoded.pid);
  if (!admin || admin.status !== 'active') return res.status(401).json({ message: 'Platform account is unavailable' });
  if ((decoded.pv || 0) !== (admin.passwordVersion || 0)) return res.status(401).json({ message: 'Password changed. Please sign in again.' });
  req.platformAdmin = admin;
  next();
}

// Only the platform owner may change businesses, plans and the team.
function platformOwner(req, res, next) {
  if (req.platformAdmin?.role !== 'owner') return res.status(403).json({ message: 'Only the platform owner can do this' });
  next();
}

module.exports = { COOKIE_NAME, platformAuth, platformOwner, issueSession, clearSession };
