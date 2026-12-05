module.exports = function getMongoUri(env = process.env) {
  return env.MONGO_URI || env.MONGODB_URI;
};
