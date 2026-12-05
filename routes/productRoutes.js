const express = require('express');
const router = express.Router();
const productController = require('../controllers/productController');
const { auth, admin } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
router.use(auth, tenantScope);

// Get all products
router.get('/', auth, productController.getAll);
// Get product by ID
router.get('/:id', auth, productController.getProductById);
// Create product
router.post('/', auth, admin, productController.create);
// Update product
router.put('/:id', auth, admin, productController.update);
// Delete product
router.delete('/:id', auth, admin, productController.delete);

module.exports = router;
