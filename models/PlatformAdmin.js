const bcrypt = require('bcryptjs');
const { defineModel } = require('../db/orm');

// SaaS operator accounts (platform owner and support staff). These are not
// tied to any business and can never sign in to a business dashboard.
const PlatformAdmin = defineModel('PlatformAdmin', {
  table: 'platform_admins',
  timestamps: true,
  hooks: {
    async beforeSave(doc) {
      if (doc.isModified('password')) doc.password = await bcrypt.hash(doc.password, 12);
    }
  },
  toJSON(ret) { delete ret.password; return ret; },
  fields: {
    username: { type: 'text', required: true, trim: true, minlength: 3, maxlength: 80 },
    email: { type: 'text', lowercase: true, trim: true },
    password: { type: 'text', required: true },
    role: { type: 'text', enum: ['owner', 'support'], default: 'support' },
    status: { type: 'text', enum: ['active', 'disabled'], default: 'active' },
    passwordVersion: { type: 'int', default: 0 },
    lastLoginAt: { type: 'date' },
    createdAt: { type: 'date', default: () => new Date() }
  }
});

PlatformAdmin.prototype.comparePassword = function comparePassword(candidate) {
  return bcrypt.compare(candidate, this.password);
};

module.exports = PlatformAdmin;
