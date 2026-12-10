const { defineModel } = require('../db/orm');

module.exports = defineModel('Customer', {
  table: 'customers',
  tenant: true,
  fields: {
    name: { type: 'text', required: true },
    contact: { type: 'text', required: true },
    email: 'text',
    address: 'text',
    currentBalance: { type: 'number', default: 0 },
    totalPurchases: { type: 'number', default: 0 },
    totalPaid: { type: 'number', default: 0 },
    previousDue: { type: 'number', default: 0 },
    status: { type: 'text', enum: ['Active', 'Inactive'], default: 'Active' },
    createdAt: { type: 'date', default: () => new Date() }
  }
});
