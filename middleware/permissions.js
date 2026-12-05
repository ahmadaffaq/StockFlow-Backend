const legacyDefaults = {
  sales: { read: true, create: true, update: true, delete: false },
  customers: { read: true, create: true, update: true, delete: false },
  customerLedger: { read: true, create: true, update: false, delete: false },
  products: { read: true, create: false, update: false, delete: false },
  refunds: { read: false, create: false, update: false, delete: false },
  warrantyClaims: { read: false, create: false, update: false, delete: false },
};

module.exports = (module, action, anyOf = []) => function permissionCheck(req, res, next) {
  if (req.user?.role === 'admin') return next();
  const configured = req.user?.permissions;
  const checks = [[module, action], ...anyOf];
  const allowed = configured
    ? checks.some(([name, right]) => configured?.[name]?.[right] === true)
    : checks.some(([name, right]) => legacyDefaults[name]?.[right] === true);
  if (!allowed) return res.status(403).json({ message: `Permission denied: ${module}.${action}` });
  next();
};
