const test = require('node:test');
const assert = require('node:assert/strict');
const getMongoUri = require('../utils/mongoUri');

test('MongoDB URI resolution accepts Vercel Atlas integration name', () => {
  assert.equal(getMongoUri({ MONGODB_URI: 'atlas-uri' }), 'atlas-uri');
});

test('explicit MONGO_URI takes precedence over integration alias', () => {
  assert.equal(getMongoUri({ MONGO_URI: 'explicit-uri', MONGODB_URI: 'atlas-uri' }), 'explicit-uri');
});
