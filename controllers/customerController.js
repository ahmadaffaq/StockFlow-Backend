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

// Export the helpers for use in Sale Controller
exports.updateCustomerLedger = updateCustomerLedger;
exports.recordCustomerRefund = recordCustomerRefund;
