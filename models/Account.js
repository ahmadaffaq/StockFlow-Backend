const { defineModel } = require('../db/orm');

module.exports = defineModel('Account', {
  table: 'accounts',
  tenant: true,
  fields: {
    name: { type: 'text', required: true },
    code: { type: 'text', required: true },
    category: { type: 'text', enum: ['Assets', 'Liabilities', 'Income', 'Expenses', 'Equity'], required: true },
    type: 'text', // e.g. Cash, Bank, Accounts Receivable
    balance: { type: 'number', default: 0 },
    isSystemAccount: { type: 'boolean', default: false }, // default accounts cannot be deleted
    description: 'text',
    createdAt: { type: 'date', default: () => new Date() }
  }
});
