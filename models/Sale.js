const { defineModel } = require('../db/orm');

// Embedded arrays (items, refunds, warranty claims, payment parts) are stored as
// JSONB on the sale row so a sale is still read and written as one unit.
const saleItem = {
  productId: { type: 'text', required: true },
  productName: 'text',
  SKU: 'text',
  quantity: { type: 'number', required: true },
  perPiecePrice: { type: 'number', required: true },
  unitCost: { type: 'number', min: 0 },
  costBasis: { type: 'text', enum: ['sale-time', 'backfill-current-cost'] },
  discount: { type: 'number', default: 0 },
  subtotal: { type: 'number', required: true }
};

module.exports = defineModel('Sale', {
  table: 'sales',
  tenant: true,
  fields: {
    sellerId: { type: 'uuid', required: true, ref: 'User' },
    sellerName: 'text',
    sellerAddress: { type: 'text', trim: true },
    sellerPhone: { type: 'text', trim: true, maxlength: 40 },
    businessName: { type: 'text', trim: true },
    cashierName: 'text',
    items: { type: 'array', of: saleItem, default: () => [] },
    totalQuantity: { type: 'number', required: true },
    totalAmount: { type: 'number', required: true },
    discountTotal: { type: 'number', default: 0 },
    discountAmount: { type: 'number', default: 0 },
    netAmount: { type: 'number', required: true },
    accountingBaseAmount: { type: 'number', min: 0 },
    accountingRevision: { type: 'int', default: 0 },
    paymentStatus: { type: 'text', enum: ['Unpaid', 'Partial', 'Partial Paid', 'Paid', 'Credit'], default: 'Unpaid' },
    paymentMethod: { type: 'text', enum: ['Cash', 'Jazzcash', 'Bank transfer', 'Easypaisa', 'Cheque'], default: 'Cash' },
    paymentProofUrl: 'text',
    cashAmount: { type: 'number', default: 0 },
    changeAmount: { type: 'number', default: 0 },
    paidAmount: { type: 'number', default: 0 },
    invoiceNumber: 'text',
    customerName: 'text',
    customerContact: 'text',
    customerEmail: 'text',
    customerId: { type: 'uuid', ref: 'Customer' },
    dueAmount: { type: 'number', default: 0 },
    dueDate: 'date',
    createdAt: { type: 'date', default: () => new Date() },

    // Email send tracking
    // 'sent_to_admin' is written by the invoice-email flow when no customer email exists.
    emailStatus: { type: 'text', enum: ['pending', 'sent', 'sent_to_admin', 'failed'], default: 'pending' },
    emailError: { type: 'text', default: '' },
    emailMessageId: { type: 'text', default: '' },
    edited: { type: 'boolean', default: false },
    editedAt: 'date',
    paymentParts: {
      type: 'array', subIds: true, default: () => [],
      of: { amount: { type: 'number', default: 0 }, date: { type: 'date', default: () => new Date() } }
    },
    refunds: {
      type: 'array', subIds: true, default: () => [],
      of: {
        items: {
          type: 'array',
          of: {
            productId: 'text',
            productName: 'text',
            SKU: 'text',
            quantity: { type: 'number', default: 0 },
            perPiecePrice: { type: 'number', default: 0 },
            unitCost: { type: 'number', min: 0 }
          }
        },
        totalRefundQty: { type: 'number', default: 0 },
        totalRefundAmount: { type: 'number', default: 0 },
        settlementMethod: { type: 'text', enum: ['Cash', 'Bank', 'Customer Credit'], default: 'Customer Credit' },
        creditAppliedToReceivable: { type: 'number', default: 0 },
        creditIssued: { type: 'number', default: 0 },
        refundedBy: 'text',
        refundedByName: 'text',
        refundedByRole: 'text',
        reason: 'text',
        createdAt: { type: 'date', default: () => new Date() }
      }
    },
    warrantyClaims: {
      type: 'array', subIds: true, default: () => [],
      of: {
        items: {
          type: 'array',
          of: {
            productId: 'text',
            productName: 'text',
            SKU: 'text',
            quantity: { type: 'number', default: 0 },
            unitCost: { type: 'number', min: 0 },
            externalUnitCost: { type: 'number', min: 0 },
            resolvedQuantity: { type: 'number', default: 0 }
          }
        },
        totalWarrantyQty: { type: 'number', default: 0 },
        claimedBy: 'text',
        claimedByName: 'text',
        claimedByRole: 'text',
        reason: 'text',
        expectedPickupAt: 'date',
        status: { type: 'text', enum: ['pending', 'resolved'], default: 'pending' },
        fulfillmentMethod: { type: 'text', enum: ['own-stock', 'wait-company', 'external-shop'], default: 'wait-company' },
        customerFulfilled: { type: 'boolean', default: false },
        externalShopName: { type: 'text', trim: true, maxlength: 160 },
        externalCost: { type: 'number', min: 0, default: 0 },
        createdAt: { type: 'date', default: () => new Date() }
      }
    }
  }
});
