if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

const models = [
  require('../models/User'), require('../models/Product'), require('../models/Sale'),
  require('../models/PurchaseOrder'), require('../models/Vendor'), require('../models/Customer'),
  require('../models/CustomerPayment'), require('../models/CustomerLedger'), require('../models/Account'),
  require('../models/JournalEntry'), require('../models/GeneralLedger'), require('../models/AuditLog'),
  require('../models/Business')
];

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    for (const model of models) await model.createIndexes();
    console.log('Declared MongoDB indexes created successfully');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(error => { console.error('Index creation failed:', error.message); process.exitCode = 1; });
