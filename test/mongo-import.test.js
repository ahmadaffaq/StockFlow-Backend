const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { useTestDatabase } = require('./helpers/testDatabase');
const db = require('../db/pool');
const { IMPORT_PLAN, mapId, transformDocument, findOrphans } = require('../scripts/lib/mongoImport');
const Business = require('../models/Business');
const Sale = require('../models/Sale');
const User = require('../models/User');
const Product = require('../models/Product');
const JournalEntry = require('../models/JournalEntry');

test('ObjectIds map to stable, valid UUIDs that keep their ordering', () => {
  const id = new ObjectId('68a0c0ee800de347d93202ff');
  assert.equal(mapId(id), '00000000-68a0-c0ee-800d-e347d93202ff');
  assert.equal(mapId('68a0c0ee800de347d93202ff'), mapId(id));
  assert.equal(mapId('not-an-object-id'), 'not-an-object-id');
  assert.equal(mapId(undefined), undefined);
  const earlier = mapId(new ObjectId('68a0c0ee800de347d93202fe'));
  assert.ok(earlier < mapId(id));
});

test('a legacy sale document converts including embedded ids, dates and extra fields', () => {
  const tenantId = new ObjectId();
  const sellerId = new ObjectId();
  const productId = new ObjectId();
  const refundId = new ObjectId();
  const createdAt = new Date('2025-03-04T05:06:07.000Z');
  const data = transformDocument(Sale, {
    _id: new ObjectId(), __v: 3, tenantId, sellerId, totalQuantity: 2, totalAmount: 20, netAmount: 20, createdAt,
    items: [{ productId, productName: 'W', quantity: 2, perPiecePrice: 10, subtotal: 20, costBasis: 'sale-time', unitCost: 4 }],
    refunds: [{ _id: refundId, items: [{ productId: String(productId), quantity: 1, perPiecePrice: 10 }], refundedBy: sellerId, totalRefundAmount: 10, createdAt }],
    emailStatus: 'sent_to_admin', somethingObsolete: true
  });
  assert.equal(data.tenantId, mapId(tenantId));
  assert.equal(data.sellerId, mapId(sellerId));
  assert.equal(data.items[0].productId, mapId(productId));
  assert.equal(data.refunds[0]._id, mapId(refundId));
  assert.equal(data.refunds[0].items[0].productId, mapId(productId), 'string ids inside embedded documents are mapped too');
  assert.equal(data.refunds[0].refundedBy, mapId(sellerId));
  assert.equal(data.createdAt, createdAt);
  assert.equal(data.somethingObsolete, undefined);
  assert.equal(data.__v, undefined);
});

test('orphaned foreign keys are reported', () => {
  const orphans = findOrphans(
    { businesses: new Set(['t1']), accounts: new Set(['a1']), journalentries: new Set(['j1']), customers: new Set() },
    {
      users: [{ _id: 'u1', tenantId: 't1' }, { _id: 'u2', tenantId: 'gone' }],
      generalledgers: [{ _id: 'g1', tenantId: 't1', accountId: 'a1', journalEntryId: 'j-missing' }],
      customerledgers: [{ _id: 'c1', tenantId: 't1', customerId: 'cust-missing' }]
    }
  );
  assert.deepEqual(orphans.map(orphan => `${orphan.collection}.${orphan.field}`).sort(),
    ['customerledgers.customerId', 'generalledgers.journalEntryId', 'users.tenantId']);
});

test('converted data imports into the Supabase schema without re-hashing passwords', async () => {
  const testDb = await useTestDatabase();
  try {
    const tenantId = new ObjectId();
    const userId = new ObjectId();
    const productId = new ObjectId();
    const accountId = new ObjectId();
    const hash = '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
    const source = {
      businesses: [{ _id: tenantId, name: 'Legacy Co', ownerId: userId, createdAt: new Date() }],
      users: [{ _id: userId, tenantId, username: 'legacy', password: hash, role: 'admin', email: 'LEGACY@EXAMPLE.COM', permissions: { sales: { read: true } } }],
      products: [{ _id: productId, tenantId, name: 'Item', category: 'C', SKU: 'S1', totalPieces: 5 }],
      journalentries: [{ _id: new ObjectId(), tenantId, description: 'x', entries: [{ _id: new ObjectId(), accountId, debit: 5, credit: 0 }] }],
      sales: [{
        _id: new ObjectId(), tenantId, sellerId: userId, totalQuantity: 1, totalAmount: 5, netAmount: 5,
        items: [{ productId, quantity: 1, perPiecePrice: 5, subtotal: 5 }], paymentParts: [{ _id: new ObjectId(), amount: 5, date: new Date() }]
      }]
    };
    for (const { collection, Model } of IMPORT_PLAN) {
      const docs = [];
      for (const raw of source[collection] || []) {
        const doc = new Model(transformDocument(Model, raw));
        await doc.validate();
        docs.push(doc);
      }
      await Model.insertMany(docs);
    }

    const user = await User.findById(mapId(userId)).setOptions({ skipTenantIsolation: true });
    assert.equal(user.password, hash, 'imported password hashes are stored as-is');
    assert.equal(user.email, 'legacy@example.com');
    assert.deepEqual(user.permissions, { sales: { read: true } });
    assert.equal((await Business.findById(mapId(tenantId))).ownerId, mapId(userId));
    const product = await Product.findById(mapId(productId)).setOptions({ skipTenantIsolation: true });
    assert.equal(product.status, 'active');
    assert.equal(product.totalPieces, 5);
    const sale = await Sale.findOne({}).setOptions({ skipTenantIsolation: true }).lean();
    assert.equal(sale.items[0].productId, mapId(productId));
    assert.equal(sale.paymentParts[0]._id, mapId(sale.paymentParts[0]._id));
    const journal = await JournalEntry.findOne({}).setOptions({ skipTenantIsolation: true }).lean();
    assert.equal(journal.entries[0].accountId, mapId(accountId));

    // Re-importing the same data fails loudly instead of duplicating it.
    await assert.rejects(Business.insertMany([new Business(transformDocument(Business, source.businesses[0]))]), error => error.code === 11000);
    const counts = await db.query('select (select count(*)::int from users) as users, (select count(*)::int from sales) as sales');
    assert.deepEqual(counts.rows[0], { users: 1, sales: 1 });
  } finally {
    await testDb.close();
  }
});

test('idempotency keys follow the id mapping and tenantless legacy rows get the default business', () => {
  const { mapIdsInText } = require('../scripts/lib/mongoImport');
  const hex = '65a1b2c3d4e5f6a7b8c9d0e1';
  assert.equal(mapIdsInText(`sale:${hex}:revenue`), `sale:${mapId(hex)}:revenue`);
  const data = transformDocument(Sale, { _id: hex }, { defaultTenantId: '65a1b2c3d4e5f6a7b8c9d0ff' });
  assert.equal(data.tenantId, mapId('65a1b2c3d4e5f6a7b8c9d0ff'));
});
