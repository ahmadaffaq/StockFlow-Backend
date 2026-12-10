const test = require('node:test');
const assert = require('node:assert/strict');
const Account = require('../models/Account');
const JournalEntry = require('../models/JournalEntry');
const AccountingService = require('../services/accountingService');

test('journal idempotency index is unique within each tenant', () => {
  const sql = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'supabase', 'migrations', '20260101000000_init_schema.sql'), 'utf8');
  assert.match(sql, /create unique index if not exists journal_entries_idempotency_key\s+on journal_entries \(tenant_id, idempotency_key\) where idempotency_key is not null/i);
  assert.ok(JournalEntry.fields.has('idempotencyKey') && JournalEntry.tenant);
});
test('sale and refund postings use COGS, inventory, revenue, and settlement accounts', async () => {
  const originalFindOne = Account.findOne;
  const originalCreate = AccountingService.createJournalEntry;
  const accounts = {
    'Accounts Receivable': 'ar', Sales: 'sales', Inventory: 'inventory', COGS: 'cogs',
    Bank: 'bank', Cash: 'cash'
  };
  const posted = [];
  Account.findOne = filter => {
    const account = { _id: accounts[filter.type] };
    account.session = async () => account;
    return account;
  };
  AccountingService.createJournalEntry = async data => { posted.push(data); };
  try {
    const sale = { _id: 'sale-1', sellerId: 'seller-1', accountingBaseAmount: 40, items: [{ quantity: 2, unitCost: 5 }] };
    await AccountingService.recordSale(sale);
    const cogs = posted.find(entry => entry.referenceType === 'SaleCOGS');
    assert.equal(cogs.idempotencyKey, 'sale:sale-1:cogs');
    assert.deepEqual(cogs.entries, [{ accountId: 'cogs', debit: 10 }, { accountId: 'inventory', credit: 10 }]);
    const revenue = posted.find(entry => entry.referenceType === 'SaleRevenue');
    assert.deepEqual(revenue.entries, [{ accountId: 'ar', debit: 40 }, { accountId: 'sales', credit: 40 }]);

    posted.length = 0;
    await AccountingService.recordSaleRefund(sale, {
      _id: 'refund-1', totalRefundAmount: 10, settlementMethod: 'Bank',
      items: [{ quantity: 1, unitCost: 5 }]
    });
    const refundRevenue = posted.find(entry => entry.referenceType === 'SaleRefund');
    assert.deepEqual(refundRevenue.entries, [{ accountId: 'sales', debit: 10 }, { accountId: 'bank', credit: 10 }]);
    const refundCogs = posted.find(entry => entry.referenceType === 'SaleRefundCOGS');
    assert.deepEqual(refundCogs.entries, [{ accountId: 'inventory', debit: 5 }, { accountId: 'cogs', credit: 5 }]);
  } finally {
    Account.findOne = originalFindOne;
    AccountingService.createJournalEntry = originalCreate;
  }
});

test('journal-entry idempotency skips a previously posted tenant key', async () => {
  const originalFindOne = JournalEntry.findOne;
  const existing = { _id: 'existing-entry' };
  let query = null;
  JournalEntry.findOne = value => {
    query = value;
    return { session: async () => existing };
  };
  try {
    const result = await AccountingService.createJournalEntry({ idempotencyKey: 'tenant-sale-key', entries: [] });
    assert.deepEqual(query, { idempotencyKey: 'tenant-sale-key' });
    assert.equal(result, existing);
  } finally {
    JournalEntry.findOne = originalFindOne;
  }
});
