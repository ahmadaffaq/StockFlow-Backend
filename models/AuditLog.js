const mongoose = require('mongoose');
const tenantIsolation = require('../utils/tenantIsolation');

const auditLogSchema = new mongoose.Schema({
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  action: { type: String, required: true, immutable: true },
  resource: { type: String, required: true, immutable: true },
  resourceId: { type: String, immutable: true },
  statusCode: { type: Number, required: true, immutable: true },
  requestId: { type: String, immutable: true },
  createdAt: { type: Date, default: Date.now, immutable: true }
}, { versionKey: false });

auditLogSchema.index({ tenantId: 1, createdAt: -1 });
auditLogSchema.plugin(tenantIsolation);
module.exports = mongoose.model('AuditLog', auditLogSchema);
