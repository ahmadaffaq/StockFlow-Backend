const User = require('../models/User');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const Business = require('../models/Business');
const tenantContext = require('../utils/tenantContext');
const AccountingService = require('../services/accountingService');
const nodemailer = require('nodemailer');
const AuditLog = require('../models/AuditLog');
const { setAuthCookie, clearAuthCookie } = require('../utils/authCookie');
const { accessState, newBusinessDefaults } = require('../services/subscription');

// Currency chosen at signup: a 3-letter ISO code, otherwise the default.
const signupCurrency = value => {
  const code = String(value || '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : 'PKR';
};


exports.login = async (req, res) => {
  if (!process.env.JWT_SECRET) {
    return res.status(503).json({ message: 'Authentication is not configured' });
  }
  const { username, password } = req.body;
  const user = await User.findOne({ username }).setOptions({ skipTenantIsolation: true });
  if (!user || !(await user.comparePassword(password))) {
    return res.status(400).json({ message: 'Invalid credentials' });
  }
  // Tell the user why a suspended, closed or expired business cannot sign in.
  const access = accessState(await Business.findById(user.tenantId));
  if (!access.allowed) return res.status(403).json({ message: access.message, code: access.code });
  const token = jwt.sign({ id: user._id, role: user.role, passwordVersion: user.passwordVersion || 0 }, process.env.JWT_SECRET, { expiresIn: '1d' });
  setAuthCookie(res, token);
  res.json({ user: { id: String(user._id), username: user.username, email: user.email, role: user.role, tenantId: String(user.tenantId), permissions: user.permissions } });
};

exports.logout = async (_req, res) => {
  clearAuthCookie(res);
  res.json({ message: 'Logged out successfully' });
};


exports.register = async (req, res) => {
  const { username, password, email, businessName, shopName, sellingPoint, productCategory } = req.body;
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ message: 'Username and password are required' });
  }
  if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ message: 'Password must be at least 12 characters and no more than 72 UTF-8 bytes' });
  }
  const existingUser = await User.findOne({ username }).setOptions({ skipTenantIsolation: true });
  if (existingUser) {
    return res.status(400).json({ message: 'Username already exists' });
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: 'A valid email is required for account recovery' });
  }
  const requestedBusinessName = String(businessName || shopName || username).normalize('NFKC').trim();
  if (!requestedBusinessName || requestedBusinessName.length > 120) {
    return res.status(400).json({ message: 'Business name is required and must be no longer than 120 characters' });
  }
  const normalizedName = requestedBusinessName.toLocaleLowerCase('en');
  const existingBusiness = await Business.findOne({
    $or: [
      { normalizedName },
      { name: requestedBusinessName }
    ]
  }).collation({ locale: 'en', strength: 2 });
  if (existingBusiness) return res.status(409).json({ message: 'A business with this name already exists. Choose a different business name.' });
  let tenant;
  try {
    tenant = await Business.create({
      name: requestedBusinessName, normalizedName, email,
      currency: signupCurrency(req.body.currency),
      ...newBusinessDefaults(),
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.normalizedName) {
      return res.status(409).json({ message: 'A business with this name already exists. Choose a different business name.' });
    }
    throw error;
  }
  const user = new User({
    username, email, password, role: 'admin', tenantId: tenant._id,
    shopName: shopName || businessName, sellingPoint, productCategory
  });
  try {
    await user.save();
    tenant.ownerId = user._id;
    await tenant.save();
    await tenantContext.run({ tenantId: tenant._id }, () => AccountingService.seedDefaultAccounts());
    await tenantContext.run({ tenantId: tenant._id }, () => AuditLog.create({
      tenantId: tenant._id, actorId: user._id, action: 'POST /api/auth/register',
      resource: 'business', resourceId: String(tenant._id), statusCode: 201
    }));
  } catch (error) {
    await tenantContext.run({ tenantId: tenant._id }, async () => {
      await User.deleteOne({ _id: user._id }).catch(() => {});
      await require('../models/Account').deleteMany({}).catch(() => {});
    });
    await Business.deleteOne({ _id: tenant._id });
    throw error;
  }
  res.status(201).json({ message: 'Business registered successfully', user: { id: user._id, username, role: user.role }, tenantId: tenant._id });
};

exports.forgotPassword = async (req, res) => {
  const generic = { message: 'If the account exists, password reset instructions will be sent.' };
  const user = await User.findOne({ email: String(req.body.email || '').toLowerCase() })
    .setOptions({ skipTenantIsolation: true }).select('+passwordResetTokenHash +passwordResetExpiresAt');
  if (!user) return res.json(generic);

  const token = crypto.randomBytes(32).toString('hex');
  user.passwordResetTokenHash = crypto.createHash('sha256').update(token).digest('hex');
  user.passwordResetExpiresAt = new Date(Date.now() + 30 * 60 * 1000);
  await user.save();
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, EMAIL_FROM, CLIENT_URL } = process.env;
  if (!SMTP_USER || !SMTP_PASS || !CLIENT_URL) {
    console.error('Password reset email is not configured');
    return res.json(generic);
  }
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST || 'smtp.gmail.com', port: Number(SMTP_PORT) || 587,
    secure: SMTP_SECURE === 'true', auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
  const resetUrl = new URL('/reset-password', CLIENT_URL);
  resetUrl.searchParams.set('email', user.email);
  resetUrl.searchParams.set('token', token);
  await transporter.sendMail({
    from: EMAIL_FROM || SMTP_USER, to: user.email, subject: 'Reset your StockFlow password',
    text: `Reset your password using this link within 30 minutes: ${resetUrl}`
  });
  return res.json(generic);
};

exports.resetPassword = async (req, res) => {
  const { email, token, password } = req.body;
  if (!email || !token || typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ message: 'Email, reset token, and a valid password are required' });
  }
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const user = await User.findOne({
    email: String(email).toLowerCase(), passwordResetTokenHash: tokenHash,
    passwordResetExpiresAt: { $gt: new Date() }
  }).setOptions({ skipTenantIsolation: true }).select('+passwordResetTokenHash +passwordResetExpiresAt');
  if (!user) return res.status(400).json({ message: 'Reset token is invalid or expired' });
  user.password = password;
  user.passwordVersion += 1;
  user.passwordResetTokenHash = undefined;
  user.passwordResetExpiresAt = undefined;
  await user.save();
  await tenantContext.run({ tenantId: user.tenantId }, () => AuditLog.create({
    tenantId: user.tenantId, actorId: user._id, action: 'POST /api/auth/reset-password',
    resource: 'user', resourceId: String(user._id), statusCode: 200
  }));
  res.json({ message: 'Password reset successfully' });
};
