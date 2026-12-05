if (process.env.NODE_ENV !== 'production') require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const Sale = require('../models/Sale');
const Product = require('../models/Product');
const Account = require('../models/Account');
const JournalEntry = require('../models/JournalEntry');
const AccountingService = require('../services/accountingService');
const tenantContext = require('../utils/tenantContext');

const apply = process.argv.includes('--apply');

async function resolveProduct(item) {
  let product = null;
  if (item.productId) {
    try { product = await Product.findById(item.productId); } catch (_error) { /* try SKU below */ }
  }
  if (!product && item.SKU) product = await Product.findOne({ SKU: item.SKU });
  return product;
}

async function processTenant(tenantId, totals) {
  return tenantContext.run({ tenantId }, async () => {
    const [sales, salesAccount, cogsAccount, inventoryAccount] = await Promise.all([
      Sale.find().sort({ createdAt: 1 }),
      Account.findOne({ type: 'Sales' }),
      Account.findOne({ type: 'COGS' }),
      Account.findOne({ type: 'Inventory' })
    ]);
    if (!salesAccount || !cogsAccount || !inventoryAccount) {
      totals.configurationMissing += sales.length;
      console.log(`Tenant ${tenantId}: accounting accounts missing; skipped ${sales.length} sales`);
      return;
    }

    for (const sale of sales) {
      totals.salesScanned += 1;
      const journalEntries = await JournalEntry.find({ referenceId: sale._id });
      const reversedIds = new Set(journalEntries
        .filter(journal => ['SaleAccountingReversal', 'CustomerPaymentReversal'].includes(journal.referenceType))
        .map(journal => String(journal.reversalOf)));
      const activeEntries = journalEntries.filter(journal =>
        !['SaleAccountingReversal', 'CustomerPaymentReversal'].includes(journal.referenceType)
        && !reversedIds.has(String(journal._id)));
      const hasRevenue = activeEntries.some(journal => (journal.entries || []).some(entry =>
        String(entry.accountId) === String(salesAccount._id) && Number(entry.credit) > 0));
      const hasCogs = activeEntries.some(journal => (journal.entries || []).some(entry =>
        String(entry.accountId) === String(cogsAccount._id) && Number(entry.debit) > 0));

      let unresolvedSaleCost = false;
      let estimatedSaleCost = false;
      for (const item of sale.items || []) {
        if (item.unitCost !== undefined && item.unitCost !== null) continue;
        const product = await resolveProduct(item);
        if (!product || !Number.isFinite(Number(product.costPerPiece))) {
          unresolvedSaleCost = true;
          continue;
        }
        item.unitCost = Number(product.costPerPiece);
        item.costBasis = 'backfill-current-cost';
        estimatedSaleCost = true;
      }
      if (estimatedSaleCost) totals.salesUsingCurrentCost += 1;

      const refunds = sale.refunds || [];
      let unresolvedRefundCost = false;
      let estimatedRefundCost = false;
      for (const refund of refunds) {
        if (!refund.settlementMethod) refund.settlementMethod = 'Customer Credit';
        for (const item of refund.items || []) {
          if (item.unitCost !== undefined && item.unitCost !== null) continue;
          const original = (sale.items || []).find(saleItem =>
            (item.productId && String(item.productId) === String(saleItem.productId))
            || (item.SKU && item.SKU === saleItem.SKU));
          if (original?.unitCost !== undefined && original?.unitCost !== null) {
            item.unitCost = Number(original.unitCost) || 0;
            if (original.costBasis === 'backfill-current-cost') estimatedRefundCost = true;
          } else {
            unresolvedRefundCost = true;
          }
        }
      }
      if (estimatedRefundCost) totals.refundsUsingCurrentCost += 1;
      if (sale.accountingBaseAmount === undefined || sale.accountingBaseAmount === null) {
        sale.accountingBaseAmount = (Number(sale.netAmount) || 0)
          + refunds.reduce((sum, refund) => sum + (Number(refund.totalRefundAmount) || 0), 0);
      }

      const needsRevenue = !hasRevenue;
      const costAmount = (sale.items || []).reduce((sum, item) =>
        sum + (Number(item.unitCost) || 0) * (Number(item.quantity) || 0), 0);
      const needsCogs = !hasCogs && !unresolvedSaleCost && costAmount > 0;
      if (needsRevenue || needsCogs) totals.salesNeedingPosting += 1;
      if (unresolvedSaleCost) totals.salesMissingCost += 1;
      const refundsNeedingPosting = refunds.filter(refund => {
        const refundKey = `sale:${sale._id}:refund:${refund._id}`;
        return !activeEntries.some(journal => journal.idempotencyKey?.startsWith(refundKey));
      });
      const missingRefundCosts = new Map(refundsNeedingPosting.map(refund => [String(refund._id),
        (refund.items || []).some(item => item.unitCost === undefined || item.unitCost === null)]));
      totals.refundsToPost += refundsNeedingPosting.length;
      totals.refundsMissingCost += [...missingRefundCosts.values()].filter(Boolean).length;

      if (apply) {
        await sale.save();
        if (needsRevenue || needsCogs) {
          await AccountingService.recordSale(sale, null, {
            postRevenue: needsRevenue,
            postCogs: needsCogs,
            revenueKey: `sale:${sale._id}:revenue:backfill`,
            cogsKey: `sale:${sale._id}:cogs:backfill`
          });
        }
        for (const refund of refundsNeedingPosting) {
          const refundKey = `sale:${sale._id}:refund:${refund._id}`;
          const missingCosts = missingRefundCosts.get(String(refund._id));
          await AccountingService.recordSaleRefund(sale, refund, null, {
            postCogs: !missingCosts,
            refundKey: `${refundKey}:backfill`,
            cogsRefundKey: `${refundKey}:cogs:backfill`
          });
          totals.refundsPosted += 1;
          if (missingCosts) totals.refundsMissingCostApplied += 1;
        }
      }
    }
  });
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  try {
    const tenants = await Sale.collection.distinct('tenantId');
    const totals = {
      salesScanned: 0, salesNeedingPosting: 0, salesMissingCost: 0,
      salesUsingCurrentCost: 0, refundsToPost: 0, refundsPosted: 0, refundsMissingCost: 0,
      refundsUsingCurrentCost: 0,
      refundsMissingCostApplied: 0, configurationMissing: 0
    };
    for (const tenantId of tenants) await processTenant(tenantId, totals);
    console.log(JSON.stringify({ mode: apply ? 'APPLY' : 'DRY RUN', ...totals }, null, 2));
    if (!apply) console.log('No data was changed. Review the counts, back up the database, then rerun with --apply.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(error => { console.error('Sale accounting backfill failed:', error.message); process.exitCode = 1; });
