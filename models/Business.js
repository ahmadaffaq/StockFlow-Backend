const mongoose = require('mongoose');

const businessSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  normalizedName: { type: String, select: false },
  email: { type: String, lowercase: true, trim: true },
  phone: { type: String, trim: true },
  address: { type: String, trim: true },
  website: { type: String, trim: true },
  currency: { type: String, default: 'PKR' },
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  status: { type: String, enum: ['active', 'suspended'], default: 'active' },
  createdAt: { type: Date, default: Date.now }
}, { timestamps: true });

businessSchema.index({ normalizedName: 1 }, { unique: true, sparse: true });
businessSchema.pre('validate', function normalizeBusinessName() {
  if (this.name) this.normalizedName = this.name.normalize('NFKC').trim().toLocaleLowerCase('en');
});

module.exports = mongoose.model('Business', businessSchema);
