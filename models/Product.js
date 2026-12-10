const { defineModel } = require('../db/orm');

module.exports = defineModel('Product', {
  table: 'products',
  tenant: true,
  fields: {
    name: { type: 'text', required: true },
    category: { type: 'text', required: true },
    subCategory: 'text',
    brand: 'text',
    vendor: 'text',
    costPerPiece: { type: 'number', default: 0 },
    sellingPerPiece: { type: 'number', default: 0 },
    costPerCarton: { type: 'number', default: 0 },
    sellingPerCarton: { type: 'number', default: 0 },
    cartonQuantity: { type: 'number', default: 0 },
    piecesPerCarton: { type: 'number', default: 0 },
    losePieces: { type: 'number', default: 0 },
    color: 'text',
    stockQuantity: { type: 'number', default: 0 },
    totalPieces: { type: 'number', default: 0 },
    perPieceProfit: { type: 'number', default: 0 },
    totalUnitProfit: { type: 'number', default: 0 },
    totalUnitCost: { type: 'number', default: 0 },
    SKU: { type: 'text', required: true },
    dateAdded: { type: 'date', default: () => new Date() },
    image: 'text',
    warrantyMonths: { type: 'number', default: 12 },
    warrantyClaimedPieces: { type: 'number', default: 0 },
    warehouseAddress: 'text',
    status: { type: 'text', enum: ['active', 'draft', 'trashed'], default: 'active' },
    trashedAt: { type: 'date', default: null, nullable: true }
  }
});
