const mongoose = require('mongoose');
const tenantIsolation = require('../utils/tenantIsolation');

const saleItemSchema = new mongoose.Schema({
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  productName: String,
  SKU: String,
  quantity: { type: Number, required: true },
  perPiecePrice: { type: Number, required: true },
  unitCost: { type: Number, min: 0 },
  costBasis: { type: String, enum: ['sale-time', 'backfill-current-cost'] },
  discount: { type: Number, default: 0 },
  subtotal: { type: Number, required: true }
}, { _id: false });

const saleSchema = new mongoose.Schema({
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  sellerName: String, // for ease of reporting/display
  sellerAddress: { type: String, trim: true },
  sellerPhone: { type: String, trim: true, maxlength: 40 },
  businessName: { type: String, trim: true },
  cashierName: String,
  items: [saleItemSchema],
  totalQuantity: { type: Number, required: true },
  totalAmount: { type: Number, required: true },
  discountTotal: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  netAmount: { type: Number, required: true },
  accountingBaseAmount: { type: Number, min: 0 },
  accountingRevision: { type: Number, default: 0 },
  paymentStatus: { type: String, enum: ['Unpaid', 'Partial', 'Partial Paid', 'Paid', 'Credit'], default: 'Unpaid' },
  paymentMethod: { type: String, enum: ['Cash', 'Jazzcash', 'Bank transfer', 'Easypaisa', 'Cheque'], default: 'Cash' },
  paymentProofUrl: { type: String },
  cashAmount: { type: Number, default: 0 },
  changeAmount: { type: Number, default: 0 },
  paidAmount: { type: Number, default: 0 },
  invoiceNumber: { type: String },
  customerName: { type: String },
  customerContact: { type: String },
  customerEmail: { type: String }, // new
  customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer' },
  dueAmount: { type: Number, default: 0 },

  dueDate: { type: Date },

  createdAt: { type: Date, default: Date.now },

  // Email send tracking
  emailStatus: { type: String, enum: ['pending','sent','failed'], default: 'pending' },
  emailError: { type: String, default: '' },
  emailMessageId: { type: String, default: '' }
  ,
  edited: { type: Boolean, default: false },
  editedAt: { type: Date },
  paymentParts: [{
    amount: { type: Number, default: 0 },
    date: { type: Date, default: Date.now }
  }]
  ,
  refunds: [{
    items: [{
      productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
      productName: String,
      SKU: String,
      quantity: { type: Number, default: 0 },
      perPiecePrice: { type: Number, default: 0 },
      unitCost: { type: Number, min: 0 }
    }],
    totalRefundQty: { type: Number, default: 0 },
    totalRefundAmount: { type: Number, default: 0 },
    settlementMethod: { type: String, enum: ['Cash', 'Bank', 'Customer Credit'], default: 'Customer Credit' },
    creditAppliedToReceivable: { type: Number, default: 0 },
    creditIssued: { type: Number, default: 0 },
    refundedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    refundedByName: String,
    refundedByRole: String,
    reason: String,
    createdAt: { type: Date, default: Date.now }
  }],
  warrantyClaims: [{
    items: [{
      productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
      productName: String,
      SKU: String,
      quantity: { type: Number, default: 0 },
      unitCost: { type: Number, min: 0 },
      externalUnitCost: { type: Number, min: 0 },
      resolvedQuantity: { type: Number, default: 0 }
    }],
    totalWarrantyQty: { type: Number, default: 0 },
    claimedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    claimedByName: String,
    claimedByRole: String,
    reason: String,
    expectedPickupAt: { type: Date },
    status: { type: String, enum: ['pending', 'resolved'], default: 'pending' },
    fulfillmentMethod: { type: String, enum: ['own-stock', 'wait-company', 'external-shop'], default: 'wait-company' },
    customerFulfilled: { type: Boolean, default: false },
    externalShopName: { type: String, trim: true, maxlength: 160 },
    externalCost: { type: Number, min: 0, default: 0 },
    createdAt: { type: Date, default: Date.now }
  }]
});

saleSchema.plugin(tenantIsolation);
module.exports = mongoose.model('Sale', saleSchema);
