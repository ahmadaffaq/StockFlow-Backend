const { defineModel } = require('../db/orm');

module.exports = defineModel('Business', {
  table: 'businesses',
  timestamps: true,
  hooks: {
    // Keep the case/width-insensitive uniqueness key in step with the display name.
    beforeValidate(doc) {
      if (doc.name) doc.normalizedName = String(doc.name).normalize('NFKC').trim().toLocaleLowerCase('en');
    }
  },
  fields: {
    name: { type: 'text', required: true, trim: true, maxlength: 120 },
    normalizedName: { type: 'text', hidden: true },
    email: { type: 'text', lowercase: true, trim: true },
    phone: { type: 'text', trim: true },
    address: { type: 'text', trim: true },
    website: { type: 'text', trim: true },
    currency: { type: 'text', default: 'PKR' },
    ownerId: { type: 'uuid', ref: 'User' },
    status: { type: 'text', enum: ['active', 'trial', 'suspended', 'cancelled'], default: 'active' },
    // Subscription and access, managed from the platform owner dashboard
    // (services/subscription.js holds the rules).
    plan: { type: 'text', default: 'trial' },
    features: { type: 'json', default: {} },
    limits: { type: 'json', default: {} },
    subscriptionEndsAt: { type: 'date' },
    suspendedReason: { type: 'text' },
    suspendedAt: { type: 'date' },
    platformNotes: { type: 'text', hidden: true },
    createdAt: { type: 'date', default: () => new Date() }
  }
});
