function rateLimit({ windowMs = 15 * 60 * 1000, max = 100, key = req => req.ip } = {}) {
  const windows = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const id = key(req);
    let bucket = windows.get(id);
    if (!bucket || bucket.expiresAt <= now) {
      if (windows.size >= 10000) windows.delete(windows.keys().next().value);
      bucket = { count: 0, expiresAt: now + windowMs };
      windows.set(id, bucket);
    }
    bucket.count += 1;
    res.setHeader('RateLimit-Limit', max);
    res.setHeader('RateLimit-Remaining', Math.max(0, max - bucket.count));
    if (bucket.count > max) return res.status(429).json({ message: 'Too many requests. Try again later.' });
    next();
  };
}

module.exports = rateLimit;
