const express = require('express');
const router = express.Router();
const { check } = require('express-validator');
const purchaseOrderController = require('../controllers/purchaseOrderController');
const { auth, admin } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
router.use(auth, tenantScope, admin);

// Validation middleware
const validatePO = [
  check('vendorId', 'Vendor is required').notEmpty(),
  check('items', 'At least one item is required').isArray({ min: 1 }),
  check('items.*.itemCode', 'Item code is required').notEmpty(),
  check('items.*.quantityOrdered', 'Quantity must be a positive number').isFloat({ min: 0.01 }),
  check('items.*.unitPrice', 'Unit price must be a positive number').isFloat({ min: 0 })
];

// Create a new purchase order
router.post('/', auth, admin, validatePO, purchaseOrderController.create);

// Get all purchase orders with optional filtering
router.get('/', auth, admin, purchaseOrderController.getAll);

// Get a single purchase order
router.get('/:id', auth, admin, purchaseOrderController.getOne);

// Update a purchase order
router.put('/:id', auth, admin, validatePO, purchaseOrderController.update);

// Delete a purchase order
router.delete('/:id', auth, admin, purchaseOrderController.delete);

module.exports = router;
