const Account = require('../models/Account');
const JournalEntry = require('../models/JournalEntry');
const GeneralLedger = require('../models/GeneralLedger');

function dateBound(value, endOfDay = false) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error('Invalid startDate or endDate');
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
        if (endOfDay) date.setUTCHours(23, 59, 59, 999);
        else date.setUTCHours(0, 0, 0, 0);
    }
    return date;
}

exports.getTrialBalance = async (req, res) => {
    try {
        const accounts = await Account.find().sort({ code: 1 });
        res.json(accounts);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.getJournal = async (req, res) => {
    try {
        const { limit = 100 } = req.query;
        // Fetch all GeneralLedger entries sorted by date
        const entries = await GeneralLedger.find()
            .populate('accountId', 'name code')
            .populate('journalEntryId', 'referenceType referenceId')
            .sort({ transactionDate: -1, createdAt: -1 })
            .limit(Number(limit));
        
        const referenceLabels = {
            ProductOpeningInventory: 'Opening Stock',
            SaleRevenue: 'Sale Revenue',
            SaleCOGS: 'Sale COGS',
            SaleRefund: 'Refund',
            SaleRefundCOGS: 'Refund COGS',
            PurchaseOrder: 'Purchase Order',
            CustomerPayment: 'Customer Payment',
            SalePayment: 'Sale Payment'
        };
        const mappedEntries = entries.map(e => {
            const journal = e.journalEntryId;
            const referenceType = journal?.referenceType || '';
            const referenceId = journal?.referenceId ? String(journal.referenceId) : '';
            const referenceLabel = referenceLabels[referenceType] || referenceType;
            return {
                _id: e._id,
                date: e.transactionDate,
                reference: referenceId
                    ? `${referenceLabel || 'Reference'} #${referenceId.slice(-6)}`
                    : (referenceLabel || ''),
                referenceType,
                referenceId,
                description: e.description,
                accountName: e.accountId?.name || 'Unknown',
                type: e.debit > 0 ? 'Debit' : 'Credit',
                amount: e.debit > 0 ? e.debit : e.credit
            };
        });

        res.json(mappedEntries);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.getLedgerByAccount = async (req, res) => {
    try {
        const { accountId } = req.params;
        const { startDate, endDate } = req.query;

        let query = { accountId };
        if (startDate || endDate) {
            query.transactionDate = {};
            if (startDate) query.transactionDate.$gte = new Date(startDate);
            if (endDate) query.transactionDate.$lte = new Date(endDate);
        }

        const ledger = await GeneralLedger.find(query).sort({ transactionDate: 1, createdAt: 1 });
        res.json(ledger);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.getProfitAndLoss = async (req, res) => {
    try {
        const { startDate, endDate } = req.query;
        const hasDateRange = Boolean(startDate || endDate);
        const dateQuery = {};
        if (hasDateRange) {
            dateQuery.transactionDate = {};
            if (startDate) dateQuery.transactionDate.$gte = dateBound(startDate);
            if (endDate) dateQuery.transactionDate.$lte = dateBound(endDate, true);
            if (dateQuery.transactionDate.$gte && dateQuery.transactionDate.$lte
                && dateQuery.transactionDate.$gte > dateQuery.transactionDate.$lte) {
                throw new Error('Invalid startDate: startDate must not be after endDate');
            }
        }

        const incomeAccounts = await Account.find({ category: 'Income' });
        const expenseAccounts = await Account.find({ category: 'Expenses' });
        const accounts = [...incomeAccounts, ...expenseAccounts];
        const accountIds = accounts.map(account => account._id);
        const ledgerEntries = accountIds.length
            ? await GeneralLedger.find({ accountId: { $in: accountIds }, ...dateQuery }).select('accountId debit credit').lean()
            : [];

        const activityByAccount = new Map();
        for (const entry of ledgerEntries) {
            const accountId = String(entry.accountId);
            const activity = activityByAccount.get(accountId) || { net: 0, count: 0 };
            activity.net += incomeAccounts.some(account => String(account._id) === accountId)
                ? (Number(entry.credit) || 0) - (Number(entry.debit) || 0)
                : (Number(entry.debit) || 0) - (Number(entry.credit) || 0);
            activity.count += 1;
            activityByAccount.set(accountId, activity);
        }

        const getAccountAmount = (account, category) => {
            const activity = activityByAccount.get(String(account._id));
            // Older business data may have account balances but no historical GL rows.
            // Use that saved balance for an all-time report; filtered reports use only
            // transactions that fall inside the selected date range.
            if (activity?.count) return activity.net;
            return hasDateRange ? 0 : (Number(account.balance) || 0);
        };

        const income = incomeAccounts.map(account => ({
            name: account.name,
            balance: getAccountAmount(account, 'Income')
        }));
        const expenses = expenseAccounts.map(account => ({
            name: account.name,
            balance: getAccountAmount(account, 'Expenses')
        }));
        const totalIncome = income.reduce((sum, account) => sum + account.balance, 0);
        const totalExpenses = expenses.reduce((sum, account) => sum + account.balance, 0);

        res.json({
            income,
            totalIncome,
            expenses,
            totalExpenses,
            netProfit: totalIncome - totalExpenses
        });
    } catch (error) {
        res.status(error.message.startsWith('Invalid startDate') ? 400 : 500).json({ message: error.message });
    }
};

exports.getBalanceSheet = async (req, res) => {
    try {
        // Balance sheet is a snapshot at a point in time (usually 'as of' today)
        const accounts = await Account.find();
        
        const assets = accounts.filter(a => a.category === 'Assets');
        const liabilities = accounts.filter(a => a.category === 'Liabilities');
        const equity = accounts.filter(a => a.category === 'Equity');

        const totalAssets = assets.reduce((sum, a) => sum + a.balance, 0);
        const totalLiabilities = liabilities.reduce((sum, a) => sum + a.balance, 0);
        
        // Simplified Equity: Current Profit + Existing Equity
        // In a real system, we would have a 'Retained Earnings' account
        const pnl = await this.getProfitAndLossInternal();
        const currentProfit = pnl.netProfit;
        const totalEquity = equity.reduce((sum, a) => sum + a.balance, 0) + currentProfit;

        res.json({
            assets,
            totalAssets,
            liabilities,
            totalLiabilities,
            equity: [
                ...equity,
                { name: 'Current Period Profit/Loss', balance: currentProfit }
            ],
            totalEquity,
            isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.getProfitAndLossInternal = async () => {
    const incomeAccounts = await Account.find({ category: 'Income' });
    let totalIncome = 0;
    for (const acc of incomeAccounts) {
        totalIncome += acc.balance;
    }

    const expenseAccounts = await Account.find({ category: 'Expenses' });
    let totalExpenses = 0;
    for (const acc of expenseAccounts) {
        totalExpenses += acc.balance;
    }

    return { netProfit: totalIncome - totalExpenses };
};
