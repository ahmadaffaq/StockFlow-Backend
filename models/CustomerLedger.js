const mongoose = require('mongoose');
const tenantIsolation = require('../utils/tenantIsolation');

const customerLedgerSchema = new mongoose.Schema({
  customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
  transactionDate: { type: Date, default: Date.now },
  transactionType: { type: String, enum: ['Sale', 'Payment', 'Refund', 'Opening Balance', 'Adjustment', 'Bad Debt Write-Off'], required: true },
  referenceId: { type: mongoose.Schema.Types.ObjectId, required: true }, // ID of Sale, Payment, etc.
  referenceModel: { type: String, required: true, enum: ['Sale', 'CustomerPayment', 'Customer'] },
  description: { type: String },
  debit: { type: Number, default: 0 },  // Increases customer balance (e.g. Sales)
  credit: { type: Number, default: 0 }, // Decreases customer balance (e.g. Payments)
  runningBalance: { type: Number, required: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  createdAt: { type: Date, default: Date.now }
});

customerLedgerSchema.plugin(tenantIsolation);
module.exports = mongoose.model('CustomerLedger', customerLedgerSchema);
