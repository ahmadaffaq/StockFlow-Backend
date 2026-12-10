const express = require('express');
const router = express.Router();
const saleController = require('../controllers/saleController');
const { auth, admin, requireFeature } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
const permission = require('../middleware/permissions');
router.use(auth, tenantScope);

// Seller creates a new sale
router.post('/', auth, permission('sales', 'create'), saleController.createSale);
// List sales (Admin sees all, Seller sees their own)
router.get('/', auth, permission('sales', 'read', [['customerLedger', 'read'], ['refunds', 'create'], ['refunds', 'update'], ['warrantyClaims', 'create'], ['warrantyClaims', 'update']]), saleController.getSales);

// Resend email for a sale
router.post('/:id/resend-email', auth, admin, saleController.resendEmail);

// Refund items for a sale
router.post('/:id/refund', auth, requireFeature('refunds'), permission('refunds', 'create', [['refunds', 'update']]), saleController.refundSale);

// Warranty claim for items in a sale
router.post('/:id/warranty-claim', auth, requireFeature('refunds'), permission('warrantyClaims', 'create', [['warrantyClaims', 'update']]), saleController.claimWarranty);

// Get recent refunds (for notifications)
router.get('/refunds/recent', auth, saleController.getRecentRefunds);

// Get all refunds for a specific seller
router.get('/refunds', auth, permission('refunds', 'read'), saleController.getRefundsBySeller);

// Get recent warranty claims (for notifications)
router.get('/warranty/recent', auth, saleController.getRecentWarrantyClaims);
// Pending warranty claims shown beside products are available to admins only.
router.get('/warranty/pending', auth, admin, saleController.getPendingWarrantyClaims);

// Get sale by ID (must be after specific routes)
router.get('/:id', auth, permission('sales', 'read', [['sales', 'update'], ['refunds', 'create'], ['refunds', 'update'], ['warrantyClaims', 'create'], ['warrantyClaims', 'update']]), saleController.getSaleById);
// Update sale (limited fields)
router.put('/:id', auth, permission('sales', 'update'), saleController.updateSale);
// Delete sale while preserving an audit trail through accounting reversals.
router.delete('/:id', auth, admin, saleController.deleteSale);


// Delete all sales for a seller (admin only)
router.delete('/seller/:sellerId', auth, admin, saleController.deleteSalesBySeller);

// Delete all refunds for a seller (admin only)
router.delete('/refunds/seller/:sellerId', auth, admin, saleController.deleteRefundsBySeller);

module.exports = router;
