const express = require('express');
const router = express.Router();
const vendorController = require('../controllers/vendorController');
const { auth, admin } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
router.use(auth, tenantScope);

// Create vendor
router.post('/', admin, vendorController.createVendor);
// Get all vendors
router.get('/', auth, vendorController.getAllVendors);
// Get vendor by ID
router.get('/:id', auth, vendorController.getVendorById);
// Update vendor
router.put('/:id', admin, vendorController.updateVendor);
// Delete vendor
router.delete('/:id', admin, vendorController.deleteVendor);

module.exports = router;
