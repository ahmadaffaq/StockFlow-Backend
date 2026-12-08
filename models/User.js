const bcrypt = require('bcryptjs');
const { defineModel } = require('../db/orm');

const User = defineModel('User', {
  table: 'users',
  tenant: true,
  hooks: {
    async beforeSave(doc) {
      if (doc.isModified('password')) doc.password = await bcrypt.hash(doc.password, 12);
    }
  },
  toJSON(ret) { delete ret.password; return ret; },
  fields: {
    username: { type: 'text', required: true, trim: true, minlength: 3, maxlength: 80 },
    password: { type: 'text', required: true },
    role: { type: 'text', enum: ['admin', 'staff'], default: 'staff' },
    shopName: 'text',
    sellingPoint: 'text',
    address: { type: 'text', trim: true, maxlength: 300 },
    phone: { type: 'text', trim: true, maxlength: 40 },
    productCategory: 'text',
    permissions: { type: 'json' },
    passwordVersion: { type: 'int', default: 0 },
    email: { type: 'text', lowercase: true, trim: true },
    passwordResetTokenHash: { type: 'text', hidden: true },
    passwordResetExpiresAt: { type: 'date', hidden: true }
  }
});

User.prototype.comparePassword = function comparePassword(candidate) {
  return bcrypt.compare(candidate, this.password);
};

module.exports = User;
