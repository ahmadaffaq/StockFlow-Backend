const { defineModel } = require('../db/orm');

module.exports = defineModel('PurchaseOrder', {
  table: 'purchase_orders',
  tenant: true,
  fields: {
    poNumber: { type: 'text', required: true },
    poDate: { type: 'date', default: () => new Date() },
    expectedDeliveryDate: 'date',
    orderStatus: { type: 'text', enum: ['Pending', 'Approved', 'Received', 'Partially Received', 'Cancelled'], default: 'Pending' },
    // Set once when receipt is processed so changing status later cannot restock twice.
    inventoryReceived: { type: 'boolean', default: false },
    paymentStatus: { type: 'text', enum: ['Unpaid', 'Partially Paid', 'Paid'], default: 'Unpaid' },
    reference: 'text',

    vendorName: { type: 'text', required: true },
    vendorId: { type: 'text', required: true },
    contactPerson: 'text',
    vendorAddress: 'text',
    vendorPhone: 'text',
    vendorEmail: 'text',

    // Ship To Information
    shipToName: { type: 'text', required: true },
    shipToPhone: { type: 'text', required: true },
    shipToEmail: { type: 'text', required: true },
    shipToAddress: { type: 'text', required: true },

    items: {
      type: 'array', subIds: true, default: () => [],
      of: {
        itemCode: 'text',
        itemName: 'text',
        description: 'text',
        quantityOrdered: 'number',
        uom: 'text',
        perPiecePrice: 'number',
        unitPrice: 'number',
        tax: 'number',
        discount: 'number',
        totalLineAmount: 'number',
        cartonQuantity: { type: 'number', default: 0 },
        piecesPerCarton: { type: 'number', default: 0 },
        losePieces: { type: 'number', default: 0 },
        itemSource: { type: 'text', default: 'AdminProductList' }
      }
    },

    subtotal: { type: 'number', default: 0 },
    taxTotal: { type: 'number', default: 0 },
    discountTotal: { type: 'number', default: 0 },
    shippingCharges: { type: 'number', default: 0 },
    grandTotal: { type: 'number', default: 0 },

    paymentTerms: { type: 'text', enum: ['Net 30', 'Net 60', 'COD', 'Advance Payment', 'Partial Payment', 'Cash Payment'] },
    paymentMethod: { type: 'text', enum: ['Bank Transfer', 'Cheque', 'Cash Payment'], required: true },
    deliveryMethod: { type: 'text', enum: ['Courier', 'In-house transport'] },
    deliveryLocation: 'text',

    // Optional specific receipt URLs
    bankReceipt: 'text',
    chequeReceipt: 'text',

    createdBy: 'text',
    approvedBy: 'text',
    attachments: { type: 'array', default: () => [] },
    purchaseType: { type: 'text', enum: ['Local', 'International'], default: 'Local' },
    currency: { type: 'text', enum: ['PKR', 'DOLLAR', 'YAN'], default: 'PKR' },
    advanceAmount: { type: 'number', default: 0 },
    creditAmount: { type: 'number', default: 0 },
    initialPayment: { type: 'number', default: 0 },
    initialPaymentDateTime: 'date',
    finalPayment: { type: 'number', default: 0 },
    finalPaymentDateTime: 'date',
    advancePaymentDateTime: 'date',
    advanceApprovedBy: 'text',
    cashPaid: { type: 'number', default: 0 },
    cashPaymentDateTime: 'date'
  }
});
