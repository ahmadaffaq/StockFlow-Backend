const { defineModel } = require('../db/orm');

module.exports = defineModel('JournalEntry', {
  table: 'journal_entries',
  tenant: true,
  fields: {
    date: { type: 'date', default: () => new Date() },
    description: { type: 'text', required: true },
    referenceType: 'text', // e.g. Sale, Purchase, Payment, Expense
    referenceId: 'uuid',
    idempotencyKey: 'text',
    reversalOf: { type: 'uuid', ref: 'JournalEntry' },
    entries: {
      type: 'array', subIds: true, default: () => [],
      of: {
        accountId: { type: 'text', required: true },
        accountName: 'text', // redundant for quick access
        debit: { type: 'number', default: 0 },
        credit: { type: 'number', default: 0 }
      }
    },
    createdBy: { type: 'uuid', ref: 'User' },
    createdAt: { type: 'date', default: () => new Date() }
  }
});
