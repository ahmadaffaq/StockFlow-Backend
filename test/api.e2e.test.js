// End-to-end API flow against the real Express app and a real PostgreSQL engine
// (PGlite) built from the production migration.
const test = require('node:test');
const assert = require('node:assert/strict');
const { useTestDatabase } = require('./helpers/testDatabase');

process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'e2e-secret-that-is-long-enough-for-tests';
process.env.NODE_ENV = 'test';

let testDb;
let server;
let base;
let token;
const ORIGIN = 'http://localhost:5173';

async function api(method, path, body, { auth = token } = {}) {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      ...(auth ? { Authorization: `Bearer ${auth}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch (_error) { json = text; }
  return { status: response.status, body: json, headers: response.headers };
}

test.before(async () => {
  testDb = await useTestDatabase();
  const app = require('../server');
  await new Promise(resolve => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  await testDb.close();
});

const state = {};

test('register, log in and restore the session', async () => {
  const registered = await api('POST', '/auth/register', {
    username: 'owner1', password: 'a-very-long-password', email: 'Owner@Example.com', businessName: 'Acme Traders'
  }, { auth: null });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  state.tenantId = registered.body.tenantId;

  const duplicateBusiness = await api('POST', '/auth/register', {
    username: 'owner2', password: 'a-very-long-password', email: 'other@example.com', businessName: 'ACME traders'
  }, { auth: null });
  assert.equal(duplicateBusiness.status, 409);
  const duplicateUser = await api('POST', '/auth/register', {
    username: 'owner1', password: 'a-very-long-password', email: 'x@example.com', businessName: 'Another'
  }, { auth: null });
  assert.equal(duplicateUser.status, 400);

  const bad = await api('POST', '/auth/login', { username: 'owner1', password: 'wrong' }, { auth: null });
  assert.equal(bad.status, 400);
  const login = await api('POST', '/auth/login', { username: 'owner1', password: 'a-very-long-password' }, { auth: null });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.role, 'admin');
  state.userId = login.body.user.id;
  token = /stockflow_token=([^;]+)/.exec(login.headers.get('set-cookie'))[1];

  const session = await api('GET', '/auth/session');
  assert.equal(session.status, 200);
  assert.equal(session.body.user.username, 'owner1');
  assert.equal(session.body.user.tenantId, state.tenantId);

  const trial = await api('GET', '/accounting/trial-balance');
  assert.equal(trial.body.length, 10, 'default chart of accounts is seeded');
});

test('products: create with opening stock, list, update, status flow', async () => {
  const created = await api('POST', '/products', {
    name: 'Cable', category: 'Electrical', SKU: 'CBL-1', cartonQuantity: 2, piecesPerCarton: 10, losePieces: 0,
    costPerPiece: 5, sellingPerPiece: 8, warrantyMonths: 12
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.totalPieces, 20);
  assert.equal(created.body.status, 'active');
  assert.ok(created.body._id);
  state.productId = created.body._id;

  const duplicate = await api('POST', '/products', { name: 'Cable 2', category: 'Electrical', SKU: 'CBL-1' });
  assert.equal(duplicate.status, 400);

  const list = await api('GET', '/products');
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  const noDrafts = await api('GET', '/products?status=draft');
  assert.deepEqual(noDrafts.body, [], 'an empty product list is still a list');
  assert.equal((await api('GET', `/products/${state.productId}`)).body.SKU, 'CBL-1');
  assert.equal((await api('GET', '/products/not-a-real-id')).status, 404, 'malformed ids are simply not found');

  const pnl = await api('GET', '/accounting/profit-loss');
  assert.equal(pnl.status, 200);
  const trial = await api('GET', '/accounting/trial-balance');
  const inventory = trial.body.find(account => account.type === 'Inventory');
  assert.equal(inventory.balance, 100, 'opening stock is posted: 20 pieces x 5');

  const updated = await api('PUT', `/products/${state.productId}`, {
    name: 'Cable', category: 'Electrical', SKU: 'CBL-1', cartonQuantity: 2, piecesPerCarton: 10, losePieces: 0,
    costPerPiece: 5, sellingPerPiece: 9, warrantyMonths: 12, warrantyClaimedPieces: 0
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.sellingPerPiece, 9);

  const draft = await api('PATCH', `/products/${state.productId}/status`, { status: 'draft' });
  assert.equal(draft.body.status, 'draft');
  assert.deepEqual((await api('GET', '/products')).body, [], 'drafts are hidden from the active list');
  assert.equal((await api('GET', '/products?status=draft')).body.length, 1);
  assert.equal((await api('PATCH', `/products/${state.productId}/status`, { status: 'active' })).body.status, 'active');
});

test('customers, a credit sale with partial payment, and ledger balances', async () => {
  const customer = await api('POST', '/customers', { name: 'Zed', contact: '0300' });
  assert.equal(customer.status, 201);
  state.customerId = customer.body._id;

  const sale = await api('POST', '/sales', {
    customerId: state.customerId, customerName: 'Zed', customerContact: '0300',
    items: [{ productId: state.productId, productName: 'Cable', SKU: 'CBL-1', quantity: 3, perPiecePrice: 9 }],
    paidAmount: 10, paymentMethod: 'Cash', cashAmount: 10
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  state.saleId = sale.body._id;
  assert.equal(sale.body.netAmount, 27);
  assert.equal(sale.body.dueAmount, 17);
  assert.equal(sale.body.items[0].unitCost, 5, 'cost is captured at sale time');

  const product = (await api('GET', `/products/${state.productId}`)).body;
  assert.equal(product.totalPieces, 17);
  assert.equal(product.cartonQuantity, 1);
  assert.equal(product.losePieces, 7);

  const insufficient = await api('POST', '/sales', {
    items: [{ productId: state.productId, productName: 'Cable', SKU: 'CBL-1', quantity: 999, perPiecePrice: 9 }]
  });
  assert.equal(insufficient.status, 400);
  assert.match(insufficient.body.message, /Insufficient stock/);

  const ledger = await api('GET', `/customers/ledger/${state.customerId}`);
  assert.equal(ledger.body.length, 2);
  assert.deepEqual(ledger.body.map(entry => entry.runningBalance), [27, 17]);
  const customerNow = await api('GET', `/customers/${state.customerId}`);
  assert.equal(customerNow.body.currentBalance, 17);
  assert.equal((await api('GET', '/customers/outstanding')).body.length, 1);
  assert.deepEqual((await api('GET', '/customers/ledger/not-a-uuid')).body, []);

  const trial = (await api('GET', '/accounting/trial-balance')).body;
  const byType = Object.fromEntries(trial.map(account => [account.type, account.balance]));
  assert.equal(byType['Accounts Receivable'], 17);
  assert.equal(byType.Sales, 27);
  assert.equal(byType.Cash, 10);
  assert.equal(byType.COGS, 15);
  assert.equal(byType.Inventory, 85);

  const sales = await api('GET', '/sales');
  assert.equal(sales.body.length, 1);
  assert.equal((await api('GET', `/sales/${state.saleId}`)).body._id, state.saleId);
  assert.equal((await api('GET', '/sales/00000000-0000-4000-8000-000000000000')).status, 404);
});

test('customer payment is recorded against the receivable', async () => {
  const payment = await api('POST', '/customers/payment', { customerId: state.customerId, amount: 7, paymentMethod: 'Cash', note: 'part' });
  assert.equal(payment.status, 201, JSON.stringify(payment.body));
  const customer = (await api('GET', `/customers/${state.customerId}`)).body;
  assert.equal(customer.currentBalance, 10);
  const failed = await api('POST', '/customers/payment', { customerId: 'bad', amount: 1, paymentMethod: 'Cash' });
  assert.equal(failed.status, 400);
});

test('refund restocks, adjusts the sale and posts accounting', async () => {
  const refund = await api('POST', `/sales/${state.saleId}/refund`, {
    items: [{ productId: state.productId, quantity: 1 }], refundMethod: 'Customer Credit', reason: 'damaged box'
  });
  assert.equal(refund.status, 200, JSON.stringify(refund.body));
  assert.equal(refund.body.sale.netAmount, 18);
  assert.equal(refund.body.sale.refunds.length, 1);
  assert.match(refund.body.sale.refunds[0]._id, /^[0-9a-f-]{36}$/);
  assert.equal(refund.body.sale.refunds[0].settlementMethod, 'Customer Credit');

  assert.equal((await api('GET', `/products/${state.productId}`)).body.totalPieces, 18);
  const tooMany = await api('POST', `/sales/${state.saleId}/refund`, { items: [{ productId: state.productId, quantity: 50 }], refundMethod: 'Cash' });
  assert.equal(tooMany.status, 400);

  const recent = await api('GET', '/sales/refunds/recent');
  assert.equal(recent.status, 200);
  assert.equal(recent.body.length, 1);
  assert.equal(recent.body[0].totalRefundAmount, 9);
  const bySeller = await api('GET', `/sales/refunds?sellerId=${state.userId}`);
  assert.equal(bySeller.body.count, 1);
});

test('warranty claim from own stock, pending list, and stock release', async () => {
  const claim = await api('POST', `/sales/${state.saleId}/warranty-claim`, {
    items: [{ productId: state.productId, quantity: 1 }], reason: 'dead', fulfillmentMethod: 'own-stock'
  });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.sale.warrantyClaims.length, 1);
  assert.equal(claim.body.sale.warrantyClaims[0].status, 'pending');
  assert.equal((await api('GET', `/products/${state.productId}`)).body.totalPieces, 17);

  const recent = await api('GET', '/sales/warranty/recent');
  assert.equal(recent.body.length, 1);
  const pending = await api('GET', '/sales/warranty/pending');
  assert.equal(pending.body.length, 1);
  assert.equal(pending.body[0].quantity, 1);

  // Returning the claimed unit through a product edit resolves the claim.
  const product = (await api('GET', `/products/${state.productId}`)).body;
  const resolved = await api('PUT', `/products/${state.productId}`, {
    ...product, cartonQuantity: product.cartonQuantity, losePieces: product.losePieces, warrantyClaimedPieces: 0
  });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  const afterPending = await api('GET', '/sales/warranty/pending');
  assert.equal(afterPending.body.length, 0, 'the claim is resolved once its replacement is received');
});

test('editing a sale reverses and reposts its accounting', async () => {
  const sale = (await api('GET', `/sales/${state.saleId}`)).body;
  const edited = await api('PUT', `/sales/${state.saleId}`, {
    cashierName: 'Amy', paidAmount: 12, netAmount: 18, totalAmount: 18
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.cashierName, 'Amy');
  assert.equal(edited.body.accountingRevision, sale.accountingRevision + 1);
  const trial = (await api('GET', '/accounting/trial-balance')).body;
  const sheet = await api('GET', '/accounting/balance-sheet');
  assert.equal(sheet.status, 200);
  assert.equal(sheet.body.isBalanced, true, `balance sheet must balance: ${JSON.stringify(sheet.body.totalAssets)} vs ${sheet.body.totalLiabilities}+${sheet.body.totalEquity}`);
  assert.ok(trial.length >= 10);
  const journal = await api('GET', '/accounting/journal?limit=5');
  assert.equal(journal.status, 200);
  assert.ok(journal.body.length > 0 && journal.body[0].accountName);
  const account = trial.find(row => row.type === 'Sales');
  const accountLedger = await api('GET', `/accounting/ledger/${account._id}`);
  assert.ok(accountLedger.body.length >= 2);
});

test('purchase orders: create, list, receive once, restock inventory', async () => {
  const before = (await api('GET', `/products/${state.productId}`)).body.totalPieces;
  const created = await api('POST', '/purchase-orders', {
    vendorId: 'vendor-1', vendorName: 'Supply Co', shipToName: 'Acme', shipToPhone: '1', shipToEmail: 'a@b.co', shipToAddress: 'Here',
    paymentMethod: 'Cash Payment', paymentTerms: 'Cash Payment', cashPaid: 50,
    items: [{ itemCode: 'CBL-1', itemName: 'Cable', quantityOrdered: 10, uom: 'pcs', perPiecePrice: 5 }]
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.grandTotal, 50);
  assert.equal(created.body.paymentStatus, 'Paid');
  assert.match(created.body.items[0]._id, /^[0-9a-f-]{36}$/);
  state.poId = created.body._id;

  const list = await api('GET', '/purchase-orders?sortBy=poDate&sortOrder=desc');
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].items[0].brand ?? null, null);
  assert.equal((await api('GET', `/purchase-orders/${state.poId}`)).body.poNumber, created.body.poNumber);

  const body = { ...created.body, orderStatus: 'Received' };
  const received = await api('PUT', `/purchase-orders/${state.poId}`, body);
  assert.equal(received.status, 200, JSON.stringify(received.body));
  assert.equal(received.body.inventoryReceived, true);
  assert.equal((await api('GET', `/products/${state.productId}`)).body.totalPieces, before + 10);

  const again = await api('PUT', `/purchase-orders/${state.poId}`, { ...body, shippingCharges: 3 });
  assert.equal(again.status, 200);
  assert.equal((await api('GET', `/products/${state.productId}`)).body.totalPieces, before + 10, 'second save does not restock');

  const invalid = await api('POST', '/purchase-orders', { vendorId: 'v', items: [] });
  assert.equal(invalid.status === 400 || invalid.status === 422, true);
  assert.equal((await api('DELETE', `/purchase-orders/${state.poId}`)).status, 200);
});

test('vendors CRUD', async () => {
  const created = await api('POST', '/vendors', { vendorName: 'V1', address: { city: 'Lahore' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.address.city, 'Lahore');
  const id = created.body._id;
  assert.equal((await api('GET', '/vendors')).body.length, 1);
  assert.equal((await api('PUT', `/vendors/${id}`, { notes: 'good' })).body.notes, 'good');
  assert.equal((await api('GET', `/vendors/${id}`)).body.vendorName, 'V1');
  assert.equal((await api('DELETE', `/vendors/${id}`)).status, 200);
  assert.equal((await api('GET', `/vendors/${id}`)).status, 404);
});

test('staff accounts, permissions and tenant isolation', async () => {
  const staff = await api('POST', '/users/staff', { username: 'clerk1', password: 'another-long-password', email: 'clerk@example.com' });
  assert.equal(staff.status, 201, JSON.stringify(staff.body));
  const duplicate = await api('POST', '/users/staff', { username: 'clerk1', password: 'another-long-password' });
  assert.equal(duplicate.status, 409);
  const sellers = await api('GET', '/users/sellers');
  assert.equal(sellers.body.length, 1);
  assert.equal(sellers.body[0].password, undefined);

  const perms = await api('PUT', `/users/${staff.body.id}/permissions`, { permissions: { refunds: { read: true } } });
  assert.equal(perms.status, 200);
  assert.equal(perms.body.permissions.refunds.read, true);

  const login = await api('POST', '/auth/login', { username: 'clerk1', password: 'another-long-password' }, { auth: null });
  const staffToken = /stockflow_token=([^;]+)/.exec(login.headers.get('set-cookie'))[1];
  assert.equal((await api('GET', '/sales', undefined, { auth: staffToken })).status, 403, 'permissions replace the legacy defaults');
  assert.equal((await api('GET', '/vendors', undefined, { auth: staffToken })).status, 200);
  assert.equal((await api('POST', '/vendors', { vendorName: 'x' }, { auth: staffToken })).status, 403);

  // A second business cannot see the first one's data.
  await api('POST', '/auth/register', { username: 'rival', password: 'a-very-long-password', email: 'r@example.com', businessName: 'Rival Ltd' }, { auth: null });
  const rivalLogin = await api('POST', '/auth/login', { username: 'rival', password: 'a-very-long-password' }, { auth: null });
  const rivalToken = /stockflow_token=([^;]+)/.exec(rivalLogin.headers.get('set-cookie'))[1];
  assert.deepEqual((await api('GET', '/products', undefined, { auth: rivalToken })).body, [], 'a second business sees no products');
  assert.equal((await api('GET', `/products/${state.productId}`, undefined, { auth: rivalToken })).status, 404);
  assert.equal((await api('GET', `/sales/${state.saleId}`, undefined, { auth: rivalToken })).status, 404);
  assert.equal((await api('GET', '/accounting/trial-balance', undefined, { auth: rivalToken })).body.length, 10);
});

test('business profile and audit log', async () => {
  const profile = await api('GET', '/business/profile');
  assert.equal(profile.body.name, 'Acme Traders');
  assert.equal((await api('PUT', '/business/profile', { name: 'Rival Ltd' })).status, 409);
  assert.equal((await api('PUT', '/business/profile', { name: 'Acme Trading', phone: '123' })).body.name, 'Acme Trading');
  await new Promise(resolve => setTimeout(resolve, 200)); // audit rows are written after the response
  const logs = await api('GET', '/business/audit-logs?limit=5');
  assert.equal(logs.status, 200);
  assert.ok(logs.body.length > 0);
  assert.equal(logs.body[0].actorId.username, 'owner1');
});

test('password reset flow and token invalidation', async () => {
  const crypto = require('node:crypto');
  const db = require('../db/pool');
  assert.equal((await api('POST', '/auth/forgot-password', { email: 'owner@example.com' }, { auth: null })).status, 200);
  // Mail is not configured in tests, so install a known token directly.
  const rawToken = 'known-reset-token';
  await db.query('update users set password_reset_token_hash = $1, password_reset_expires_at = now() + interval \'10 minutes\' where username = $2',
    [crypto.createHash('sha256').update(rawToken).digest('hex'), 'owner1']);
  const reset = await api('POST', '/auth/reset-password', { email: 'owner@example.com', token: rawToken, password: 'brand-new-password-1' }, { auth: null });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal((await api('GET', '/auth/session')).status, 401, 'old tokens are invalidated by the password version');
  assert.equal((await api('POST', '/auth/reset-password', { email: 'owner@example.com', token: rawToken, password: 'brand-new-password-1' }, { auth: null })).status, 400);
  const login = await api('POST', '/auth/login', { username: 'owner1', password: 'brand-new-password-1' }, { auth: null });
  assert.equal(login.status, 200);
  token = /stockflow_token=([^;]+)/.exec(login.headers.get('set-cookie'))[1];
});

test('payments and edits on an invoice keep the customer balance in step', async () => {
  const customerBalance = async () => (await api('GET', `/customers/${state.customerId}`)).body;
  const before = await customerBalance();
  const sale = (await api('GET', `/sales/${state.saleId}`)).body;

  // A payment taken against the invoice (what the ledger "Add payment" does).
  const paid = await api('PUT', `/sales/${state.saleId}`, { paidAmount: Number(sale.paidAmount) + 3 });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.dueAmount, Math.max(0, Number(sale.netAmount) - Number(sale.paidAmount) - 3));
  let after = await customerBalance();
  assert.equal(after.currentBalance, before.currentBalance - 3);
  assert.equal(after.totalPaid, before.totalPaid + 3);

  // Reducing the invoice total lowers what the customer owes and has bought.
  await api('PUT', `/sales/${state.saleId}`, { netAmount: Number(sale.netAmount) - 2 });
  after = await customerBalance();
  assert.equal(after.currentBalance, before.currentBalance - 5);
  assert.equal(after.totalPurchases, before.totalPurchases - 2);

  // Saving again without money changes posts nothing new.
  const ledgerCount = (await api('GET', `/customers/ledger/${state.customerId}`)).body.length;
  await api('PUT', `/sales/${state.saleId}`, { cashierName: 'Bo' });
  const ledger = (await api('GET', `/customers/ledger/${state.customerId}`)).body;
  assert.equal(ledger.length, ledgerCount);
  assert.equal(ledger.at(-1).runningBalance, before.currentBalance - 5);

  // Undoing both changes (a lower payment, a higher total) restores the balance.
  await api('PUT', `/sales/${state.saleId}`, { paidAmount: Number(sale.paidAmount), netAmount: Number(sale.netAmount) });
  after = await customerBalance();
  assert.equal(after.currentBalance, before.currentBalance);
  assert.equal(after.totalPaid, before.totalPaid);
  assert.equal(after.totalPurchases, before.totalPurchases);
  state.balanceBeforeWriteOff = after.currentBalance;
});

test('linking walk-in invoices to a registered customer posts them to the ledger', async () => {
  const walkIn = await api('POST', '/sales', {
    customerName: 'Walk In', customerContact: '0311',
    items: [{ productId: state.productId, productName: 'Cable', SKU: 'CBL-1', quantity: 2, perPiecePrice: 10 }],
    paidAmount: 5, paymentMethod: 'Cash', cashAmount: 5
  });
  assert.equal(walkIn.status, 201, JSON.stringify(walkIn.body));
  const customer = (await api('POST', '/customers', { name: 'Walk In', contact: '0311' })).body;

  const linked = await api('POST', `/customers/${customer._id}/link-sales`, { saleIds: [walkIn.body._id] });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  assert.equal(linked.body.linked, 1);
  assert.equal(linked.body.customer.currentBalance, 15);
  assert.equal(linked.body.customer.totalPurchases, 20);
  assert.equal(linked.body.customer.totalPaid, 5);
  assert.equal((await api('GET', `/sales/${walkIn.body._id}`)).body.customerId, customer._id);
  const linkedLedger = (await api('GET', `/customers/ledger/${customer._id}`)).body;
  assert.equal(linkedLedger.length, 2);
  for (const entry of linkedLedger) {
    assert.equal(new Date(entry.transactionDate).getTime(), new Date(walkIn.body.createdAt).getTime(), 'linked invoice keeps its own date');
  }

  // An invoice that already belongs to a customer is never moved or re-posted.
  const again = await api('POST', `/customers/${customer._id}/link-sales`, { saleIds: [walkIn.body._id] });
  assert.equal(again.body.linked, 0);
  assert.equal(again.body.customer.currentBalance, 15);
  assert.equal((await api('POST', `/customers/${customer._id}/link-sales`, { saleIds: [] })).status, 400);

  await api('DELETE', `/sales/${walkIn.body._id}`);
});

test('an invoice payment reaches the customer balance even when accounting fails, and recheck repairs older gaps', async () => {
  const customer = (await api('POST', '/customers', { name: 'Mian', contact: '0300' })).body;
  const sale = (await api('POST', '/sales', {
    customerId: customer._id, customerName: 'Mian', customerContact: '0300',
    items: [{ productId: state.productId, productName: 'Cable', SKU: 'CBL-1', quantity: 3, perPiecePrice: 10 }],
    paidAmount: 5, paymentMethod: 'Cash', cashAmount: 5
  })).body;
  const balance = async () => (await api('GET', `/customers/${customer._id}`)).body;
  assert.equal((await balance()).currentBalance, 25);

  // 1. The accounting step throws after the invoice is saved: the customer's
  //    balance must still follow the payment.
  const AccountingService = require('../services/accountingService');
  const reverse = AccountingService.reverseSaleAccounting;
  AccountingService.reverseSaleAccounting = async () => { throw new Error('accounting down'); };
  try {
    const failed = await api('PUT', `/sales/${sale._id}`, { paidAmount: 15 });
    assert.equal(failed.status, 500);
  } finally {
    AccountingService.reverseSaleAccounting = reverse;
  }
  assert.equal((await api('GET', `/sales/${sale._id}`)).body.paidAmount, 15);
  let after = await balance();
  assert.equal(after.currentBalance, 15);
  assert.equal(after.totalPaid, 15);

  // 2. A gap left by older code (the invoice was paid, the ledger never heard).
  const customerController = require('../controllers/customerController');
  const sync = customerController.syncCustomerWithSale;
  customerController.syncCustomerWithSale = async () => [];
  try {
    assert.equal((await api('PUT', `/sales/${sale._id}`, { paidAmount: 30 })).status, 200);
  } finally {
    customerController.syncCustomerWithSale = sync;
  }
  assert.equal((await balance()).currentBalance, 15, 'ledger is out of step with the invoice');

  const recheck = await api('POST', `/customers/${customer._id}/reconcile`);
  assert.equal(recheck.status, 200, JSON.stringify(recheck.body));
  assert.equal(recheck.body.corrected.length, 1);
  assert.equal(recheck.body.corrected[0].fixed, 15);
  after = await balance();
  assert.equal(after.currentBalance, 0);
  assert.equal(after.totalPaid, 30);
  assert.equal(after.totalPurchases, 30);

  // Rechecking again, or every customer, changes nothing more.
  assert.equal((await api('POST', `/customers/${customer._id}/reconcile`)).body.corrected.length, 0);
  const all = await api('POST', '/customers/reconcile');
  assert.equal(all.status, 200);
  assert.equal(all.body.corrected.length, 0, JSON.stringify(all.body.corrected));

  await api('DELETE', `/sales/${sale._id}`);
});

test('deleting a sale reverses accounting; bad-debt write-off and customer deletion work', async () => {
  // 27 sale − 10 paid − 7 ledger payment − 9 credit refund − 2 extra paid on edit
  // leaves the customer 1 in credit, which cannot be written off.
  assert.equal(state.balanceBeforeWriteOff, -1);
  assert.equal((await api('POST', `/customers/${state.customerId}/bad-debt-writeoff`, { amount: 1, reason: 'x' })).status, 400);
  await api('PUT', `/sales/${state.saleId}`, { netAmount: 20 });
  assert.equal((await api('GET', `/customers/${state.customerId}`)).body.currentBalance, 1);

  const writeOff = await api('POST', `/customers/${state.customerId}/bad-debt-writeoff`, { amount: 1, reason: 'uncollectible' });
  assert.equal(writeOff.status, 200, JSON.stringify(writeOff.body));
  assert.equal((await api('POST', `/customers/${state.customerId}/bad-debt-writeoff`, { amount: 99999, reason: 'x' })).status, 400);

  const del = await api('DELETE', `/sales/${state.saleId}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  const trial = (await api('GET', '/accounting/trial-balance')).body;
  const sales = trial.find(account => account.type === 'Sales');
  assert.equal(sales.balance, 0);

  const removed = await api('DELETE', '/customers/delete-client?name=Zed&contact=0300');
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await api('GET', `/customers/${state.customerId}`)).status, 404);
});

test('permanent product deletion is blocked until stock is cleared', async () => {
  assert.equal((await api('DELETE', `/products/${state.productId}/permanent`)).status, 409);
  assert.equal((await api('DELETE', `/products/${state.productId}`)).status, 200);
  const trashed = await api('GET', '/products?status=trashed');
  assert.equal(trashed.body.length, 1);
  assert.equal((await api('DELETE', `/products/${state.productId}/permanent`)).status, 409);
});

test('health endpoint reports the database', async () => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).database, 'connected');
});
