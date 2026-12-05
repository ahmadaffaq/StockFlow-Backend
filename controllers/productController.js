// Stub for product analytics
exports.getProductAnalytics = async (req, res) => {
  // Replace with real analytics logic as needed
  res.json({
    sales: 0,
    growth: 0,
    views: 0,
    productId: req.params.id
  });
};
const Product = require('../models/Product');
const Sale = require('../models/Sale');
const mongoose = require('mongoose');
const AccountingService = require('../services/accountingService');


exports.getAll = async (req, res) => {
  try {
    const requestedStatus = String(req.query.status || 'active');
    if (!['active', 'draft', 'trashed', 'all'].includes(requestedStatus)) {
      return res.status(400).json({ message: 'Invalid product status filter' });
    }
    if (requestedStatus !== 'active' && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin access required to view drafts and trash' });
    }
    const statusFilter = requestedStatus === 'all'
      ? {}
      : requestedStatus === 'active'
        ? { $or: [{ status: 'active' }, { status: { $exists: false } }] }
        : { status: requestedStatus };
    const products = await Product.find(statusFilter);
    
    if (!products || products.length === 0) {
      return res.status(200).json({ 
        message: 'No products found', 
        products: [] 
      });
    }
    
    res.status(200).json(products);
  } catch (error) {
    console.error('Error in getAll products:', error);
    
    if (error.name === 'MongoError' || error.name === 'MongooseError') {
      return res.status(503).json({ 
        message: 'Database connection error', 
        error: process.env.NODE_ENV === 'development' ? error.message : 'Service unavailable' 
      });
    }
    
    res.status(500).json({ 
      message: 'Failed to retrieve products', 
      error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error' 
    });
  }
};

exports.getProductById = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ message: 'Product not found' });
    }
    res.json(product);
  } catch (error) {
    res.status(500).json({ message: 'Server error', error });
  }
};

exports.create = async (req, res) => {
  try {
    const body = { ...req.body };
    const cartonQuantity = Number(body.cartonQuantity) || 0;
    const piecesPerCarton = Number(body.piecesPerCarton) || 0;
    const losePieces = Number(body.losePieces) || 0;
    const costPerPiece = Number(body.costPerPiece) || 0;
    const sellingPerPiece = Number(body.sellingPerPiece) || 0;

    const totalPieces = cartonQuantity * piecesPerCarton + losePieces;
    const warrantyClaimedPieces = Number(body.warrantyClaimedPieces) || 0;
    const availableTotalPieces = totalPieces - warrantyClaimedPieces;
    const stockQuantity = Math.floor(availableTotalPieces / piecesPerCarton) + (availableTotalPieces % piecesPerCarton > 0 ? 1 : 0);
    const perPieceProfit = sellingPerPiece - costPerPiece;
    const totalUnitProfit = perPieceProfit * availableTotalPieces;
    const totalUnitCost = costPerPiece * availableTotalPieces;
    const costPerCarton = cartonQuantity * piecesPerCarton * costPerPiece;

    Object.assign(body, {
      totalPieces: availableTotalPieces,
      stockQuantity,
      perPieceProfit,
      totalUnitProfit,
      totalUnitCost,
      costPerCarton
    });

    const product = new Product(body);
    const openingStockValue = (Number(product.totalPieces) || 0) * (Number(product.costPerPiece) || 0);
    if (openingStockValue > 0) {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          await product.save({ session });
          await AccountingService.recordOpeningInventory(product, req.user._id, session);
        });
      } finally {
        await session.endSession();
      }
    } else {
      await product.save();
    }
    res.status(201).json(product);
  } catch (e) {
    res.status(400).json({ message: 'Failed to create product', error: e.message });
  }
};

exports.update = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    let updatedProduct = null;
    let notFound = false;
    let invalidWarrantyQuantity = false;

    await session.withTransaction(async () => {
      const body = { ...req.body };
      delete body.status;
      delete body.trashedAt;
      const cartonQuantity = Math.max(0, Number(body.cartonQuantity) || 0);
      const piecesPerCarton = Math.max(0, Number(body.piecesPerCarton) || 0);
      const losePieces = Math.max(0, Number(body.losePieces) || 0);
      const costPerPiece = Math.max(0, Number(body.costPerPiece) || 0);
      const sellingPerPiece = Number(body.sellingPerPiece) || 0;
      const newWarrantyClaimedPieces = Math.max(0, Number(body.warrantyClaimedPieces) || 0);

      const existingProduct = await Product.findById(req.params.id).session(session);
      if (!existingProduct) {
        notFound = true;
        return;
      }
      if (existingProduct.status === 'trashed') {
        throw new Error('Restore this product before editing its stock or details');
      }

      // The form contains currently available stock. Apply only the change in
      // outstanding warranty pieces so returned/replaced units go back into stock.
      const enteredAvailablePieces = cartonQuantity * piecesPerCarton + losePieces;
      const oldWarrantyClaimedPieces = Math.max(0, Number(existingProduct.warrantyClaimedPieces) || 0);
      const availableTotalPieces = enteredAvailablePieces + oldWarrantyClaimedPieces - newWarrantyClaimedPieces;
      if (availableTotalPieces < 0) {
        invalidWarrantyQuantity = true;
        return;
      }

      const oldInventoryValue = (Number(existingProduct.totalPieces) || 0) * (Number(existingProduct.costPerPiece) || 0);
      const updatedCartons = piecesPerCarton > 0 ? Math.floor(availableTotalPieces / piecesPerCarton) : 0;
      const updatedLosePieces = piecesPerCarton > 0 ? availableTotalPieces % piecesPerCarton : availableTotalPieces;
      const stockQuantity = piecesPerCarton > 0
        ? updatedCartons + (updatedLosePieces > 0 ? 1 : 0)
        : (availableTotalPieces > 0 ? 1 : 0);
      const perPieceProfit = sellingPerPiece - costPerPiece;

      Object.assign(existingProduct, body, {
        cartonQuantity: updatedCartons,
        losePieces: updatedLosePieces,
        totalPieces: availableTotalPieces,
        costPerPiece,
        warrantyClaimedPieces: newWarrantyClaimedPieces,
        stockQuantity,
        perPieceProfit,
        totalUnitProfit: perPieceProfit * availableTotalPieces,
        totalUnitCost: costPerPiece * availableTotalPieces,
        costPerCarton: updatedCartons * piecesPerCarton * costPerPiece
      });

      await existingProduct.save({ session });
      const newInventoryValue = (Number(existingProduct.totalPieces) || 0) * (Number(existingProduct.costPerPiece) || 0);
      const releasedWarrantyPieces = Math.max(0, oldWarrantyClaimedPieces - newWarrantyClaimedPieces);
      let warrantyRecoveryAmount = 0;

      if (releasedWarrantyPieces > 0) {
        const claimSales = await Sale.find({ 'warrantyClaims.items.productId': existingProduct._id }).session(session);
        const pendingClaimItems = [];
        for (const claimSale of claimSales) {
          for (const claim of claimSale.warrantyClaims || []) {
            // A company replacement adds stock only when a replacement was
            // actually issued from our inventory or sourced externally.
            // A wait-for-company claim is handed directly to the customer.
            if (claim.fulfillmentMethod === 'wait-company') continue;
            for (const claimItem of claim.items || []) {
              if (String(claimItem.productId || '') === String(existingProduct._id)) {
                pendingClaimItems.push({ claimSale, claim, claimItem });
              }
            }
          }
        }
        pendingClaimItems.sort((a, b) => new Date(a.claim.createdAt || 0) - new Date(b.claim.createdAt || 0));

        let remainingToResolve = releasedWarrantyPieces;
        const changedSales = new Set();
        for (const entry of pendingClaimItems) {
          if (remainingToResolve <= 0) break;
          const alreadyResolved = Math.max(0, Number(entry.claimItem.resolvedQuantity) || 0);
          const outstanding = Math.max(0, (Number(entry.claimItem.quantity) || 0) - alreadyResolved);
          const resolvedNow = Math.min(outstanding, remainingToResolve);
          if (!resolvedNow) continue;
          entry.claimItem.resolvedQuantity = alreadyResolved + resolvedNow;
          warrantyRecoveryAmount += resolvedNow * Math.max(0, Number(entry.claimItem.unitCost) || 0);
          remainingToResolve -= resolvedNow;
          const allItemsResolved = (entry.claim.items || []).every(item =>
            (Number(item.resolvedQuantity) || 0) >= (Number(item.quantity) || 0));
          if (allItemsResolved) entry.claim.status = 'resolved';
          changedSales.add(entry.claimSale);
        }
        for (const claimSale of changedSales) await claimSale.save({ session });
      }

      if (warrantyRecoveryAmount > 0) {
        await AccountingService.recordWarrantyReplacementReceived(
          existingProduct,
          warrantyRecoveryAmount,
          req.user._id,
          `product:${existingProduct._id}:warranty-receipt:${new mongoose.Types.ObjectId()}`,
          session
        );
      }

      const remainingAdjustment = (newInventoryValue - oldInventoryValue) - warrantyRecoveryAmount;
      if (Math.abs(remainingAdjustment) >= 0.01) {
        await AccountingService.recordProductInventoryAdjustment(
          existingProduct, 0, remainingAdjustment, req.user._id, session
        );
      }
      updatedProduct = existingProduct;
    });

    if (notFound) return res.status(404).json({ message: 'Product not found' });
    if (invalidWarrantyQuantity) {
      return res.status(400).json({ message: 'Warranty claimed quantity cannot exceed available stock plus existing claims' });
    }
    return res.json(updatedProduct);
  } catch (e) {
    return res.status(400).json({ message: 'Failed to update product', error: e.message });
  } finally {
    await session.endSession();
  }
};

exports.setStatus = async (req, res) => {
  const allowedStatuses = ['active', 'draft', 'trashed'];
  const nextStatus = String(req.body?.status || '');
  if (!allowedStatuses.includes(nextStatus)) {
    return res.status(400).json({ message: 'Status must be active, draft, or trashed' });
  }

  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });
    if (product.status === 'trashed' && nextStatus !== 'active') {
      return res.status(409).json({ message: 'Restore the product before changing its status' });
    }
    product.status = nextStatus;
    product.trashedAt = nextStatus === 'trashed' ? new Date() : null;
    await product.save();
    return res.json(product);
  } catch (error) {
    return res.status(400).json({ message: 'Could not update product status', error: error.message });
  }
};

// DELETE moves an item to Trash; the accounting balance remains untouched.
exports.delete = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });
    product.status = 'trashed';
    product.trashedAt = new Date();
    await product.save();
    return res.json({ message: 'Product moved to Trash. Inventory accounting was not changed.' });
  } catch (error) {
    return res.status(400).json({ message: 'Failed to move product to Trash', error: error.message });
  }
};

exports.permanentDelete = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: 'Product not found' });
    if (product.status !== 'trashed') {
      return res.status(409).json({ message: 'Move the product to Trash before permanently deleting it' });
    }

    const derivedQuantity = (Number(product.cartonQuantity) || 0) * (Number(product.piecesPerCarton) || 0)
      + (Number(product.losePieces) || 0);
    const availableQuantity = Math.max(0, Number(product.totalPieces) || derivedQuantity);
    const warrantyQuantity = Math.max(0, Number(product.warrantyClaimedPieces) || 0);
    if (availableQuantity > 0 || warrantyQuantity > 0) {
      return res.status(409).json({
        message: `Permanent deletion is blocked. Clear available stock (${availableQuantity}) and warranty-claimed quantity (${warrantyQuantity}) first.`
      });
    }

    await Product.deleteOne({ _id: product._id });
    return res.json({ message: 'Product permanently deleted. No inventory accounting adjustment was needed because its quantities were zero.' });
  } catch (error) {
    return res.status(400).json({ message: 'Failed to permanently delete product', error: error.message });
  }
};
