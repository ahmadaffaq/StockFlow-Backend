'use strict';
// A deliberately small Postgres data layer that keeps the call patterns the
// controllers already use (documents with save(), findById(), .session(),
// populate(), tenant scoping) while running plain parameterised SQL.
//
// Column names are only ever taken from a model's declared field map, never from
// request data, so filters/sorts built from user input cannot inject SQL.
const { randomUUID } = require('node:crypto');
const tenantContext = require('../utils/tenantContext');
const db = require('./pool');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === 'string' && UUID_RE.test(value);
const registry = new Map();
const PG_TYPES = { uuid: 'uuid', text: 'text', number: 'float8', int: 'int4', boolean: 'boolean', date: 'timestamptz' };
const INVALID = Symbol('invalid');

class ValidationError extends Error {
  constructor(message, errors = {}) { super(message); this.name = 'ValidationError'; this.errors = errors; }
}
class CastError extends Error {
  constructor(message, path) { super(message); this.name = 'CastError'; this.path = path; }
}

const snake = name => name
  .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
  .toLowerCase();

function normalizeFields(fields, { allowHidden = true } = {}) {
  const map = new Map();
  for (const [name, raw] of Object.entries(fields)) {
    const spec = typeof raw === 'string' ? { type: raw } : { ...raw };
    if (spec.of) spec.of = normalizeFields(spec.of, { allowHidden: false });
    spec.name = name;
    spec.column = spec.column || snake(name);
    if (!allowHidden) delete spec.hidden;
    map.set(name, spec);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Casting & validation
// ---------------------------------------------------------------------------
const isEmpty = value => value === undefined || value === null;
const defaultFor = (spec, { dynamic = true } = {}) => {
  if (!('default' in spec)) return undefined;
  if (typeof spec.default === 'function') return dynamic ? spec.default() : undefined;
  return spec.default && typeof spec.default === 'object' ? structuredClone(spec.default) : spec.default;
};

function castScalar(spec, value, path) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  switch (spec.type) {
    case 'uuid': {
      const candidate = typeof value === 'object' && value !== null && value._id !== undefined ? value._id : value;
      const text = String(candidate);
      if (!isUuid(text)) throw new CastError(`Cast to uuid failed for value "${text}" at path "${path}"`, path);
      return text.toLowerCase();
    }
    case 'text': {
      let text = typeof value === 'string' ? value : String(value);
      if (spec.trim) text = text.trim();
      if (spec.lowercase) text = text.toLowerCase();
      return text;
    }
    case 'number':
    case 'int': {
      if (typeof value === 'string' && value.trim() === '') return null;
      const number = typeof value === 'number' ? value : Number(value);
      if (Number.isNaN(number)) throw new CastError(`Cast to Number failed for value "${value}" at path "${path}"`, path);
      return number;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 1 || value === '1') return true;
      if (value === 'false' || value === 0 || value === '0') return false;
      throw new CastError(`Cast to Boolean failed for value "${value}" at path "${path}"`, path);
    }
    case 'date': {
      if (typeof value === 'string' && value.trim() === '') return null;
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) throw new CastError(`Cast to date failed for value "${value}" at path "${path}"`, path);
      return date;
    }
    default:
      return value;
  }
}

function castSubdocument(fields, source, { subIds, path }) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new CastError(`Cast to embedded document failed at path "${path}"`, path);
  }
  const result = {};
  if (subIds) result._id = source._id ? String(source._id) : randomUUID();
  for (const [name, spec] of fields) {
    let value = source[name];
    if (value === undefined) value = defaultFor(spec);
    value = castField(spec, value, `${path}.${name}`);
    if (value !== undefined) result[name] = value;
  }
  return result;
}

// A null (or blank-string) value for a NOT NULL column that has a default falls
// back to that default instead of writing an explicit NULL.
const nullToDefault = (spec, value) => (
  value === null && !spec.nullable && !spec.required && 'default' in spec ? defaultFor(spec) : value
);

function castField(spec, value, path) {
  if (value === undefined) return value;
  if (value === null) return nullToDefault(spec, value);
  if (spec.type === 'array') {
    const list = Array.isArray(value) ? value : [value];
    return spec.of ? list.map(item => castSubdocument(spec.of, item, { subIds: spec.subIds, path })) : list;
  }
  return nullToDefault(spec, castScalar(spec, value, path));
}

function validateValue(spec, value, path, errors) {
  const missing = isEmpty(value) || (spec.type === 'text' && value === '');
  if (spec.required && missing) { errors[path] = `Path \`${path}\` is required.`; return; }
  if (missing) return;
  if (spec.enum && !spec.enum.includes(value)) errors[path] = `\`${value}\` is not a valid enum value for path \`${path}\`.`;
  if (typeof value === 'number') {
    if (spec.min !== undefined && value < spec.min) errors[path] = `Path \`${path}\` (${value}) is less than minimum allowed value (${spec.min}).`;
    if (spec.max !== undefined && value > spec.max) errors[path] = `Path \`${path}\` (${value}) is more than maximum allowed value (${spec.max}).`;
  }
  if (typeof value === 'string') {
    if (spec.maxlength !== undefined && value.length > spec.maxlength) errors[path] = `Path \`${path}\` (\`${value}\`) is longer than the maximum allowed length (${spec.maxlength}).`;
    if (spec.minlength !== undefined && value.length < spec.minlength) errors[path] = `Path \`${path}\` (\`${value}\`) is shorter than the minimum allowed length (${spec.minlength}).`;
  }
  if (spec.type === 'array' && spec.of && Array.isArray(value)) {
    value.forEach((item, index) => {
      for (const [name, sub] of spec.of) validateValue(sub, item?.[name], `${path}.${index}.${name}`, errors);
    });
  }
}

function throwIfInvalid(modelName, errors) {
  const paths = Object.keys(errors);
  if (!paths.length) return;
  throw new ValidationError(`${modelName} validation failed: ${paths.map(path => `${path}: ${errors[path]}`).join(', ')}`, errors);
}

function reviveDates(spec, value) {
  if (!Array.isArray(value) || !spec.of) return value;
  const dateFields = [...spec.of.values()].filter(sub => sub.type === 'date');
  if (!dateFields.length) return value;
  for (const item of value) {
    for (const sub of dateFields) {
      if (typeof item?.[sub.name] === 'string') item[sub.name] = new Date(item[sub.name]);
    }
  }
  return value;
}

const snapshotValue = (spec, value) => {
  if (value === undefined) return undefined;
  if (spec.type === 'array' || spec.type === 'json') return JSON.stringify(value);
  if (value instanceof Date) return value.getTime();
  return value;
};

// ---------------------------------------------------------------------------
// SQL helpers
// ---------------------------------------------------------------------------
class Params {
  constructor() { this.values = []; }
  add(value) { this.values.push(value); return `$${this.values.length}`; }
}

function dbValue(spec, value, params) {
  if (value === null || value === undefined) return params.add(null);
  if (spec.type === 'array' || spec.type === 'json') return `${params.add(JSON.stringify(value))}::jsonb`;
  return params.add(value);
}

function mapDbError(error, model) {
  if (error && error.code === '23505') {
    const duplicate = new Error(`E11000 duplicate key error: ${error.detail || error.constraint || ''}`.trim());
    duplicate.name = 'MongoServerError';
    duplicate.code = 11000;
    duplicate.constraint = error.constraint;
    const keyPattern = {};
    const columns = /Key \(([^)]+)\)/.exec(error.detail || '')?.[1]?.split(',').map(part => part.trim().replace(/"/g, '')) || [];
    for (const column of columns) {
      const field = [...model.fields.values()].find(candidate => candidate.column === column);
      if (field) keyPattern[field.name] = 1;
    }
    duplicate.keyPattern = keyPattern;
    return duplicate;
  }
  return error;
}

const runnerFor = session => (session && session.client) || db;

async function run(model, session, text, params) {
  try {
    return await runnerFor(session).query(text, params);
  } catch (error) {
    throw mapDbError(error, model);
  }
}

function resolveField(model, key) {
  if (key === '_id' || key === 'id') return { name: '_id', column: 'id', type: 'uuid' };
  const spec = model.fields.get(key);
  if (!spec) throw new Error(`Unknown field "${key}" for ${model.modelName}`);
  return spec;
}

function castFilterValue(spec, value) {
  if (value === null || value === undefined) return null;
  try {
    return castScalar(spec, value, spec.name);
  } catch (_error) {
    return INVALID;
  }
}

const isOperatorObject = value => value !== null && typeof value === 'object'
  && !Array.isArray(value) && !(value instanceof Date) && !(value instanceof RegExp)
  && Object.keys(value).length > 0 && Object.keys(value).every(key => key.startsWith('$'));

function fieldCondition(model, key, value, params) {
  const spec = resolveField(model, key);
  const column = spec.column;
  if (spec.type === 'array' || spec.type === 'json') {
    throw new Error(`Filtering on embedded field "${key}" is not supported; use $where`);
  }
  const pgType = PG_TYPES[spec.type];
  const equality = operand => {
    if (operand instanceof RegExp) {
      return `${column} ${operand.flags.includes('i') ? '~*' : '~'} ${params.add(operand.source)}`;
    }
    const cast = castFilterValue(spec, operand);
    if (cast === null) return `${column} IS NULL`;
    if (cast === INVALID) return 'FALSE';
    return `${column} = ${params.add(cast)}`;
  };
  if (!isOperatorObject(value)) return equality(value);

  const clauses = [];
  for (const [op, operand] of Object.entries(value)) {
    switch (op) {
      case '$eq': clauses.push(equality(operand)); break;
      case '$ne': {
        const cast = castFilterValue(spec, operand);
        if (cast === INVALID) clauses.push('TRUE');
        else if (cast === null) clauses.push(`${column} IS NOT NULL`);
        else clauses.push(`${column} IS DISTINCT FROM ${params.add(cast)}`);
        break;
      }
      case '$in':
      case '$nin': {
        const list = (Array.isArray(operand) ? operand : [operand]).map(item => castFilterValue(spec, item));
        const hasNull = list.includes(null);
        const values = list.filter(item => item !== null && item !== INVALID);
        const parts = [];
        if (values.length) parts.push(`${column} = ANY(${params.add(values)}::${pgType}[])`);
        if (hasNull) parts.push(`${column} IS NULL`);
        const any = parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
        clauses.push(op === '$in' ? any : `NOT COALESCE(${any}, FALSE)`);
        break;
      }
      case '$gt': case '$gte': case '$lt': case '$lte': {
        const cast = castFilterValue(spec, operand);
        if (cast === INVALID || cast === null) { clauses.push('FALSE'); break; }
        const sqlOp = { $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' }[op];
        clauses.push(`${column} ${sqlOp} ${params.add(cast)}`);
        break;
      }
      case '$exists': clauses.push(`${column} IS ${operand ? 'NOT ' : ''}NULL`); break;
      case '$regex': {
        const insensitive = String(value.$options || '').includes('i') || (operand instanceof RegExp && operand.flags.includes('i'));
        const source = operand instanceof RegExp ? operand.source : String(operand);
        clauses.push(`${column} ${insensitive ? '~*' : '~'} ${params.add(source)}`);
        break;
      }
      case '$options': break;
      default: throw new Error(`Unsupported query operator ${op}`);
    }
  }
  return clauses.join(' AND ');
}

function buildWhere(model, filter, params) {
  const parts = [];
  for (const [key, value] of Object.entries(filter || {})) {
    if (key === '$and' || key === '$or' || key === '$nor') {
      const subs = (value || []).map(sub => `(${buildWhere(model, sub, params)})`);
      if (key === '$and') parts.push(subs.length ? subs.join(' AND ') : 'TRUE');
      else if (key === '$or') parts.push(subs.length ? `(${subs.join(' OR ')})` : 'FALSE');
      else parts.push(subs.length ? `NOT (${subs.join(' OR ')})` : 'TRUE');
    } else if (key === '$where') {
      // Trusted, code-authored SQL fragment with `?` placeholders for values.
      let index = 0;
      const sql = value.sql.replace(/\?/g, () => params.add(value.params[index++]));
      parts.push(`(${sql})`);
    } else {
      parts.push(fieldCondition(model, key, value, params));
    }
  }
  return parts.join(' AND ') || 'TRUE';
}

function tenantCondition(model, options, params) {
  if (!model.tenant || options.skipTenantIsolation === true) return null;
  const context = tenantContext.getStore();
  if (!context?.tenantId) throw new Error('Tenant context is required for this database operation');
  const tenantId = castFilterValue(model.fields.get('tenantId'), context.tenantId);
  if (tenantId === INVALID || tenantId === null) return 'FALSE';
  return `tenant_id = ${params.add(tenantId)}`;
}

function whereClause(model, filter, options, params) {
  const base = buildWhere(model, filter, params);
  const tenant = tenantCondition(model, options, params);
  return tenant ? `(${base}) AND ${tenant}` : base;
}

function parseSelection(model, selection) {
  const include = new Set();
  const exclude = new Set();
  const plus = new Set();
  const addAll = (names) => {
    for (const raw of names) {
      if (!raw) continue;
      if (raw.startsWith('+')) plus.add(raw.slice(1));
      else if (raw.startsWith('-')) exclude.add(raw.slice(1));
      else include.add(raw);
    }
  };
  if (typeof selection === 'string') addAll(selection.split(/\s+/));
  else if (selection && typeof selection === 'object') {
    for (const [name, flag] of Object.entries(selection)) (flag ? include : exclude).add(name);
  }
  include.delete('_id');
  exclude.delete('_id');
  let names;
  if (include.size) names = [...include];
  else names = [...model.fields.values()].filter(f => !f.hidden || plus.has(f.name)).map(f => f.name).filter(name => !exclude.has(name));
  for (const name of plus) if (!names.includes(name)) names.push(name);
  return names.map(name => resolveField(model, name)).filter(spec => spec.name !== '_id');
}

function orderBy(model, sort) {
  if (!sort) return '';
  const entries = typeof sort === 'string'
    ? sort.split(/\s+/).filter(Boolean).map(token => (token.startsWith('-') ? [token.slice(1), -1] : [token.replace(/^\+/, ''), 1]))
    : Object.entries(sort);
  const parts = entries.map(([key, direction]) => {
    const spec = resolveField(model, key);
    const desc = direction === -1 || direction === 'desc' || direction === 'descending';
    // MongoDB orders missing values first when ascending and last when descending.
    return `${spec.column} ${desc ? 'DESC NULLS LAST' : 'ASC NULLS FIRST'}`;
  });
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------
function buildUpdate(model, update, params, { runValidators = false, touch = true } = {}) {
  const operators = Object.keys(update || {}).some(key => key.startsWith('$'));
  const set = operators ? { ...(update.$set || {}) } : { ...update };
  const inc = operators ? { ...(update.$inc || {}) } : {};
  const unset = operators ? { ...(update.$unset || {}) } : {};
  for (const map of [set, inc, unset]) { delete map.tenantId; delete map._id; delete map.id; }

  const assignments = [];
  const errors = {};
  for (const [name, raw] of Object.entries(set)) {
    const spec = model.fields.get(name);
    if (!spec || raw === undefined) continue;
    const value = castField(spec, raw, name);
    if (runValidators) validateValue(spec, value, name, errors);
    assignments.push(`${spec.column} = ${dbValue(spec, value, params)}`);
  }
  for (const [name, amount] of Object.entries(inc)) {
    const spec = model.fields.get(name);
    if (!spec) continue;
    assignments.push(`${spec.column} = COALESCE(${spec.column}, 0) + ${params.add(Number(amount) || 0)}`);
  }
  for (const name of Object.keys(unset)) {
    const spec = model.fields.get(name);
    if (spec) assignments.push(`${spec.column} = NULL`);
  }
  throwIfInvalid(model.modelName, errors);
  if (touch && model.timestamps && !assignments.some(sql => sql.startsWith('updated_at ='))) {
    assignments.push(`updated_at = ${params.add(new Date())}`);
  }
  return { assignments, set };
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------
class Query {
  constructor(model, op, filter = {}, extra = {}) {
    this.model = model;
    this.op = op;
    this.filter = filter || {};
    this.extra = extra;
    this.options = {};
    this._select = extra.projection;
    this._sort = null;
    this._rawSort = null;
    this._limit = 0;
    this._skip = 0;
    this._lean = false;
    this._session = null;
    this._populate = [];
  }
  sort(spec) { this._sort = spec; return this; }
  // Code-authored ORDER BY fragment for embedded JSON values.
  sortRaw(sql) { this._rawSort = sql; return this; }
  limit(count) { this._limit = Number(count) || 0; return this; }
  skip(count) { this._skip = Number(count) || 0; return this; }
  select(spec) { this._select = spec; return this; }
  lean(value = true) { this._lean = value !== false; return this; }
  session(session) { this._session = session || null; return this; }
  setOptions(options) { Object.assign(this.options, options); return this; }
  populate(path, select) { this._populate.push({ path, select }); return this; }
  collation() { return this; } // string comparisons here are done on normalised columns instead
  getQuery() { return this.filter; }
  exec() { return this._execute(); }
  then(resolve, reject) { return this._execute().then(resolve, reject); }
  catch(reject) { return this._execute().catch(reject); }
  finally(handler) { return this._execute().finally(handler); }

  _lockClause() {
    return this._session?.client ? ' FOR UPDATE' : '';
  }

  _result(row, columns) {
    const doc = this.model.hydrate(row, columns);
    return this._lean ? doc.toObject() : doc;
  }

  async _applyPopulate(results) {
    const list = Array.isArray(results) ? results : [results];
    const present = list.filter(Boolean);
    for (const { path, select } of this._populate) {
      const spec = this.model.fields.get(path);
      if (!spec?.ref) continue;
      const Ref = registry.get(spec.ref);
      const ids = [...new Set(present.map(doc => doc[path]).filter(Boolean).map(String))];
      const found = ids.length
        ? await new Query(Ref, 'find', { _id: { $in: ids } }).select(select).lean(this._lean).session(this._session).setOptions(this.options)
        : [];
      const byId = new Map(found.map(doc => [String(doc._id), doc]));
      for (const doc of present) {
        if (doc[path]) doc[path] = byId.get(String(doc[path])) || null;
      }
    }
    return results;
  }

  async _execute() {
    const { model } = this;
    const params = new Params();
    switch (this.op) {
      case 'find':
      case 'findOne': {
        const columns = parseSelection(model, this._select);
        const where = whereClause(model, this.filter, this.options, params);
        const order = this._rawSort || orderBy(model, this._sort);
        const limit = this.op === 'findOne' ? 1 : this._limit;
        const sql = `SELECT id${columns.length ? ', ' : ''}${columns.map(c => c.column).join(', ')} FROM ${model.table} WHERE ${where}`
          + `${order ? ` ORDER BY ${order}` : ''}${limit ? ` LIMIT ${limit}` : ''}${this._skip ? ` OFFSET ${this._skip}` : ''}${this._lockClause()}`;
        const { rows } = await run(model, this._session, sql, params.values);
        const docs = rows.map(row => this._result(row, columns));
        if (this._populate.length) await this._applyPopulate(docs);
        return this.op === 'findOne' ? (docs[0] || null) : docs;
      }
      case 'countDocuments': {
        const where = whereClause(model, this.filter, this.options, params);
        const { rows } = await run(model, this._session, `SELECT count(*)::int AS count FROM ${model.table} WHERE ${where}`, params.values);
        return rows[0].count;
      }
      case 'distinct': {
        const spec = resolveField(model, this.extra.field);
        const where = whereClause(model, this.filter, this.options, params);
        const { rows } = await run(model, this._session, `SELECT DISTINCT ${spec.column} AS value FROM ${model.table} WHERE ${where} AND ${spec.column} IS NOT NULL`, params.values);
        return rows.map(row => row.value);
      }
      case 'deleteOne':
      case 'deleteMany':
      case 'findOneAndDelete': {
        const columns = parseSelection(model, null);
        const single = this.op !== 'deleteMany';
        let where;
        if (single) {
          const inner = whereClause(model, this.filter, this.options, params);
          const outer = whereClause(model, this.filter, this.options, params);
          where = `id = (SELECT id FROM ${model.table} WHERE ${inner} LIMIT 1 FOR UPDATE) AND ${outer}`;
        } else {
          where = whereClause(model, this.filter, this.options, params);
        }
        const returning = this.op === 'findOneAndDelete' ? ` RETURNING id, ${columns.map(c => c.column).join(', ')}` : '';
        const result = await run(model, this._session, `DELETE FROM ${model.table} WHERE ${where}${returning}`, params.values);
        if (this.op === 'findOneAndDelete') return result.rows[0] ? this._result(result.rows[0], columns) : null;
        return { acknowledged: true, deletedCount: result.rowCount };
      }
      case 'updateOne':
      case 'updateMany':
      case 'findOneAndUpdate': {
        return this._executeUpdate(params);
      }
      default:
        throw new Error(`Unsupported query operation ${this.op}`);
    }
  }

  async _executeUpdate(params) {
    const { model } = this;
    const { update = {}, runValidators = false, upsert = false, returnNew = false } = this.extra;
    const { assignments, set } = buildUpdate(model, update, params, { runValidators });
    const single = this.op !== 'updateMany';
    const returning = this.op === 'findOneAndUpdate';
    const columns = parseSelection(model, this._select);

    let previous = null;
    let runnerSession = this._session;
    let ownSession = null;

    try {
      if (returning && !returnNew) {
        // Mongo returns the pre-update document by default; capture it under a row lock.
        if (!runnerSession?.client) {
          ownSession = await db.startSession();
          await ownSession.startTransaction();
          runnerSession = ownSession;
        }
        previous = await new Query(model, 'findOne', this.filter).setOptions(this.options).select(this._select).session(runnerSession);
      }
      let result = { rows: [], rowCount: 0 };
      if (assignments.length) {
        let where;
        if (single) {
          const inner = whereClause(model, this.filter, this.options, params);
          const outer = whereClause(model, this.filter, this.options, params);
          where = `id = (SELECT id FROM ${model.table} WHERE ${inner} LIMIT 1 FOR UPDATE) AND ${outer}`;
        } else {
          where = whereClause(model, this.filter, this.options, params);
        }
        const tail = returning ? ` RETURNING id, ${columns.map(c => c.column).join(', ')}` : '';
        result = await run(model, runnerSession, `UPDATE ${model.table} SET ${assignments.join(', ')} WHERE ${where}${tail}`, params.values);
      } else if (returning) {
        const current = await new Query(model, 'findOne', this.filter).setOptions(this.options).select(this._select).session(runnerSession);
        if (ownSession) await ownSession.commitTransaction();
        return current ? (this._lean ? current.toObject() : current) : null;
      }

      let outcome;
      if (returning) {
        if (result.rows[0]) outcome = returnNew ? this._result(result.rows[0], columns) : (this._lean ? previous?.toObject() : previous);
        else outcome = null;
        if (!outcome && upsert) {
          const equality = {};
          for (const [key, value] of Object.entries(this.filter)) {
            if (!key.startsWith('$') && !isOperatorObject(value)) equality[key] = value;
          }
          const created = await model.create({ ...equality, ...(update.$setOnInsert || {}), ...set }, { session: runnerSession });
          outcome = returnNew ? created : null;
        }
      } else {
        outcome = { acknowledged: true, matchedCount: result.rowCount, modifiedCount: result.rowCount, upsertedCount: 0 };
        if (!result.rowCount && upsert) {
          const equality = {};
          for (const [key, value] of Object.entries(this.filter)) {
            if (!key.startsWith('$') && !isOperatorObject(value)) equality[key] = value;
          }
          await model.create({ ...equality, ...set, ...(update.$setOnInsert || {}) }, { session: runnerSession });
          outcome.upsertedCount = 1;
        }
      }
      if (ownSession) await ownSession.commitTransaction();
      return outcome;
    } catch (error) {
      if (ownSession) await ownSession.abortTransaction().catch(() => {});
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Model definition
// ---------------------------------------------------------------------------
function defineModel(modelName, definition) {
  const { table, tenant = false, timestamps = false, hooks = {}, toJSON: jsonTransform, indexes = [] } = definition;
  const fields = normalizeFields({
    ...(tenant ? { tenantId: { type: 'uuid', required: true } } : {}),
    ...definition.fields,
    ...(timestamps ? { updatedAt: { type: 'date', default: () => new Date() } } : {})
  });

  class Model {
    constructor(data = {}) {
      Object.defineProperty(this, '__isNew', { value: true, writable: true, enumerable: false });
      Object.defineProperty(this, '__snapshot', { value: {}, writable: true, enumerable: false });
      this._id = data._id ? String(data._id) : randomUUID();
      for (const [name, spec] of fields) {
        let value = data[name];
        if (value === undefined) value = defaultFor(spec);
        value = castField(spec, value, name);
        if (value !== undefined) this[name] = value;
      }
    }

    get id() { return this._id; }
    get isNew() { return this.__isNew; }
    markModified() {}

    isModified(name) {
      if (this.__isNew) return this[name] !== undefined;
      const spec = fields.get(name);
      return spec ? snapshotValue(spec, this[name]) !== this.__snapshot[name] : false;
    }

    _takeSnapshot() {
      for (const [name, spec] of fields) this.__snapshot[name] = snapshotValue(spec, this[name]);
      Object.defineProperty(this, '__origin', { value: { _id: this._id, tenantId: this.tenantId }, writable: true, enumerable: false, configurable: true });
    }

    toObject() {
      const out = {};
      for (const key of Object.keys(this)) out[key] = structuredClone(this[key]);
      return out;
    }

    toJSON() {
      const out = this.toObject();
      return jsonTransform ? jsonTransform(out) || out : out;
    }

    // Applies the tenant, casts every field and runs the declared validators.
    async validate() {
      if (hooks.beforeValidate) await hooks.beforeValidate(this);

      if (tenant) {
        const context = tenantContext.getStore();
        if (context?.tenantId) {
          if (this.tenantId && String(this.tenantId).toLowerCase() !== String(context.tenantId).toLowerCase()) {
            throw new Error('Cannot write a record for another tenant');
          }
          this.tenantId = String(context.tenantId).toLowerCase();
        }
        if (!this.tenantId) throw new Error('Tenant ID is required');
      }

      const isNew = this.__isNew;
      // Identity and tenant ownership never change through save().
      if (!isNew) {
        this._id = this.__origin._id;
        if (tenant) this.tenantId = this.__origin.tenantId;
      }

      const errors = {};
      for (const [name, spec] of fields) {
        if (this[name] === undefined && isNew) {
          const fallback = defaultFor(spec);
          if (fallback !== undefined) this[name] = fallback;
        }
        const value = castField(spec, this[name], name);
        if (value !== undefined || this[name] !== undefined) this[name] = value;
        if (isNew || spec.required || this.isModified(name)) validateValue(spec, this[name], name, errors);
      }
      throwIfInvalid(modelName, errors);
      return this;
    }

    async save(options = {}) {
      const session = options.session || null;
      await this.validate();
      const isNew = this.__isNew;
      if (hooks.beforeSave && !options.skipHooks) await hooks.beforeSave(this);

      if (isNew) {
        const params = new Params();
        const names = ['id'];
        const values = [params.add(this._id)];
        for (const [name, spec] of fields) {
          if (this[name] === undefined) continue;
          names.push(spec.column);
          values.push(dbValue(spec, this[name], params));
        }
        await run(Model, session, `INSERT INTO ${table} (${names.join(', ')}) VALUES (${values.join(', ')})`, params.values);
        this.__isNew = false;
      } else {
        const params = new Params();
        const assignments = [];
        for (const [name, spec] of fields) {
          if (name === 'tenantId' || name === 'updatedAt') continue;
          if (snapshotValue(spec, this[name]) === this.__snapshot[name]) continue;
          assignments.push(`${spec.column} = ${dbValue(spec, this[name], params)}`);
        }
        if (assignments.length && timestamps) {
          this.updatedAt = new Date();
          assignments.push(`updated_at = ${params.add(this.updatedAt)}`);
        }
        if (assignments.length) {
          const idParam = params.add(this._id);
          const tenantSql = tenant ? ` AND tenant_id = ${params.add(this.tenantId)}` : '';
          const result = await run(Model, session, `UPDATE ${table} SET ${assignments.join(', ')} WHERE id = ${idParam}${tenantSql}`, params.values);
          if (!result.rowCount) throw new Error(`No ${modelName} document found for id ${this._id}`);
        }
      }
      this._takeSnapshot();
      return this;
    }
  }

  Object.defineProperty(Model, 'name', { value: modelName });
  Object.assign(Model, {
    modelName, table, tenant, timestamps, fields, hooks, indexes,
    definition,
    hydrate(row, columns) {
      const doc = Object.create(Model.prototype);
      Object.defineProperty(doc, '__isNew', { value: false, writable: true, enumerable: false });
      Object.defineProperty(doc, '__snapshot', { value: {}, writable: true, enumerable: false });
      doc._id = row.id;
      for (const spec of columns) {
        let value = row[spec.column];
        if (value === null || value === undefined) {
          value = spec.nullable ? null : defaultFor(spec, { dynamic: false });
          if (value === undefined || value === null) { if (spec.nullable) doc[spec.name] = null; continue; }
        } else if (spec.type === 'array') {
          value = reviveDates(spec, value);
        }
        doc[spec.name] = value;
      }
      doc._takeSnapshot();
      return doc;
    },
    find: (filter, projection) => new Query(Model, 'find', filter, { projection }),
    findOne: (filter, projection) => new Query(Model, 'findOne', filter, { projection }),
    findById: id => new Query(Model, 'findOne', { _id: id }),
    countDocuments: filter => new Query(Model, 'countDocuments', filter),
    distinct: (field, filter) => new Query(Model, 'distinct', filter, { field }),
    exists: async filter => ((await new Query(Model, 'countDocuments', filter)) > 0 ? { _id: true } : null),
    deleteOne: (filter, options = {}) => new Query(Model, 'deleteOne', filter).session(options.session),
    deleteMany: (filter, options = {}) => new Query(Model, 'deleteMany', filter).session(options.session),
    findOneAndDelete: filter => new Query(Model, 'findOneAndDelete', filter),
    findByIdAndDelete: id => new Query(Model, 'findOneAndDelete', { _id: id }),
    updateOne: (filter, update, options = {}) => new Query(Model, 'updateOne', filter, { update, ...options }).session(options.session),
    updateMany: (filter, update, options = {}) => new Query(Model, 'updateMany', filter, { update, ...options }).session(options.session),
    findOneAndUpdate: (filter, update, options = {}) => new Query(Model, 'findOneAndUpdate', filter, {
      update, runValidators: options.runValidators, upsert: options.upsert, returnNew: options.new === true || options.returnDocument === 'after'
    }).session(options.session),
    findByIdAndUpdate: (id, update, options = {}) => Model.findOneAndUpdate({ _id: id }, update, options),
    // Bulk insert for data imports: validates each record, then writes them in
    // multi-row statements. Hooks such as password hashing are skipped, because
    // imported values are already in their stored form.
    async insertMany(items, options = {}) {
      const docs = items.map(item => (item instanceof Model ? item : new Model(item)));
      for (const doc of docs) await doc.validate();
      if (options.dryRun || !docs.length) return docs;
      const columns = [{ name: '_id', column: 'id' }, ...fields.values()];
      const chunkSize = Math.max(1, Math.floor(30000 / columns.length));
      for (let offset = 0; offset < docs.length; offset += chunkSize) {
        const params = new Params();
        const rows = docs.slice(offset, offset + chunkSize).map(doc => {
          const cells = columns.map(spec => {
            if (spec.name === '_id') return params.add(doc._id);
            if (doc[spec.name] === undefined) return 'DEFAULT';
            return dbValue(spec, doc[spec.name], params);
          });
          return `(${cells.join(', ')})`;
        });
        await run(Model, options.session, `INSERT INTO ${table} (${columns.map(spec => spec.column).join(', ')}) VALUES ${rows.join(', ')}`, params.values);
      }
      for (const doc of docs) { doc.__isNew = false; doc._takeSnapshot(); }
      return docs;
    },
    async create(data, options = {}) {
      if (Array.isArray(data)) {
        const created = [];
        for (const item of data) created.push(await Model.create(item, options));
        return created;
      }
      const doc = new Model(data);
      await doc.save(options);
      return doc;
    }
  });

  registry.set(modelName, Model);
  return Model;
}

module.exports = {
  defineModel, Query, ValidationError, CastError, isUuid, UUID_RE, registry,
  // exposed for the SQL generator tests and migration tooling
  internals: { buildWhere, Params, normalizeFields, snake }
};
