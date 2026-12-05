const AuditLog = require('../models/AuditLog');

module.exports = function auditLog(req, res, next) {
  res.on('finish', () => {
    if (!req.user || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
    // Account deletion removes the tenant and its audit rows, so do not recreate a tenant audit entry afterward.
    if (req.method === 'DELETE' && req.originalUrl.split('?')[0] === '/api/business/account') return;
    const resource = req.baseUrl.split('/').filter(Boolean).at(-1) || 'api';
    const entry = new AuditLog({
      actorId: req.user._id,
      tenantId: req.user.tenantId,
      action: `${req.method} ${req.route?.path || req.path}`,
      resource,
      resourceId: req.params.id,
      statusCode: res.statusCode,
      requestId: req.id
    });
    entry.save().catch(error => console.error('Audit log write failed:', error.message));
  });
  next();
};
