const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const { randomUUID } = require('node:crypto');
const cookieParser = require('cookie-parser');
const rateLimit = require('./middleware/rateLimit');
const auditLog = require('./middleware/auditLog');
const getMongoUri = require('./utils/mongoUri');
const describeMongoTarget = require('./utils/mongoTarget');
if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
// MongoDB Atlas' Vercel integration provisions MONGODB_URI; keep MONGO_URI
// supported for existing deployments and local environment files.
const mongoUri = getMongoUri();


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
if (process.env.NODE_ENV === 'production' && !mongoUri) {
  throw new Error('MONGO_URI or MONGODB_URI must be configured in production');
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

let databaseReady;
mongoose.set('autoIndex', process.env.NODE_ENV !== 'production');

const mongoVariableName = process.env.MONGO_URI ? 'MONGO_URI' : process.env.MONGODB_URI ? 'MONGODB_URI' : null;
const mongoTarget = describeMongoTarget(mongoUri, process.env.MONGO_DB_NAME, mongoVariableName);

async function connectToMongo() {
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (databaseReady) return databaseReady;
  if (!mongoUri) throw new Error('Missing required environment variable: MONGO_URI or MONGODB_URI');

  console.log('Attempting to connect to MongoDB:', mongoTarget);
  const options = {
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
  };
  if (process.env.MONGO_DB_NAME) options.dbName = process.env.MONGO_DB_NAME;

  databaseReady = mongoose.connect(mongoUri, options)
    .then(() => {
      console.log('MongoDB connected successfully:', mongoTarget);
      return mongoose.connection;
    })
    .catch(err => {
      // A failed initial connection is not retried by Mongoose. Clear the cached
      // promise so a later Vercel invocation can retry after configuration/network fixes.
      databaseReady = null;
      console.error('MongoDB connection error:', err.message);
      throw err;
    });
  return databaseReady;
}

mongoose.connection.on('disconnected', () => {
  databaseReady = null;
  console.warn('MongoDB disconnected; the next API request will retry the connection');
});

if (!mongoUri) {
  console.error('Missing required environment variable: MONGO_URI or MONGODB_URI');
} else {
  databaseReady = connectToMongo();
  databaseReady.catch(() => {});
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
  try {
    await connectToMongo();
  } catch (_error) {
    // Keep health response free of connection-string details; the sanitized
    // host/database target and the actual Mongo error are in function logs.
  }
  const ready = mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'healthy' : 'unhealthy',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    mongodb: ready ? 'connected' : 'disconnected'
  });
});

// Vercel invokes the exported app per request. Wait for the shared connection
// attempt rather than terminating the serverless runtime when MongoDB is not
// configured or cannot be reached.
app.use('/api', async (req, res, next) => {
  try {
    await connectToMongo();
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
  const cookieAuth = Boolean(req.cookies?.stockflow_token) && !req.header('Authorization');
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

// 404 handler - must be after all other routes
app.use((req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  if (err.code === 11000) {
    console.error('Duplicate key error:', {
      keyPattern: err.keyPattern,
      index: err.message.match(/index: ([^ ]+)/)?.[1],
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
  app.listen(PORT, () => {
    console.log(`✅ Server running successfully on port ${PORT}`);
    console.log(`📡 Health check available at: http://localhost:${PORT}/health`);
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
