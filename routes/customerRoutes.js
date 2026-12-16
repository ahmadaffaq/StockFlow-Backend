const express = require('express');
const router = express.Router();
const customerController = require('../controllers/customerController');
const { auth, admin } = require('../middleware/auth');
const tenantScope = require('../middleware/tenant');
const permission = require('../middleware/permissions');
router.use(auth, tenantScope);

router.post('/', auth, permission('customers', 'create'), customerController.createCustomer);
router.get('/', auth, permission('customers', 'read', [['customerLedger', 'read']]), customerController.getAllCustomers);
router.get('/outstanding', auth, permission('customerLedger', 'read'), customerController.getOutstandingBalances);
router.delete('/delete-client', auth, admin, customerController.deleteCustomerByDetails);
router.get('/:id', auth, permission('customers', 'read'), customerController.getCustomerById);
router.post('/payment', auth, permission('customerLedger', 'create'), customerController.addPayment);
router.post('/:customerId/bad-debt-writeoff', auth, admin, customerController.writeOffCustomerBadDebt);
router.post('/:customerId/link-sales', auth, admin, customerController.linkSalesToCustomer);
router.post('/reconcile', auth, admin, customerController.reconcileBalances);
router.post('/:customerId/reconcile', auth, admin, customerController.reconcileBalances);
router.get('/ledger/:customerId', auth, permission('customerLedger', 'read'), customerController.getCustomerLedger);

module.exports = router;
