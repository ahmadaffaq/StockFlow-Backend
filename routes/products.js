const express = require('express');
const router = express.Router();
const { getAll, getProductById, create, update, delete: del, setStatus, permanentDelete, getProductAnalytics } = require('../controllers/productController');
const { auth, admin } = require('../middleware/auth');
const { productLimit } = require('../middleware/limits');
const tenantScope = require('../middleware/tenant');
router.use(auth, tenantScope);


router.get('/', auth, getAll);
router.get('/:id', auth, getProductById);
router.get('/:id/analytics', auth, getProductAnalytics);
router.post('/', auth, admin, productLimit, create);
router.put('/:id', auth, admin, update);
router.patch('/:id/status', auth, admin, setStatus);
router.delete('/:id/permanent', auth, admin, permanentDelete);
router.delete('/:id', auth, admin, del);

module.exports = router;
