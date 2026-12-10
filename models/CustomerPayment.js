const { defineModel } = require('../db/orm');

module.exports = defineModel('CustomerPayment', {
  table: 'customer_payments',
  tenant: true,
  fields: {
    customerId: { type: 'uuid', required: true, ref: 'Customer' },
    amount: { type: 'number', required: true },
    paymentDate: { type: 'date', default: () => new Date() },
    paymentMethod: { type: 'text', enum: ['Cash', 'Bank Transfer', 'Jazzcash', 'Easypaisa', 'Cheque'], required: true },
    referenceId: 'text', // a sale invoice id or external reference
    note: 'text',
    receivedBy: { type: 'uuid', ref: 'User' },
    createdAt: { type: 'date', default: () => new Date() }
  }
});
