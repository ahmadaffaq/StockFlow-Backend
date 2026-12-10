const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { randomUUID } = require('node:crypto');
const cookieParser = require('cookie-parser');
const rateLimit = require('./middleware/rateLimit');
const auditLog = require('./middleware/auditLog');
const db = require('./db/pool');
if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
// Supabase Postgres connection string (the transaction-pooler string on serverless hosts).
const databaseUrl = db.getDatabaseUrl();


const path = require('path');
const app = express();
app.use((req, res, next) => {
  req.id = randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
});

// Trust proxy for Railway
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 1));
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  throw new Error('JWT_SECRET must be set to a random value of at least 32 characters in production');
}
if (process.env.NODE_ENV === 'production' && !databaseUrl) {
  throw new Error('DATABASE_URL must be configured in production');
}

// Body parsing middleware with error handling
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(cookieParser());

const allowedOrigins = [
  ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:3000', 'http://localhost:5173']),
  'https://stockflow-sand.vercel.app',
  'https://stock-flow-frontend-tau.vercel.app',
  ...(process.env.CLIENT_URL || '').split(',').map(origin => origin.trim())
].filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error(`Origin not allowed by CORS: ${origin}`));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  credentials: true,
  optionsSuccessStatus: 200
};
app.use(cors(corsOptions));
// express-cors middleware already handles preflight; explicit app.options('*')
// registration triggers a path-to-regexp error with '*' so we omit it.

app.use(helmet({
  contentSecurityPolicy: false, // Disable CSP for API
  crossOriginEmbedderPolicy: false
}));

const uploadsPath = process.env.UPLOADS_PATH || 'uploads';
if (process.env.SERVE_LOCAL_UPLOADS === 'true') {
  app.use('/uploads', express.static(path.join(__dirname, uploadsPath)));
}

const databaseTarget = db.describeTarget(databaseUrl);
let databaseReady = null;
let databaseChecked = false;

// Verify the database is reachable. A failed attempt is not cached, so a later
// serverless invocation can retry after configuration or network fixes.
function connectToDatabase() {
  if (!databaseUrl) return Promise.reject(new Error('Missing required environment variable: DATABASE_URL'));
  if (databaseReady) return databaseReady;
  if (!databaseChecked) console.log('Attempting to connect to Postgres:', databaseTarget);
  databaseReady = db.ping()
    .then(() => {
      if (!databaseChecked) console.log('Postgres connected successfully:', databaseTarget);
      databaseChecked = true;
      return true;
    })
    .catch(err => {
      databaseReady = null;
      console.error('Postgres connection error:', err.message);
      throw err;
    });
  return databaseReady;
}

if (!databaseUrl) {
  console.error('Missing required environment variable: DATABASE_URL');
} else {
  connectToDatabase().catch(() => {});
}

// basic root endpoint for health-checks / info
app.get('/', (req, res) => {
  res.json({
    status: 'running',
    message: 'StockFlow API is running',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development'
  });
});

// Health check endpoint for Railway
app.get('/health', async (req, res) => {
  let ready = false;
  let failure = null;
  try {
    ready = await db.ping();
  } catch (error) {
    // Keep health response free of connection-string details; the sanitized
    // host/database target and the actual Postgres error are in function logs.
    failure = error;
  }
  const body = {
    status: ready ? 'healthy' : 'unhealthy',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    database: ready ? 'connected' : 'disconnected'
  };
  // Temporary diagnostics: set HEALTH_DEBUG=true to see why the database is
  // unreachable. Remove the variable once fixed.
  if (failure && process.env.HEALTH_DEBUG === 'true') {
    body.debug = { code: failure.code, message: failure.message, target: databaseTarget };
  }
  res.status(ready ? 200 : 503).json(body);
});

// Vercel invokes the exported app per request. Wait for the shared connection
// attempt rather than terminating the serverless runtime when the database is not
// configured or cannot be reached.
app.use('/api', async (req, res, next) => {
  try {
    await connectToDatabase();
    next();
  } catch (error) {
    res.status(503).json({
      message: 'Database connection is unavailable',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
});

app.use('/api', rateLimit({ windowMs: 60 * 1000, max: 300 }));
app.use('/api', auditLog);
app.use('/api', (req, res, next) => {
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  const origin = req.get('Origin');
  // Cookie sessions (business or platform) must come from an allowed origin.
  const cookieAuth = Boolean(req.cookies?.stockflow_token || req.cookies?.stockflow_platform_token) && !req.header('Authorization');
  if (mutating && origin && !allowedOrigins.includes(origin)) {
    return res.status(403).json({ message: 'Request origin is not allowed' });
  }
  if (mutating && cookieAuth && !origin) {
    return res.status(403).json({ message: 'Request origin is not allowed' });
  }
  next();
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/business', require('./routes/business'));
app.use('/api/products', require('./routes/products'));
app.use('/api/upload', require('./routes/upload'));
app.use('/api/users', require('./routes/users'));
app.use('/api/purchase-orders', require('./routes/purchaseOrders'));
app.use('/api/vendors', require('./routes/vendors'));
app.use('/api/sales', require('./routes/sales'));
app.use('/api/customers', require('./routes/customerRoutes'));
app.use('/api/accounting', require('./routes/glRoutes'));
// Platform (SaaS owner) dashboard: every business, plans, modules and limits.
app.use('/api/platform', require('./routes/platform'));

// 404 handler - must be after all other routes
app.use((req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  // The data layer reports Postgres unique violations (23505) as code 11000.
  if (err.code === 11000) {
    console.error('Duplicate key error:', {
      keyPattern: err.keyPattern,
      constraint: err.constraint,
      requestId: req.id
    });
    return res.status(409).json({
      message: 'A record with a unique value already exists',
      requestId: req.id
    });
  }
  console.error('Request failed:', process.env.NODE_ENV === 'development' ? err : { name: err.name, code: err.code, requestId: req.id });
  res.status(500).json({
    message: 'Internal server error',
    error: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

const PORT = process.env.PORT || 5000;

// Start a listener whenever this file is executed directly (local development
// and Railway). Vercel imports the Express app as a serverless handler, so it
// must not create its own listener there.
if (require.main === module) {
  console.log(`Starting server on port ${PORT}...`);
  // Express 5 passes a startup error (e.g. port in use) to this callback.
  app.listen(PORT, (error) => {
    if (error) {
      console.error(error.code === 'EADDRINUSE'
        ? `Port ${PORT} is already in use by another program. Stop the other server (or set PORT) and start again.`
        : `Server could not start: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Server running on port ${PORT}`);
    console.log(`Health check: http://localhost:${PORT}/health`);
  });
}

module.exports = app;

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  // Don't exit the process in production, just log the error
  if (process.env.NODE_ENV === 'development') {
    process.exit(1);
  }
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  // Don't exit the process in production, just log the error
  if (process.env.NODE_ENV === 'development') {
    process.exit(1);
  }
});
