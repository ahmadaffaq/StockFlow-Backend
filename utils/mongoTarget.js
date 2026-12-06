function describeMongoTarget(uri, databaseOverride, variableName) {
  if (!uri) return { variable: variableName, host: null, database: databaseOverride || null };
  try {
    const parsed = new URL(uri);
    const databaseFromUri = decodeURIComponent(parsed.pathname.replace(/^\//, '').split('/')[0] || '');
    return {
      variable: variableName,
      host: parsed.hostname,
      database: databaseOverride || databaseFromUri || 'driver-default'
    };
  } catch (_error) {
    return { variable: variableName, host: 'unparseable', database: databaseOverride || 'uri-default' };
  }
}

module.exports = describeMongoTarget;
