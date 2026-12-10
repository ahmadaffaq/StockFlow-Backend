'use strict';
// Pure transformation logic for importing the legacy MongoDB data into Postgres.
// Kept free of I/O so it can be unit tested without either database.
const Business = require('../../models/Business');
const User = require('../../models/User');
const Product = require('../../models/Product');
const Customer = require('../../models/Customer');
const CustomerPayment = require('../../models/CustomerPayment');
const CustomerLedger = require('../../models/CustomerLedger');
const Account = require('../../models/Account');
const JournalEntry = require('../../models/JournalEntry');
const GeneralLedger = require('../../models/GeneralLedger');
const Sale = require('../../models/Sale');
const PurchaseOrder = require('../../models/PurchaseOrder');
const Vendor = require('../../models/Vendor');
const AuditLog = require('../../models/AuditLog');

// Parents first, so foreign keys are satisfied. `collection` is the MongoDB
// collection Mongoose created for the model.
const IMPORT_PLAN = [
  { collection: 'businesses', Model: Business },
  { collection: 'users', Model: User },
  { collection: 'products', Model: Product },
  { collection: 'customers', Model: Customer },
  { collection: 'accounts', Model: Account },
  { collection: 'vendors', Model: Vendor },
  { collection: 'journalentries', Model: JournalEntry },
  { collection: 'generalledgers', Model: GeneralLedger },
  { collection: 'customerpayments', Model: CustomerPayment },
  { collection: 'customerledgers', Model: CustomerLedger },
  { collection: 'sales', Model: Sale },
  { collection: 'purchaseorders', Model: PurchaseOrder },
  { collection: 'auditlogs', Model: AuditLog }
];

// Relationships that are real foreign keys in the Postgres schema.
const FOREIGN_KEYS = [
  { from: 'users', field: 'tenantId', to: 'businesses' },
  ...['products', 'customers', 'accounts', 'vendors', 'journalentries', 'generalledgers', 'customerpayments',
    'customerledgers', 'sales', 'purchaseorders', 'auditlogs'].map(from => ({ from, field: 'tenantId', to: 'businesses' })),
  { from: 'generalledgers', field: 'accountId', to: 'accounts' },
  { from: 'generalledgers', field: 'journalEntryId', to: 'journalentries' },
  { from: 'customerpayments', field: 'customerId', to: 'customers' },
  { from: 'customerledgers', field: 'customerId', to: 'customers' }
];

const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;
// Text fields that hold an id of another record (the rest are free text).
const TEXT_ID_FIELDS = new Set(['vendorId', 'createdBy', 'resourceId', 'referenceId']);
// Keys inside embedded documents whose string values are record ids.
const EMBEDDED_ID_KEYS = new Set(['_id', 'productId', 'refundedBy', 'claimedBy', 'accountId', 'vendorId', 'customerId', 'sellerId', 'createdBy', 'receivedBy']);

const isObjectIdLike = value => value !== null && typeof value === 'object'
  && (value._bsontype === 'ObjectId' || value._bsontype === 'ObjectID') && typeof value.toHexString === 'function';

// A 24-character ObjectId becomes a UUID that keeps its bytes (and therefore its
// creation-time ordering): 00000000-<hex[0:4]>-<hex[4:8]>-<hex[8:12]>-<hex[12:24]>.
// The mapping is deterministic, so the import can be re-run safely.
function mapId(value) {
  if (value === null || value === undefined) return value;
  const hex = isObjectIdLike(value) ? value.toHexString() : String(value);
  if (!OBJECT_ID_HEX.test(hex)) return String(value);
  const h = hex.toLowerCase();
  return `00000000-${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 24)}`;
}

function deepMap(value, key) {
  if (value === null || value === undefined) return value;
  if (isObjectIdLike(value)) return mapId(value);
  if (value instanceof Date) return value;
  if (value && value._bsontype === 'Decimal128') return Number(value.toString());
  if (value && (value._bsontype === 'Long' || value._bsontype === 'Int32' || value._bsontype === 'Double')) return Number(value.toString());
  if (Array.isArray(value)) return value.map(item => deepMap(item, key));
  if (typeof value === 'object') {
    const out = {};
    for (const [childKey, child] of Object.entries(value)) out[childKey] = deepMap(child, childKey);
    return out;
  }
  if (typeof value === 'string' && EMBEDDED_ID_KEYS.has(key) && OBJECT_ID_HEX.test(value)) return mapId(value);
  return value;
}

// Converts one MongoDB document into the plain data a model constructor expects.
// Ids are embedded in journal idempotency keys (e.g. `sale:<ObjectId>:revenue`).
// They must follow the id mapping, or later edits/refunds will not find the entry.
const mapIdsInText = text => text.replace(/\b[0-9a-f]{24}\b/gi, hex => mapId(hex));

// `defaultTenantId` assigns legacy rows that predate multi-tenancy to one business.
function transformDocument(Model, raw, { defaultTenantId } = {}) {
  const data = { _id: mapId(raw._id) };
  if (Model.tenant && defaultTenantId && (raw.tenantId === undefined || raw.tenantId === null)) data.tenantId = mapId(defaultTenantId);
  for (const [name, spec] of Model.fields) {
    let value = raw[name];
    if (value === undefined || value === null) continue;
    if (name === 'idempotencyKey' && typeof value === 'string') value = mapIdsInText(value);
    else if (spec.type === 'uuid') value = mapId(value);
    else if (spec.type === 'text' && TEXT_ID_FIELDS.has(name)) value = typeof value === 'string' && OBJECT_ID_HEX.test(value) ? mapId(value) : deepMap(value, name);
    else if (spec.type === 'array' || spec.type === 'json') value = deepMap(value, name);
    else value = deepMap(value, name);
    data[name] = value;
  }
  return data;
}

// Finds rows whose foreign keys point at records that were not exported.
function findOrphans(idsByCollection, rowsByCollection) {
  const orphans = [];
  for (const { from, field, to } of FOREIGN_KEYS) {
    const targets = idsByCollection[to] || new Set();
    for (const row of rowsByCollection[from] || []) {
      const value = row[field];
      if (value !== undefined && value !== null && !targets.has(String(value))) {
        orphans.push({ collection: from, id: row._id, field, missingIn: to, value });
      }
    }
  }
  return orphans;
}

module.exports = { mapIdsInText, IMPORT_PLAN, FOREIGN_KEYS, mapId, deepMap, transformDocument, findOrphans, isObjectIdLike };
