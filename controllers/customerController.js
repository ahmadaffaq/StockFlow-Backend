const Customer = require('../models/Customer');
const CustomerPayment = require('../models/CustomerPayment');
const CustomerLedger = require('../models/CustomerLedger');
const Sale = require('../models/Sale');
const AccountingService = require('../services/accountingService');
const db = require('../db/pool');
const { isUuid } = require('../db/orm');

// Helper to update ledger and customer balance
const updateCustomerLedger = async (customerId, amount, type, referenceId, referenceModel, description, session = null) => {
  const customer = await Customer.findById(customerId).session(session);
  if (!customer) throw new Error('Customer not found');

  let debit = 0;
  let credit = 0;

  if (type === 'Sale') {
    debit = amount;
    customer.currentBalance += amount;
    customer.totalPurchases += amount;
  } else if (type === 'Payment') {
    credit = amount;
    customer.currentBalance -= amount;
    customer.totalPaid += amount;
  } else if (type === 'Refund') {
    credit = amount;
    customer.currentBalance -= amount;
    customer.totalPurchases -= amount;
  } else if (type === 'Adjustment') {
    // Logic for manual adjustment
    if (amount > 0) {
        debit = amount;
        customer.currentBalance += amount;
    } else {
        credit = Math.abs(amount);
        customer.currentBalance -= credit;
    }
  }

  const ledgerEntry = new CustomerLedger({
    customerId,
    transactionType: type,
    referenceId,
    referenceModel,
    description,
    debit,
    credit,
    runningBalance: customer.currentBalance
  });

  await ledgerEntry.save({ session });
  await customer.save({ session });
  return ledgerEntry;
};

exports.createCustomer = async (req, res) => {
  try {
    const customer = new Customer(req.body);
    await customer.save();
    res.status(201).json(customer);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.getAllCustomers = async (req, res) => {
  try {
    const customers = await Customer.find().sort({ name: 1 });
    res.json(customers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getCustomerById = async (req, res) => {
  try {
    const customer = await Customer.findById(req.params.id);
    if (!customer) return res.status(404).json({ message: 'Customer not found' });
    res.json(customer);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.addPayment = async (req, res) => {
  const session = await db.startSession();
  await session.startTransaction();
  try {
    const { customerId, amount, paymentMethod, note, referenceId } = req.body;

    const payment = new CustomerPayment({
      customerId,
      amount,
      paymentMethod,
      note,
      referenceId,
      receivedBy: req.user._id
    });

    await payment.save({ session });

    // GENERAL LEDGER INTEGRATION
    await AccountingService.recordCustomerPayment(payment, session);

    await updateCustomerLedger(
      customerId,
      amount,
      'Payment',
      payment._id,
      'CustomerPayment',
      note || `Payment received via ${paymentMethod}`,
      session
    );

    await session.commitTransaction();
    await session.endSession();
    res.status(201).json(payment);
  } catch (error) {
    await session.abortTransaction().catch(() => {});
    await session.endSession();
    res.status(400).json({ message: error.message });
  }
};

exports.writeOffCustomerBadDebt = async (req, res) => {
  const session = await db.startSession();
  try {
    const amount = Math.round((Number(req.body?.amount) + Number.EPSILON) * 100) / 100;
    const reason = String(req.body?.reason || '').trim();
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Enter a valid write-off amount greater than zero' });
    }
    if (!reason) return res.status(400).json({ message: 'A reason is required for the bad-debt write-off' });

    let missingCustomer = false;
    let outstandingTooLow = false;
    let result = null;
    await session.withTransaction(async () => {
      const customer = await Customer.findById(req.params.customerId).session(session);
      if (!customer) {
        missingCustomer = true;
        return;
      }
      const outstanding = Math.max(0, Number(customer.currentBalance) || 0);
      if (amount > outstanding + 0.01) {
        outstandingTooLow = true;
        return;
      }
      customer.currentBalance = Math.max(0, outstanding - amount);
      const ledgerEntry = new CustomerLedger({
        customerId: customer._id,
        transactionType: 'Bad Debt Write-Off',
        referenceId: customer._id,
        referenceModel: 'Customer',
        description: reason,
        debit: 0,
        credit: amount,
        runningBalance: customer.currentBalance,
        createdBy: req.user._id
      });
      await ledgerEntry.save({ session });
      await customer.save({ session });
      await AccountingService.recordBadDebtWriteOff(customer, ledgerEntry, req.user._id, session);
      result = { customer, writeOff: ledgerEntry };
    });
    if (missingCustomer) return res.status(404).json({ message: 'Customer not found' });
    if (outstandingTooLow) return res.status(400).json({ message: 'Write-off amount exceeds the customer’s outstanding balance' });
    return res.json({ message: 'Bad debt written off successfully', ...result });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not write off bad debt' });
  } finally {
    await session.endSession();
  }
};

exports.getCustomerLedger = async (req, res) => {
  try {
    const { customerId } = req.params;
    const { startDate, endDate } = req.query;

    // Handle non-UUID strings (e.g. customers derived from names)
    if (!isUuid(customerId)) {
      return res.json([]); // Return empty ledger for non-registered customers
    }

    let query = { customerId };
    if (startDate || endDate) {
      query.transactionDate = {};
      if (startDate) query.transactionDate.$gte = new Date(startDate);
      if (endDate) query.transactionDate.$lte = new Date(endDate);
    }

    const ledger = await CustomerLedger.find(query).sort({ transactionDate: 1, createdAt: 1 });
    res.json(ledger);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getOutstandingBalances = async (req, res) => {
  try {
    const customers = await Customer.find({ currentBalance: { $gt: 0 } }).sort({ currentBalance: -1 });
    res.json(customers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.deleteCustomerByDetails = async (req, res) => {
  try {
    const { name, contact } = req.query;
    if (!name) {
      return res.status(400).json({ message: 'Customer name is required' });
    }

    // 1. Find Customer document if exists
    let customer = null;
    if (contact) {
      customer = await Customer.findOne({ name, contact });
    } else {
      customer = await Customer.findOne({ name });
    }

    const customerQuery = [];
    if (customer) {
      customerQuery.push({ customerId: customer._id });
    }
    if (name) {
      if (contact) {
        customerQuery.push({ customerName: name, customerContact: contact });
      } else {
        customerQuery.push({ customerName: name });
      }
    }

    // 2. Find all sales (invoices) related to this customer
    const sales = await Sale.find({ $or: customerQuery });
    const saleIds = sales.map(s => s._id);

    // 3. Find all payments related to this customer
    let payments = [];
    if (customer) {
      payments = await CustomerPayment.find({ customerId: customer._id });
    }

    // Keep accounting history and offset each posting before removing its source record.
    for (const sale of sales) await AccountingService.reverseSaleAccounting(sale);
    for (const payment of payments) await AccountingService.reverseCustomerPaymentAccounting(payment);

    // 5. Delete CustomerLedger and CustomerPayment
    if (customer) {
      await CustomerLedger.deleteMany({ customerId: customer._id });
      await CustomerPayment.deleteMany({ customerId: customer._id });
      await Customer.findByIdAndDelete(customer._id);
    }

    // 6. Delete the Sales (Invoices) themselves
    if (saleIds.length > 0) {
      await Sale.deleteMany({ _id: { $in: saleIds } });
    }

    res.json({ message: 'Customer and all related sales, payments, and ledger data deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const recordCustomerRefund = async (customerId, amount, refundMethod, referenceId, description, session = null) => {
  const value = Math.max(0, Number(amount) || 0);
  if (!customerId || !value) return null;
  const customer = await Customer.findById(customerId).session(session);
  if (!customer) throw new Error('Customer not found');

  let debit = 0;
  let credit = 0;
  if (refundMethod === 'Customer Credit') {
    credit = value;
    customer.currentBalance = (Number(customer.currentBalance) || 0) - value;
  } else {
    // Cash/bank is returned to the customer. Net the refund against the
    // original customer payment so the outstanding receivable stays correct.
    debit = value;
    credit = value;
    customer.totalPaid = Math.max(0, (Number(customer.totalPaid) || 0) - value);
  }
  customer.totalPurchases = Math.max(0, (Number(customer.totalPurchases) || 0) - value);

  const entry = new CustomerLedger({
    customerId, transactionType: 'Refund', referenceId, referenceModel: 'Sale',
    description, debit, credit, runningBalance: Number(customer.currentBalance) || 0
  });
  await entry.save({ session });
  await customer.save({ session });
  return entry;
};

const roundMoney = (value) => Math.round(((Number(value) || 0) + Number.EPSILON) * 100) / 100;

// Keeps a registered customer's balance in step with one invoice. The amounts
// already on the customer ledger for this sale are `previousNet` (debited) and
// `previousPaid` (credited); only the difference is posted, so editing an
// invoice or taking a payment against it never double counts. This touches the
// customer sub-ledger only — the general ledger is handled by the sale itself.
const syncCustomerWithSale = async (sale, previousNet, previousPaid, { session = null, createdBy, linking = false } = {}) => {
  if (!sale?.customerId) return [];
  const customer = await Customer.findById(sale.customerId).session(session);
  if (!customer) return [];

  const ref = String(sale.invoiceNumber || String(sale._id).slice(-6).toUpperCase());
  const netDelta = roundMoney((Number(sale.netAmount) || 0) - (Number(previousNet) || 0));
  const paidDelta = roundMoney((Number(sale.paidAmount) || 0) - (Number(previousPaid) || 0));
  const pending = [];

  if (Math.abs(netDelta) >= 0.01) {
    customer.currentBalance = roundMoney((Number(customer.currentBalance) || 0) + netDelta);
    customer.totalPurchases = Math.max(0, roundMoney((Number(customer.totalPurchases) || 0) + netDelta));
    pending.push({
      transactionType: netDelta > 0 ? 'Sale' : 'Adjustment',
      debit: Math.max(0, netDelta),
      credit: Math.max(0, -netDelta),
      description: linking
        ? `Invoice #${ref}`
        : `Invoice #${ref} ${netDelta > 0 ? 'increased' : 'reduced'} after edit`,
      runningBalance: customer.currentBalance
    });
  }
  if (Math.abs(paidDelta) >= 0.01) {
    customer.currentBalance = roundMoney((Number(customer.currentBalance) || 0) - paidDelta);
    customer.totalPaid = Math.max(0, roundMoney((Number(customer.totalPaid) || 0) + paidDelta));
    pending.push({
      transactionType: paidDelta > 0 ? 'Payment' : 'Adjustment',
      debit: Math.max(0, -paidDelta),
      credit: Math.max(0, paidDelta),
      description: paidDelta > 0
        ? `Payment received on invoice #${ref}`
        : `Payment on invoice #${ref} reduced`,
      runningBalance: customer.currentBalance
    });
  }
  if (!pending.length) return [];

  // An older invoice being linked keeps its own date on the ledger, so the
  // customer's statement shows when the sale actually happened.
  const saleDate = linking && sale.createdAt ? new Date(sale.createdAt) : null;
  const entries = [];
  for (const item of pending) {
    const entry = new CustomerLedger({
      customerId: customer._id,
      referenceId: sale._id,
      referenceModel: 'Sale',
      createdBy,
      ...(saleDate && !Number.isNaN(saleDate.getTime()) ? { transactionDate: saleDate } : {}),
      ...item
    });
    await entry.save({ session });
    entries.push(entry);
  }
  await customer.save({ session });
  return entries;
};

// POST /customers/:customerId/link-sales { saleIds: [] }
// Attaches invoices that were recorded without a customer (walk-in name only)
// to a registered customer and posts them to that customer's ledger.
exports.linkSalesToCustomer = async (req, res) => {
  const saleIds = Array.isArray(req.body?.saleIds) ? req.body.saleIds.filter(isUuid) : [];
  if (!isUuid(req.params.customerId)) return res.status(400).json({ message: 'Invalid customer' });
  if (!saleIds.length) return res.status(400).json({ message: 'Choose at least one invoice to link' });

  const session = await db.startSession();
  try {
    let missingCustomer = false;
    let linked = 0;
    await session.withTransaction(async () => {
      const customer = await Customer.findById(req.params.customerId).session(session);
      if (!customer) {
        missingCustomer = true;
        return;
      }
      for (const saleId of saleIds) {
        const sale = await Sale.findById(saleId).session(session);
        // Never move an invoice that already belongs to a customer.
        if (!sale || sale.customerId) continue;
        sale.customerId = customer._id;
        await sale.save({ session });
        await syncCustomerWithSale(sale, 0, 0, { session, createdBy: req.user._id, linking: true });
        linked += 1;
      }
    });
    if (missingCustomer) return res.status(404).json({ message: 'Customer not found' });
    const customer = await Customer.findById(req.params.customerId);
    return res.json({ linked, customer });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not link invoices' });
  } finally {
    await session.endSession();
  }
};

// Brings a registered customer's balance back in line with their invoices.
// For every invoice linked to the customer, what the ledger holds for it
// (debits minus credits) should equal what is still due on it (net - paid).
// A gap means a change to the invoice never reached the ledger (for example an
// invoice payment saved while a later step failed); one entry closes it.
// Invoices with refunds are skipped: refunds post to the ledger in their own way.
const reconcileCustomer = async (customerId, createdBy) => {
  const customer = await Customer.findById(customerId);
  if (!customer) return null;
  const sales = await Sale.find({ customerId: customer._id });
  const fixes = [];
  for (const sale of sales) {
    if ((sale.refunds || []).length) continue;
    const entries = await CustomerLedger.find({ customerId: customer._id, referenceId: sale._id, referenceModel: 'Sale' });
    const recorded = roundMoney(entries.reduce((sum, entry) => sum + (Number(entry.debit) || 0) - (Number(entry.credit) || 0), 0));
    const expected = roundMoney((Number(sale.netAmount) || 0) - (Number(sale.paidAmount) || 0));
    const gap = roundMoney(recorded - expected);
    if (Math.abs(gap) < 0.01) continue;

    const ref = String(sale.invoiceNumber || String(sale._id).slice(-6).toUpperCase());
    customer.currentBalance = roundMoney((Number(customer.currentBalance) || 0) - gap);
    if (gap > 0) customer.totalPaid = roundMoney((Number(customer.totalPaid) || 0) + gap);
    else customer.totalPaid = Math.max(0, roundMoney((Number(customer.totalPaid) || 0) + gap));
    const entry = new CustomerLedger({
      customerId: customer._id,
      transactionType: gap > 0 ? 'Payment' : 'Adjustment',
      referenceId: sale._id,
      referenceModel: 'Sale',
      description: gap > 0
        ? `Payment on invoice #${ref} brought onto the ledger`
        : `Invoice #${ref} balance corrected`,
      debit: Math.max(0, -gap),
      credit: Math.max(0, gap),
      runningBalance: customer.currentBalance,
      createdBy
    });
    await entry.save();
    fixes.push({ saleId: sale._id, invoice: ref, amount: gap });
  }
  if (fixes.length) await customer.save();
  return { customer, fixes };
};

// POST /customers/reconcile            every customer
// POST /customers/:customerId/reconcile one customer
exports.reconcileBalances = async (req, res) => {
  try {
    const ids = req.params.customerId
      ? [req.params.customerId]
      : (await Customer.find({})).map((customer) => customer._id);
    const results = [];
    for (const id of ids) {
      const result = await reconcileCustomer(id, req.user._id);
      if (result?.fixes.length) {
        results.push({
          customerId: result.customer._id,
          name: result.customer.name,
          fixed: roundMoney(result.fixes.reduce((sum, fix) => sum + fix.amount, 0)),
          invoices: result.fixes.map((fix) => fix.invoice),
          balance: result.customer.currentBalance
        });
      }
    }
    return res.json({ checked: ids.length, corrected: results });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not recheck balances' });
  }
};

// Export the helpers for use in Sale Controller
exports.syncCustomerWithSale = syncCustomerWithSale;
exports.updateCustomerLedger = updateCustomerLedger;
exports.recordCustomerRefund = recordCustomerRefund;
