const express = require('express');
const db = require('../db/pool');
const Business = require('../models/Business');
const AuditLog = require('../models/AuditLog');
const { auth, admin } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
const cloudinary = require('../utils/cloudinary');
const { clearAuthCookie } = require('../utils/authCookie');
const Account = require('../models/Account');
const Customer = require('../models/Customer');
const CustomerLedger = require('../models/CustomerLedger');
const CustomerPayment = require('../models/CustomerPayment');
const GeneralLedger = require('../models/GeneralLedger');
const JournalEntry = require('../models/JournalEntry');
const Product = require('../models/Product');
const PurchaseOrder = require('../models/PurchaseOrder');
const Sale = require('../models/Sale');
const User = require('../models/User');
const Vendor = require('../models/Vendor');

const { publicSubscription } = require('../services/subscription');

const router = express.Router();

// The business's own profile plus its plan, modules and limits (read-only here;
// only the platform owner can change the subscription).
const profileResponse = business => ({
  id: business._id, name: business.name, email: business.email, phone: business.phone,
  address: business.address, website: business.website, currency: business.currency,
  subscription: publicSubscription(business),
});
router.use(auth, tenantScope);

router.get('/profile', async (req, res) => {
  const business = await Business.findById(req.user.tenantId).lean();
  if (!business) return res.status(404).json({ message: 'Business not found' });
  res.json(profileResponse(business));
});

router.put('/profile', admin, async (req, res) => {
  const allowed = ['name', 'email', 'phone', 'address', 'website', 'currency'];
  const updates = Object.fromEntries(Object.entries(req.body).filter(([key]) => allowed.includes(key)));
  if (updates.name !== undefined && !String(updates.name).trim()) return res.status(400).json({ message: 'Business name cannot be empty' });
  if (updates.name !== undefined) {
    updates.name = String(updates.name).normalize('NFKC').trim();
    const normalizedName = updates.name.toLocaleLowerCase('en');
    const duplicate = await Business.findOne({ _id: { $ne: req.user.tenantId }, $or: [{ normalizedName }, { name: updates.name }] }).collation({ locale: 'en', strength: 2 });
    if (duplicate) return res.status(409).json({ message: 'A business with this name already exists. Choose a different business name.' });
    updates.normalizedName = normalizedName;
  }
  const business = await Business.findByIdAndUpdate(req.user.tenantId, { $set: updates }, { new: true, runValidators: true });
  if (!business) return res.status(404).json({ message: 'Business not found' });
  res.json(profileResponse(business));
});


router.delete('/account', admin, async (req, res) => {
  const tenantId = String(req.user.tenantId);
  const business = await Business.findById(tenantId).lean();
  if (!business) return res.status(404).json({ message: 'Business account not found' });

  const confirmation = String(req.body?.confirmation || '');
  const confirmedName = String(req.body?.businessName || '').trim();
  if (confirmation !== 'DELETE BUSINESS ACCOUNT' || confirmedName !== String(business.name).trim()) {
    return res.status(400).json({ message: 'Business name and permanent-deletion confirmation did not match' });
  }

  const cloudinaryPrefix = `inventory/${tenantId}`;
  const missingCloudinaryConfig = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']
    .filter(name => !String(process.env[name] || '').trim());
  if (missingCloudinaryConfig.length) {
    return res.status(503).json({ message: 'Upload storage is not configured on the backend. No business records were deleted.' });
  }

  const getCloudinaryErrorDetails = error => ({
    message: error?.message || error?.error?.message || error?.error?.error?.message || 'Unknown Cloudinary error',
    httpCode: error?.http_code || error?.error?.http_code || error?.error?.error?.http_code,
    code: error?.code || error?.error?.code,
    name: error?.name || error?.error?.name
  });
  const isMissingCloudinaryResource = error => {
    const details = getCloudinaryErrorDetails(error);
    return details.httpCode === 404 || /not found|does not exist/i.test(details.message);
  };

  try {
    for (const resourceType of ['image', 'raw', 'video']) {
      try {
        // Cloudinary SDK v2 accepts callback before options.
        await cloudinary.api.delete_resources_by_prefix(
          cloudinaryPrefix,
          undefined,
          { resource_type: resourceType, invalidate: true }
        );
      } catch (error) {
        if (!isMissingCloudinaryResource(error)) throw error;
      }
    }
    try {
      await cloudinary.api.delete_folder(cloudinaryPrefix, undefined);
    } catch (error) {
      if (!isMissingCloudinaryResource(error)) throw error;
    }
  } catch (error) {
    const details = getCloudinaryErrorDetails(error);
    console.error('Business upload cleanup failed:', { tenantId, ...details });
    return res.status(502).json({ message: 'Could not remove all business uploads. No database records were deleted; check backend storage configuration and logs before retrying.' });
  }

  const session = await db.startSession();
  try {
    await session.withTransaction(async () => {
      const tenantModels = [
        Account, Customer, CustomerLedger, CustomerPayment, GeneralLedger,
        JournalEntry, Product, PurchaseOrder, Sale, Vendor, AuditLog, User
      ];
      for (const Model of tenantModels) {
        await Model.deleteMany({}, { session });
      }
      await Business.deleteOne({ _id: tenantId }, { session });
    });
  } catch (error) {
    console.error('Business account deletion failed:', { tenantId, message: error.message });
    return res.status(500).json({ message: 'Business deletion failed. Check the database and retry; upload cleanup may already have completed.' });
  } finally {
    await session.endSession();
  }

  clearAuthCookie(res);
  return res.json({ success: true, message: 'Business account and its tenant data were permanently deleted.' });
});

router.get('/audit-logs', admin, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const logs = await AuditLog.find().sort({ createdAt: -1 }).limit(limit).select('actorId action resource resourceId statusCode requestId createdAt').populate('actorId', 'username email').lean();
  res.json(logs);
});

module.exports = router;
