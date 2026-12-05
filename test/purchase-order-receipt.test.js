const test = require('node:test');
const assert = require('node:assert/strict');
const PurchaseOrder = require('../models/PurchaseOrder');
const Product = require('../models/Product');
const controller = require('../controllers/purchaseOrderController');

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('purchase orders persist the inventory receipt marker', () => {
  assert.equal(PurchaseOrder.schema.path('inventoryReceived').instance, 'Boolean');
  assert.equal(PurchaseOrder.schema.path('inventoryReceived').defaultValue, false);
});

test('first Received update claims the receipt and honors skipInventoryUpdate', async () => {
  const original = {
    findById: PurchaseOrder.findById,
    findByIdAndUpdate: PurchaseOrder.findByIdAndUpdate,
    findOneAndUpdate: PurchaseOrder.findOneAndUpdate,
    updateOne: PurchaseOrder.updateOne,
    findOne: Product.findOne
  };
  let claimed = 0;
  let productLookups = 0;
  const prevOrder = { orderStatus: 'Pending', inventoryReceived: false };
  const updatedOrder = { _id: 'po-1', orderStatus: 'Received', inventoryReceived: false, items: [] };
  PurchaseOrder.findById = async () => prevOrder;
  PurchaseOrder.findByIdAndUpdate = async (_id, body) => {
    assert.equal(body.skipInventoryUpdate, undefined);
    assert.equal(body.inventoryReceived, undefined);
    return updatedOrder;
  };
  PurchaseOrder.findOneAndUpdate = async (_filter, update) => {
    claimed += 1;
    updatedOrder.inventoryReceived = update.$set.inventoryReceived;
    return updatedOrder;
  };
  PurchaseOrder.updateOne = async () => ({ modifiedCount: 1 });
  Product.findOne = async () => { productLookups += 1; return null; };

  try {
    const res = response();
    await controller.update({ params: { id: 'po-1' }, body: { orderStatus: 'Received', skipInventoryUpdate: true } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.inventoryReceived, true);
    assert.equal(claimed, 1);
    assert.equal(productLookups, 0);
  } finally {
    Object.assign(PurchaseOrder, {
      findById: original.findById,
      findByIdAndUpdate: original.findByIdAndUpdate,
      findOneAndUpdate: original.findOneAndUpdate,
      updateOne: original.updateOne
    });
    Product.findOne = original.findOne;
  }
});

test('a previously received order moved back to Pending retains its marker', async () => {
  const original = {
    findById: PurchaseOrder.findById,
    findByIdAndUpdate: PurchaseOrder.findByIdAndUpdate,
    updateOne: PurchaseOrder.updateOne
  };
  const prevOrder = { orderStatus: 'Received', inventoryReceived: false };
  const updatedOrder = { _id: 'po-2', orderStatus: 'Pending', inventoryReceived: false, items: [] };
  let markerPersisted = false;
  PurchaseOrder.findById = async () => prevOrder;
  PurchaseOrder.findByIdAndUpdate = async () => updatedOrder;
  PurchaseOrder.updateOne = async (_filter, update) => {
    markerPersisted = update.$set.inventoryReceived === true;
    return { modifiedCount: 1 };
  };

  try {
    const res = response();
    await controller.update({ params: { id: 'po-2' }, body: { orderStatus: 'Pending' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(markerPersisted, true);
    assert.equal(res.body.inventoryReceived, true);
  } finally {
    PurchaseOrder.findById = original.findById;
    PurchaseOrder.findByIdAndUpdate = original.findByIdAndUpdate;
    PurchaseOrder.updateOne = original.updateOne;
  }
});
