const test = require('node:test');
const assert = require('node:assert/strict');
const Account = require('../models/Account');
const GeneralLedger = require('../models/GeneralLedger');
const glController = require('../controllers/glController');

const incomeAccount = { _id: 'income-1', name: 'Sales Revenue', category: 'Income', balance: 80 };
const expenseAccount = { _id: 'expense-1', name: 'Cost of Goods Sold', category: 'Expenses', balance: 35 };

function resObject() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

function installReportMocks(entries) {
  const originals = { accountFind: Account.find, ledgerFind: GeneralLedger.find };
  Account.find = async filter => filter?.category === 'Income' ? [incomeAccount] : [expenseAccount];
  let capturedQuery;
  GeneralLedger.find = query => {
    capturedQuery = query;
    return {
      select() { return this; },
      lean: async () => entries.filter(entry => {
        const ids = query.accountId.$in.map(String);
        if (!ids.includes(String(entry.accountId))) return false;
        const range = query.transactionDate;
        if (!range) return true;
        const date = new Date(entry.transactionDate);
        if (range.$gte && date < range.$gte) return false;
        if (range.$lte && date > range.$lte) return false;
        return true;
      })
    };
  };
  return { restore() { Account.find = originals.accountFind; GeneralLedger.find = originals.ledgerFind; }, getQuery: () => capturedQuery };
}

test('P&L totals match the account balances represented by all-time ledger activity', async () => {
  const mocks = installReportMocks([
    { accountId: 'income-1', credit: 100, debit: 20 },
    { accountId: 'expense-1', debit: 40, credit: 5 }
  ]);
  try {
    const res = resObject();
    await glController.getProfitAndLoss({ query: {} }, res);
    assert.equal(res.body.totalIncome, incomeAccount.balance);
    assert.equal(res.body.totalExpenses, expenseAccount.balance);
    assert.equal(res.body.netProfit, incomeAccount.balance - expenseAccount.balance);
  } finally { mocks.restore(); }
});

test('P&L date filters include the full end date and total only matching journal activity', async () => {
  const mocks = installReportMocks([
    { accountId: 'income-1', credit: 60, debit: 0, transactionDate: '2025-01-31T23:59:59.999Z' },
    { accountId: 'income-1', credit: 900, debit: 0, transactionDate: '2025-02-01T00:00:00.000Z' },
    { accountId: 'expense-1', credit: 0, debit: 25, transactionDate: '2025-01-15T10:00:00.000Z' },
    { accountId: 'expense-1', credit: 0, debit: 700, transactionDate: '2024-12-31T23:59:59.999Z' }
  ]);
  try {
    const res = resObject();
    await glController.getProfitAndLoss({ query: { startDate: '2025-01-01', endDate: '2025-01-31' } }, res);
    assert.equal(mocks.getQuery().transactionDate.$lte.toISOString(), '2025-01-31T23:59:59.999Z');
    assert.equal(res.body.totalIncome, 60);
    assert.equal(res.body.totalExpenses, 25);
    assert.equal(res.body.netProfit, 35);
  } finally { mocks.restore(); }
});

test('P&L rejects invalid dates', async () => {
  const res = resObject();
  await glController.getProfitAndLoss({ query: { startDate: 'not-a-date' } }, res);
  assert.equal(res.statusCode, 400);
});
