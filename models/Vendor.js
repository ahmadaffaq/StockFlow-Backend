const { defineModel } = require('../db/orm');

module.exports = defineModel('Vendor', {
  table: 'vendors',
  tenant: true,
  fields: {
    vendorName: { type: 'text', required: true },
    email: 'text',
    phone: 'text',
    companyName: 'text',
    // { street, city, state, country, postalCode }
    address: { type: 'json' },
    website: 'text',
    taxNumber: 'text',
    paymentTerms: 'text',
    preferredCurrency: 'text',
    notes: 'text',
    status: { type: 'text', default: 'Active' },
    createdAt: { type: 'date', default: () => new Date() }
  }
});
