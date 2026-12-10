const { defineModel } = require('../db/orm');

module.exports = defineModel('CustomerLedger', {
  table: 'customer_ledger_entries',
  tenant: true,
  fields: {
    customerId: { type: 'uuid', required: true, ref: 'Customer' },
    transactionDate: { type: 'date', default: () => new Date() },
    transactionType: { type: 'text', enum: ['Sale', 'Payment', 'Refund', 'Opening Balance', 'Adjustment', 'Bad Debt Write-Off'], required: true },
    referenceId: { type: 'uuid', required: true }, // ID of the Sale, Payment, etc.
    referenceModel: { type: 'text', required: true, enum: ['Sale', 'CustomerPayment', 'Customer'] },
    description: 'text',
    debit: { type: 'number', default: 0 },  // increases the customer balance (e.g. sales)
    credit: { type: 'number', default: 0 }, // decreases the customer balance (e.g. payments)
    runningBalance: { type: 'number', required: true },
    createdBy: { type: 'uuid', ref: 'User' },
    createdAt: { type: 'date', default: () => new Date() }
  }
});
