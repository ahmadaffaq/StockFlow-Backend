const mongoose = require('mongoose');
const tenantIsolation = require('../utils/tenantIsolation');

const journalEntrySchema = new mongoose.Schema({
  date: { type: Date, default: Date.now },
  description: { type: String, required: true },
  referenceType: { type: String }, // e.g., 'Sale', 'Purchase', 'Payment', 'Expense'
  referenceId: { type: mongoose.Schema.Types.ObjectId },
  idempotencyKey: { type: String },
  reversalOf: { type: mongoose.Schema.Types.ObjectId, ref: 'JournalEntry' },
  entries: [{
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'Account', required: true },
    accountName: { type: String }, // redundant for quick access
    debit: { type: Number, default: 0 },
    credit: { type: Number, default: 0 }
  }],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  createdAt: { type: Date, default: Date.now }
});

journalEntrySchema.plugin(tenantIsolation);
journalEntrySchema.index(
  { tenantId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);
module.exports = mongoose.model('JournalEntry', journalEntrySchema);
