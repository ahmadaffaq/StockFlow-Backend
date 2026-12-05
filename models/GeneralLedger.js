const mongoose = require('mongoose');
const tenantIsolation = require('../utils/tenantIsolation');

const generalLedgerSchema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true },
  journalEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry', required: true },
  transactionDate: { type: Date, default: Date.now },
  description: { type: String },
  debit: { type: Number, default: 0 },
  credit: { type: Number, default: 0 },
  runningBalance: { type: Number, required: true },
  createdAt: { type: Date, default: Date.now }
});

generalLedgerSchema.plugin(tenantIsolation);
module.exports = mongoose.model('GeneralLedger', generalLedgerSchema);
