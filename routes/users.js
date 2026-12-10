const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { auth, admin, requireFeature } = require('../middleware/auth');
const { staffLimit } = require('../middleware/limits');
const tenantScope = require('../middleware/tenant');
router.use(auth, tenantScope);

// Get all sellers (users with role 'staff')
router.get('/sellers', auth, admin, async (req, res) => {
  try {
    const sellers = await User.find({ role: 'staff' }).select('-password');
    res.json(sellers);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch sellers' });
  }
});

router.post('/staff', auth, admin, requireFeature('staff'), staffLimit, async (req, res) => {
  try {
    const { username, password, email, shopName, sellingPoint, address, phone, productCategory } = req.body;
    if (!username || typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ message: 'Username and a valid password are required' });
    }
    const user = new User({
      username, password, email, tenantId: req.user.tenantId, role: 'staff',
      shopName, sellingPoint, address, phone, productCategory
    });
    await user.save();
    res.status(201).json({ id: user._id, username: user.username, role: user.role });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: 'Username or email already exists' });
    res.status(400).json({ message: 'Could not create staff account' });
  }
});


router.put('/:id/permissions', admin, requireFeature('staff'), async (req, res) => {
  try {
    const allowedModules = ['sales', 'customers', 'customerLedger', 'products', 'refunds', 'warrantyClaims'];
    const allowedActions = ['read', 'create', 'update', 'delete'];
    const permissions = req.body?.permissions;
    if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
      return res.status(400).json({ message: 'A permissions object is required' });
    }
    for (const [module, rights] of Object.entries(permissions)) {
      if (!allowedModules.includes(module) || !rights || typeof rights !== 'object' || Array.isArray(rights)) {
        return res.status(400).json({ message: `Invalid permission module: ${module}` });
      }
      for (const [action, enabled] of Object.entries(rights)) {
        if (!allowedActions.includes(action) || typeof enabled !== 'boolean') {
          return res.status(400).json({ message: `Invalid permission value: ${module}.${action}` });
        }
      }
    }
    const staff = await User.findOne({ _id: req.params.id, role: 'staff' });
    if (!staff) return res.status(404).json({ message: 'Staff member not found' });
    staff.permissions = permissions;
    await staff.save();
    res.json({ id: staff._id, username: staff.username, role: staff.role, permissions: staff.permissions });
  } catch (error) {
    res.status(500).json({ message: 'Could not update staff permissions' });
  }
});

module.exports = router;
