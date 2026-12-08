const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { useTestDatabase } = require('./helpers/testDatabase');
const tenantContext = require('../utils/tenantContext');
const db = require('../db/pool');
const Business = require('../models/Business');
const User = require('../models/User');
const Product = require('../models/Product');
const Sale = require('../models/Sale');
const Account = require('../models/Account');
const Customer = require('../models/Customer');
const JournalEntry = require('../models/JournalEntry');
const GeneralLedger = require('../models/GeneralLedger');
const AuditLog = require('../models/AuditLog');
const AccountingService = require('../services/accountingService');

let testDb;
let tenantA;
let tenantB;
const inTenant = (tenant, fn) => tenantContext.run({ tenantId: tenant._id }, fn);

test.before(async () => {
  testDb = await useTestDatabase();
  tenantA = await Business.create({ name: 'Tenant A' });
  tenantB = await Business.create({ name: 'Tenant B' });
});
test.after(async () => { await testDb.close(); });

const productData = (overrides = {}) => ({ name: 'Widget', category: 'Tools', SKU: `SKU-${randomUUID()}`, costPerPiece: 4, sellingPerPiece: 9, ...overrides });

test('every model field has a matching column in the migration', async () => {
  for (const Model of [Business, User, Product, Sale, Account, Customer, JournalEntry, GeneralLedger, AuditLog,
    require('../models/CustomerLedger'), require('../models/CustomerPayment'), require('../models/PurchaseOrder'), require('../models/Vendor')]) {
    const { rows } = await db.query('select column_name from information_schema.columns where table_name = $1', [Model.table]);
    const columns = new Set(rows.map(row => row.column_name));
    for (const spec of Model.fields.values()) {
      assert.ok(columns.has(spec.column), `${Model.modelName}.${spec.name} -> ${Model.table}.${spec.column} is missing`);
    }
  }
});

test('documents round-trip with defaults, generated ids and normalised names', async () => {
  const business = await Business.create({ name: '  Café  Co ', email: 'OWNER@Example.COM' });
  assert.match(business._id, /^[0-9a-f-]{36}$/);
  const loaded = await Business.findById(business._id).select('+normalizedName');
  assert.equal(loaded.name, 'Café  Co');
  assert.equal(loaded.email, 'owner@example.com');
  assert.equal(loaded.currency, 'PKR');
  assert.equal(loaded.status, 'active');
  assert.equal(loaded.normalizedName, 'café  co');
  assert.equal(await Business.findById(business._id).then(doc => doc.normalizedName), undefined, 'hidden fields are not selected by default');
});

test('business names are unique regardless of case', async () => {
  await Business.create({ name: 'Unique Shop' });
  await assert.rejects(Business.create({ name: 'UNIQUE shop' }), error => {
    assert.equal(error.code, 11000);
    assert.equal(error.keyPattern.normalizedName, 1);
    return true;
  });
});

test('validation errors match the former Mongoose behaviour', async () => {
  await inTenant(tenantA, async () => {
    await assert.rejects(Product.create({ category: 'x', SKU: 'x' }), /Path `name` is required/);
    await assert.rejects(new Customer({ name: 'n', contact: 'c', status: 'Gone' }).save(), /not a valid enum value/);
    await assert.rejects(Product.create(productData({ costPerPiece: 'abc' })), error => error.name === 'CastError');
  });
});

test('tenant scoping hides other tenants and fails closed without a context', async () => {
  const sku = `SKU-${randomUUID()}`;
  await inTenant(tenantA, () => Product.create(productData({ SKU: sku })));
  await inTenant(tenantB, async () => {
    assert.equal(await Product.findOne({ SKU: sku }), null);
    await Product.create(productData({ SKU: sku })); // the same SKU is allowed in another tenant
  });
  await inTenant(tenantA, async () => {
    await assert.rejects(Product.create(productData({ SKU: sku })), error => error.code === 11000 && error.keyPattern.SKU === 1);
    assert.equal((await Product.find({ SKU: sku })).length, 1);
  });
  await assert.rejects(Product.find({}), /Tenant context is required/);
  assert.equal((await Product.find({ SKU: sku }).setOptions({ skipTenantIsolation: true })).length, 2);
});

test('a record cannot be written for another tenant', async () => {
  await inTenant(tenantA, async () => {
    const doc = new Product({ ...productData(), tenantId: tenantB._id });
    await assert.rejects(doc.save(), /another tenant/);
  });
});

test('updates are scoped to the tenant and cannot reassign ownership', async () => {
  const product = await inTenant(tenantA, () => Product.create(productData()));
  await inTenant(tenantB, async () => {
    const result = await Product.updateOne({ _id: product._id }, { $set: { name: 'hijacked' } });
    assert.equal(result.modifiedCount, 0);
    assert.equal(await Product.findByIdAndDelete(product._id), null);
  });
  await inTenant(tenantA, async () => {
    await Product.updateOne({ _id: product._id }, { $set: { name: 'renamed', tenantId: tenantB._id } });
    const reloaded = await Product.findById(product._id);
    assert.equal(reloaded.name, 'renamed');
    assert.equal(reloaded.tenantId, tenantA._id);
  });
});

test('save() writes only changed fields and detects in-place edits of embedded arrays', async () => {
  const seller = await inTenant(tenantA, () => User.create({ username: `seller-${randomUUID()}`, password: 'a-long-test-password', tenantId: tenantA._id }));
  const sale = await inTenant(tenantA, () => Sale.create({
    sellerId: seller._id, totalQuantity: 2, totalAmount: 20, netAmount: 20,
    items: [{ productId: randomUUID(), quantity: 2, perPiecePrice: 10, subtotal: 20, bogus: 'dropped' }]
  }));
  assert.equal(sale.items[0].bogus, undefined);
  await inTenant(tenantA, async () => {
    const loaded = await Sale.findById(sale._id);
    assert.equal(loaded.isModified('paidAmount'), false);
    loaded.items[0].quantity = 1; // mutate in place
    loaded.refunds.push({ items: [{ productId: 'p', quantity: 1, perPiecePrice: 10 }], totalRefundQty: 1, totalRefundAmount: 10 });
    loaded.paymentParts.push({ amount: 5 });
    await loaded.save();
    const refund = loaded.refunds[0];
    assert.match(refund._id, /^[0-9a-f-]{36}$/, 'new subdocuments receive ids on save');
    assert.equal(refund.settlementMethod, 'Customer Credit');

    const again = await Sale.findById(sale._id).lean();
    assert.equal(again.items[0].quantity, 1);
    assert.equal(again.refunds[0]._id, refund._id);
    assert.ok(again.refunds[0].createdAt instanceof Date);
    assert.equal(again.paymentParts[0].amount, 5);
    assert.equal(again.paymentStatus, 'Unpaid');
  });
});

test('required embedded fields are enforced', async () => {
  await inTenant(tenantA, async () => {
    await assert.rejects(Sale.create({
      sellerId: randomUUID(), totalQuantity: 1, totalAmount: 1, netAmount: 1,
      items: [{ productId: 'p', perPiecePrice: 1, subtotal: 1 }]
    }), /items\.0\.quantity/);
  });
});

test('filters: $or/$in/$ne/$exists/$gt and invalid ids matching nothing', async () => {
  await inTenant(tenantA, async () => {
    const tag = randomUUID();
    const a = await Product.create(productData({ name: `a-${tag}`, SKU: `a-${tag}`, totalPieces: 5 }));
    const b = await Product.create(productData({ name: `b-${tag}`, SKU: `b-${tag}`, totalPieces: 50, status: 'draft' }));
    const ids = (docs) => docs.map(doc => String(doc._id)).sort();

    assert.deepEqual(ids(await Product.find({ _id: { $in: [a._id, 'not-a-uuid', b._id] } })), ids([a, b]));
    assert.deepEqual(ids(await Product.find({ $or: [{ SKU: `a-${tag}` }, { SKU: { $in: [`b-${tag}`] } }] })), ids([a, b]));
    assert.deepEqual(ids(await Product.find({ SKU: { $in: [`a-${tag}`, `b-${tag}`] }, status: { $ne: 'draft' } })), ids([a]));
    assert.deepEqual(ids(await Product.find({ SKU: { $in: [`a-${tag}`, `b-${tag}`] }, totalPieces: { $gt: 10 } })), ids([b]));
    assert.deepEqual(ids(await Product.find({ SKU: `a-${tag}`, trashedAt: { $exists: false } })), ids([a]));
    assert.equal(await Product.findById('507f1f77bcf86cd799439011'), null, 'legacy ObjectId strings do not throw');
    assert.equal(await Product.countDocuments({ SKU: { $in: [`a-${tag}`, `b-${tag}`] } }), 2);
    const sorted = await Product.find({ SKU: { $in: [`a-${tag}`, `b-${tag}`] } }).sort({ totalPieces: -1 }).limit(1);
    assert.equal(sorted[0]._id, b._id);
    await assert.rejects(Product.find({ nonexistent: 1 }), /Unknown field/);
  });
});

test('JSON filters through $where use bound parameters', async () => {
  const seller = randomUUID();
  const productId = randomUUID();
  await inTenant(tenantA, async () => {
    await Sale.create({
      sellerId: seller, totalQuantity: 1, totalAmount: 1, netAmount: 1,
      items: [{ productId, quantity: 1, perPiecePrice: 1, subtotal: 1 }],
      warrantyClaims: [{ items: [{ productId, quantity: 1 }], status: 'pending' }]
    });
    const matches = await Sale.find({
      $where: {
        sql: "EXISTS (SELECT 1 FROM jsonb_array_elements(warranty_claims) AS claim, jsonb_array_elements(claim->'items') AS item WHERE item->>'productId' = ?)",
        params: [productId]
      }
    });
    assert.equal(matches.length, 1);
    const none = await Sale.find({ sellerId: seller, $where: { sql: 'jsonb_array_length(refunds) > 0', params: [] } });
    assert.equal(none.length, 0);
    const recent = await Sale.find({ sellerId: seller }).sortRaw("(warranty_claims->0->>'createdAt')::timestamptz DESC NULLS LAST").limit(5).lean();
    assert.equal(recent.length, 1);
  });
});

test('populate and select projections', async () => {
  const actor = await inTenant(tenantA, () => User.create({ username: `actor-${randomUUID()}`, password: 'a-long-test-password', email: `${randomUUID()}@example.com`, tenantId: tenantA._id }));
  await inTenant(tenantA, async () => {
    await AuditLog.create({ actorId: actor._id, action: 'POST /x', resource: 'x', statusCode: 201 });
    const logs = await AuditLog.find().select('actorId action').populate('actorId', 'username email').lean();
    const log = logs.find(entry => entry.actorId && entry.actorId._id === actor._id);
    assert.ok(log);
    assert.equal(log.actorId.username, actor.username);
    assert.equal(log.actorId.password, undefined);
    assert.equal(log.resource, undefined, 'unselected fields are not loaded');
    const users = await User.find({ _id: actor._id }).select('-password');
    assert.equal(users[0].password, undefined);
    assert.equal(JSON.parse(JSON.stringify(await User.findById(actor._id))).password, undefined, 'password is stripped from JSON');
  });
});

test('passwords are hashed once and verified', async () => {
  await inTenant(tenantA, async () => {
    const user = await User.create({ username: `hash-${randomUUID()}`, password: 'correct horse battery', tenantId: tenantA._id });
    const loaded = await User.findById(user._id);
    assert.notEqual(loaded.password, 'correct horse battery');
    assert.equal(await loaded.comparePassword('correct horse battery'), true);
    assert.equal(await loaded.comparePassword('wrong'), false);
    const hash = loaded.password;
    loaded.shopName = 'renamed';
    await loaded.save();
    assert.equal((await User.findById(user._id)).password, hash, 'unrelated saves do not re-hash');
    await assert.rejects(User.create({ username: loaded.username, password: 'another long password', tenantId: tenantA._id }), error => error.code === 11000);
  });
});

test('reset-token fields are hidden until requested and can be cleared', async () => {
  await inTenant(tenantA, async () => {
    const email = `${randomUUID()}@example.com`;
    const user = await User.create({ username: `reset-${randomUUID()}`, password: 'a-long-test-password', email, tenantId: tenantA._id });
    assert.equal((await User.findById(user._id)).passwordResetTokenHash, undefined);
    user.passwordResetTokenHash = 'abc';
    user.passwordResetExpiresAt = new Date(Date.now() + 60000);
    await user.save();
    const withToken = await User.findOne({ email, passwordResetTokenHash: 'abc', passwordResetExpiresAt: { $gt: new Date() } })
      .select('+passwordResetTokenHash +passwordResetExpiresAt');
    assert.equal(withToken.passwordResetTokenHash, 'abc');
    withToken.passwordResetTokenHash = undefined;
    withToken.passwordResetExpiresAt = undefined;
    await withToken.save();
    const cleared = await User.findById(user._id).select('+passwordResetTokenHash');
    assert.equal(cleared.passwordResetTokenHash, undefined);
  });
});

test('transactions commit together and roll back together', async () => {
  await inTenant(tenantA, async () => {
    const sku = `tx-${randomUUID()}`;
    const rolledBack = await db.startSession();
    await assert.rejects(rolledBack.withTransaction(async () => {
      await new Product(productData({ SKU: sku })).save({ session: rolledBack });
      throw new Error('boom');
    }), /boom/);
    assert.equal(await Product.findOne({ SKU: sku }), null);

    const committed = await db.startSession();
    await committed.withTransaction(async () => {
      const product = await Product.create(productData({ SKU: sku }), { session: committed });
      const inside = await Product.findById(product._id).session(committed);
      assert.equal(inside.SKU, sku);
    });
    await committed.endSession();
    assert.ok(await Product.findOne({ SKU: sku }));
  });
});

test('findOneAndUpdate claims atomically and returns the requested image', async () => {
  const PurchaseOrder = require('../models/PurchaseOrder');
  await inTenant(tenantA, async () => {
    const order = await PurchaseOrder.create({
      poNumber: `PO-${randomUUID()}`, vendorName: 'v', vendorId: 'vid', shipToName: 'n', shipToPhone: 'p',
      shipToEmail: 'e', shipToAddress: 'a', paymentMethod: 'Cash Payment', items: [{ itemCode: 'A', quantityOrdered: 3 }]
    });
    assert.match(order.items[0]._id, /^[0-9a-f-]{36}$/);
    const claim = () => PurchaseOrder.findOneAndUpdate({ _id: order._id, inventoryReceived: { $ne: true } }, { $set: { inventoryReceived: true } }, { new: true });
    const results = await Promise.all([claim(), claim(), claim()]);
    assert.equal(results.filter(Boolean).length, 1, 'only one concurrent caller wins the claim');
    const before = await PurchaseOrder.findByIdAndUpdate(order._id, { shippingCharges: 7 });
    assert.equal(before.shippingCharges, 0, 'default returns the pre-update document');
    const after = await PurchaseOrder.findByIdAndUpdate(order._id, { shippingCharges: 9 }, { new: true, runValidators: true });
    assert.equal(after.shippingCharges, 9);
    await assert.rejects(PurchaseOrder.findByIdAndUpdate(order._id, { orderStatus: 'Teleported' }, { runValidators: true }), /not a valid enum/);
  });
});

test('accounting: balances move atomically and the ledger records running totals', async () => {
  const tenant = await Business.create({ name: `Accounting ${randomUUID()}` });
  await tenantContext.run({ tenantId: tenant._id }, async () => {
    await AccountingService.seedDefaultAccounts();
    await AccountingService.seedDefaultAccounts(); // idempotent upsert
    const accounts = await Account.find().sort({ code: 1 });
    assert.equal(accounts.length, 10);

    const sale = { _id: randomUUID(), sellerId: randomUUID(), netAmount: 100, items: [{ quantity: 2, unitCost: 10 }] };
    // Post two overlapping entries that touch the same account concurrently.
    await Promise.all([
      AccountingService.recordSale(sale),
      AccountingService.recordCustomerPayment({ _id: sale._id, amount: 40, paymentMethod: 'Cash', receivedBy: sale.sellerId }, null, {
        referenceType: 'SalePayment', idempotencyKey: `sale:${sale._id}:initial-payment`
      })
    ]);
    const byType = Object.fromEntries((await Account.find()).map(account => [account.type, account.balance]));
    assert.equal(byType['Accounts Receivable'], 60);
    assert.equal(byType.Sales, 100);
    assert.equal(byType.Cash, 40);
    assert.equal(byType.COGS, 20);
    assert.equal(byType.Inventory, -20);

    // Idempotency: replaying the same key does not double post.
    await AccountingService.recordSale(sale);
    assert.equal((await Account.findOne({ type: 'Sales' })).balance, 100);

    // Reversal offsets every posting.
    await AccountingService.reverseSaleAccounting({ _id: sale._id, sellerId: sale.sellerId });
    const reversed = await Account.find();
    assert.ok(reversed.every(account => Math.abs(account.balance) < 1e-9), 'all balances return to zero');
    const ledger = await GeneralLedger.find({ accountId: (await Account.findOne({ type: 'Sales' }))._id }).sort({ transactionDate: 1, createdAt: 1 });
    assert.deepEqual(ledger.map(entry => entry.runningBalance), [100, 0]);
    await assert.rejects(AccountingService.createJournalEntry({ description: 'bad', entries: [{ accountId: accounts[0]._id, debit: 5 }] }), /Unbalanced/);
  });
});

test('deleting a business removes its data in one transaction', async () => {
  const tenant = await Business.create({ name: `Doomed ${randomUUID()}` });
  await tenantContext.run({ tenantId: tenant._id }, async () => {
    await Product.create(productData());
    await Customer.create({ name: 'c', contact: '1' });
    const session = await db.startSession();
    await session.withTransaction(async () => {
      for (const Model of [Product, Customer]) await Model.deleteMany({}, { session });
      await Business.deleteOne({ _id: tenant._id }, { session });
    });
    assert.equal(await Business.findById(tenant._id), null);
  });
  const { rows } = await db.query('select count(*)::int as n from products where tenant_id = $1', [tenant._id]);
  assert.equal(rows[0].n, 0);
});
