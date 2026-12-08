const { defineModel } = require('../db/orm');

module.exports = defineModel('GeneralLedger', {
  table: 'general_ledger_entries',
  tenant: true,
  fields: {
    accountId: { type: 'uuid', required: true, ref: 'Account' },
    journalEntryId: { type: 'uuid', required: true, ref: 'JournalEntry' },
    transactionDate: { type: 'date', default: () => new Date() },
    description: 'text',
    debit: { type: 'number', default: 0 },
    credit: { type: 'number', default: 0 },
    runningBalance: { type: 'number', required: true },
    createdAt: { type: 'date', default: () => new Date() }
  }
});
