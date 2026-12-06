const test = require('node:test');
const assert = require('node:assert/strict');
const describeMongoTarget = require('../utils/mongoTarget');

test('MongoDB diagnostics report host/database without exposing URI credentials', () => {
  const target = describeMongoTarget(
    'mongodb+srv://private-user:private-password@cluster0.example.mongodb.net/test?retryWrites=true',
    undefined,
    'MONGO_URI'
  );
  assert.deepEqual(target, {
    variable: 'MONGO_URI',
    host: 'cluster0.example.mongodb.net',
    database: 'test'
  });
  assert.equal(JSON.stringify(target).includes('private'), false);
});

test('explicit database setting takes precedence over a URI database path', () => {
  assert.equal(
    describeMongoTarget('mongodb+srv://user:pass@cluster0.example.mongodb.net/other', 'test', 'MONGO_URI').database,
    'test'
  );
});
