const { defineModel } = require('../db/orm');

module.exports = defineModel('AuditLog', {
  table: 'audit_logs',
  tenant: true,
  fields: {
    actorId: { type: 'uuid', required: true, ref: 'User' },
    action: { type: 'text', required: true },
    resource: { type: 'text', required: true },
    resourceId: 'text',
    statusCode: { type: 'int', required: true },
    requestId: 'text',
    createdAt: { type: 'date', default: () => new Date() }
  }
});
