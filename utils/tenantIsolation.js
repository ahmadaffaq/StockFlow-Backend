const tenantContext = require('./tenantContext');

const QUERY_METHODS = [
  'countDocuments', 'deleteMany', 'deleteOne', 'distinct', 'find', 'findOne',
  'findOneAndDelete', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne',
  'updateMany', 'updateOne'
];

function addTenantScope(query) {
  if (query.getOptions().skipTenantIsolation === true) return;
  const context = tenantContext.getStore();
  if (!context?.tenantId) throw new Error('Tenant context is required for this database operation');
  const filter = query.getQuery();
  query.setQuery({ $and: [filter, { tenantId: context.tenantId }] });
  const update = query.getUpdate();
  if (update) {
    if (Array.isArray(update)) {
      for (const stage of update) {
        if (stage.$set) delete stage.$set.tenantId;
        if (stage.$unset) delete stage.$unset.tenantId;
      }
    } else {
      const updateIsOperator = Object.keys(update).some(key => key.startsWith('$'));
      if (updateIsOperator) {
        delete update.tenantId;
        if (update.$unset) delete update.$unset.tenantId;
        if (update.$setOnInsert) delete update.$setOnInsert.tenantId;
        update.$set = { ...(update.$set || {}), tenantId: context.tenantId };
      } else {
        query.setUpdate({ $set: { ...update, tenantId: context.tenantId } });
        return;
      }
      query.setUpdate(update);
    }
  }
}

module.exports = function tenantIsolation(schema) {
  schema.add({ tenantId: { type: require('mongoose').Schema.Types.ObjectId, required: true, index: true } });
  for (const method of QUERY_METHODS) schema.pre(method, function enforceTenant() { addTenantScope(this); });
  schema.pre('aggregate', function enforceAggregateTenant() {
    const context = tenantContext.getStore();
    if (!context?.tenantId) throw new Error('Tenant context is required for this database operation');
    this.pipeline().unshift({ $match: { tenantId: context.tenantId } });
  });
  const assignTenant = function assignTenant() {
    const context = tenantContext.getStore();
    if (context?.tenantId) {
      if (this.tenantId && String(this.tenantId) !== String(context.tenantId)) {
        throw new Error('Cannot write a record for another tenant');
      }
      this.tenantId = context.tenantId;
    }
    if (!this.tenantId) throw new Error('Tenant ID is required');
  };
  schema.pre('validate', assignTenant);
  schema.pre('save', assignTenant);
};
