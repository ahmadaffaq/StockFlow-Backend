const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const tenantIsolation = require('../utils/tenantIsolation');


const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true, minlength: 3, maxlength: 80 },
  password: { type: String, required: true },
  role: { type: String, enum: ['admin', 'staff'], default: 'staff' },
  shopName: { type: String },
  sellingPoint: { type: String },
  address: { type: String, trim: true, maxlength: 300 },
  phone: { type: String, trim: true, maxlength: 40 },
  productCategory: { type: String },
  permissions: { type: mongoose.Schema.Types.Mixed, default: undefined },
  passwordVersion: { type: Number, default: 0 },
  email: { type: String, lowercase: true, trim: true, sparse: true, unique: true },
  passwordResetTokenHash: { type: String, select: false },
  passwordResetExpiresAt: { type: Date, select: false }
}, { toJSON: { transform: (_doc, ret) => { delete ret.password; delete ret.__v; return ret; } } });

userSchema.pre('save', async function() {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 12);
});

userSchema.methods.comparePassword = function(candidate) {
  return bcrypt.compare(candidate, this.password);
};

userSchema.plugin(tenantIsolation);
module.exports = mongoose.model('User', userSchema);
