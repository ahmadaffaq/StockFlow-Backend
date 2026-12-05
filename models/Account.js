const mongoose = require('mongoose');
const tenantIsolation = require('../utils/tenantIsolation');

const accountSchema = new mongoose.Schema({
  name: { type: String, required: true },
  code: { type: String, required: true },
  category: { 
    type: String, 
    enum: ['Assets', 'Liabilities', 'Income', 'Expenses', 'Equity'], 
    required: true 
  },
  type: { type: String }, // e.g., 'Cash', 'Bank', 'Accounts Receivable', etc.
  balance: { type: Number, default: 0 },
  isSystemAccount: { type: Boolean, default: false }, // Prevent deletion of default accounts
  description: { type: String },
  createdAt: { type: Date, default: Date.now }
});

accountSchema.index({ tenantId: 1, code: 1 }, { unique: true });
accountSchema.plugin(tenantIsolation);
module.exports = mongoose.model('Account', accountSchema);
