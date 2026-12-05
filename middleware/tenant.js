const tenantContext = require('../utils/tenantContext');

function tenantScope(req, res, next) {
  if (!req.user?.tenantId) return res.status(403).json({ message: 'Business membership required' });
  tenantContext.run({ tenantId: req.user.tenantId }, next);
}

module.exports = tenantScope;
