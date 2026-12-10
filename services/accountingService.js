const Account = require('../models/Account');
const JournalEntry = require('../models/JournalEntry');
const GeneralLedger = require('../models/GeneralLedger');
const { randomUUID } = require('node:crypto');
const tenantContext = require('../utils/tenantContext');

class AccountingService {
    static async seedDefaultAccounts() {
        const defaultAccounts = [
            { name: 'Cash', code: '1001', category: 'Assets', type: 'Cash', isSystemAccount: true },
            { name: 'Bank', code: '1002', category: 'Assets', type: 'Bank', isSystemAccount: true },
            { name: 'Accounts Receivable', code: '1003', category: 'Assets', type: 'Accounts Receivable', isSystemAccount: true },
            { name: 'Inventory', code: '1004', category: 'Assets', type: 'Inventory', isSystemAccount: true },
            { name: 'Accounts Payable', code: '2001', category: 'Liabilities', type: 'Accounts Payable', isSystemAccount: true },
            { name: 'Customer Credit', code: '2002', category: 'Liabilities', type: 'Customer Credit', isSystemAccount: true },
            { name: 'Owner Reimbursement Payable', code: '2003', category: 'Liabilities', type: 'Owner Reimbursement Payable', isSystemAccount: true },
            { name: 'Sales Revenue', code: '4001', category: 'Income', type: 'Sales', isSystemAccount: true },
            { name: 'Cost of Goods Sold', code: '5001', category: 'Expenses', type: 'COGS', isSystemAccount: true },
            { name: 'Operating Expenses', code: '5002', category: 'Expenses', type: 'Expense', isSystemAccount: true }
        ];

        for (const acc of defaultAccounts) {
            const tenantId = tenantContext.getStore()?.tenantId;
            if (!tenantId) throw new Error('Tenant context is required to seed accounting accounts');
            await Account.findOneAndUpdate({ code: acc.code }, { ...acc, tenantId }, { upsert: true, new: true, setDefaultsOnInsert: true });
        }
    }

    static async getAccountByCode(code) {
        return await Account.findOne({ code });
    }

    static async getOrCreateSystemAccount({ name, type, category, startingCode, description }, session = null) {
        let account = await Account.findOne({ type }).session(session);
        if (account) return account;

        const existingCodes = new Set((await Account.find({}, 'code').session(session).lean())
            .map(entry => String(entry.code)));
        let codeNumber = Number(startingCode);
        while (existingCodes.has(String(codeNumber))) codeNumber += 1;
        account = new Account({
            name, type, category, code: String(codeNumber),
            description, isSystemAccount: true
        });
        await account.save({ session });
        return account;
    }

    static async createJournalEntry(data, session = null) {
        const { date, description, referenceType, referenceId, entries, userId, idempotencyKey, reversalOf } = data;

        if (idempotencyKey) {
            const existing = await JournalEntry.findOne({ idempotencyKey }).session(session);
            if (existing) return existing;
        }

        // 1. Validate balanced entry
        const totalDebit = entries.reduce((sum, e) => sum + (e.debit || 0), 0);
        const totalCredit = entries.reduce((sum, e) => sum + (e.credit || 0), 0);

        if (Math.abs(totalDebit - totalCredit) > 0.01) {
            throw new Error(`Unbalanced Journal Entry: Debit (${totalDebit}) != Credit (${totalCredit})`);
        }

        // 2. Create Journal Entry
        const journalEntry = new JournalEntry({
            date: date || new Date(),
            description,
            referenceType,
            referenceId,
            idempotencyKey,
            reversalOf,
            entries,
            createdBy: userId
        });
        await journalEntry.save({ session });

        // 3. Post to General Ledger and update Account balances
        for (const entry of entries) {
            const account = await Account.findById(entry.accountId).session(session);
            if (!account) throw new Error(`Account not found: ${entry.accountId}`);

            // Update running balance based on category
            // Assets & Expenses: Increase on Debit, Decrease on Credit
            // Liabilities, Equity, Income: Increase on Credit, Decrease on Debit
            const increaseOnDebit = ['Assets', 'Expenses'].includes(account.category);
            const delta = increaseOnDebit
                ? (entry.debit || 0) - (entry.credit || 0)
                : (entry.credit || 0) - (entry.debit || 0);

            // Apply the change inside the database so concurrent postings to the
            // same account (for example a sale and its payment) cannot overwrite
            // each other's balance.
            const updated = await Account.findByIdAndUpdate(account._id, { $inc: { balance: delta } }, { new: true, session });
            if (!updated) throw new Error(`Account not found: ${entry.accountId}`);

            const glEntry = new GeneralLedger({
                accountId: account._id,
                journalEntryId: journalEntry._id,
                transactionDate: journalEntry.date,
                description: journalEntry.description,
                debit: entry.debit || 0,
                credit: entry.credit || 0,
                runningBalance: updated.balance
            });

            await glEntry.save({ session });
        }

        return journalEntry;
    }

    // High-level integration methods
    static async recordSale(sale, session = null, options = {}) {
        if (options.postRevenue !== false) {
            const arAcc = await Account.findOne({ type: 'Accounts Receivable' }).session(session);
            const salesAcc = await Account.findOne({ type: 'Sales' }).session(session);
            const revenueAmount = Number(options.revenueAmount ?? sale.accountingBaseAmount ?? sale.netAmount) || 0;
            if (!arAcc || !salesAcc) throw new Error('Accounting configuration missing (AR or Sales account)');
            await this.createJournalEntry({
                description: `Sale Invoice #${String(sale._id).slice(-6)}`,
                referenceType: 'SaleRevenue', referenceId: sale._id, userId: sale.sellerId,
                idempotencyKey: options.revenueKey || `sale:${sale._id}:revenue`,
                entries: [
                    { accountId: arAcc._id, debit: revenueAmount },
                    { accountId: salesAcc._id, credit: revenueAmount }
                ]
            }, session);
        }

        const cogsAmount = (sale.items || []).reduce((sum, item) =>
            sum + (Number(item.unitCost) || 0) * (Number(item.quantity) || 0), 0);
        if (options.postCogs !== false && cogsAmount > 0) {
            const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
            const cogsAcc = await Account.findOne({ type: 'COGS' }).session(session);
            if (!inventoryAcc || !cogsAcc) throw new Error('Accounting configuration missing (Inventory or COGS account)');
            await this.createJournalEntry({
                description: `Cost of goods sold - Invoice #${String(sale._id).slice(-6)}`,
                referenceType: 'SaleCOGS',
                referenceId: sale._id,
                userId: sale.sellerId,
                idempotencyKey: options.cogsKey || `sale:${sale._id}:cogs`,
                entries: [
                    { accountId: cogsAcc._id, debit: cogsAmount },
                    { accountId: inventoryAcc._id, credit: cogsAmount }
                ]
            }, session);
        }
    }

    static async recordSaleRefund(sale, refund, session = null, options = {}) {
        const salesAcc = await Account.findOne({ type: 'Sales' }).session(session);
        const refundAmount = Number(refund.totalRefundAmount) || 0;
        if (!salesAcc) throw new Error('Accounting configuration missing (Sales account)');

        const refundEntries = [{ accountId: salesAcc._id, debit: refundAmount }];
        if (refund.settlementMethod === 'Cash' || refund.settlementMethod === 'Bank') {
            const settlementAcc = await Account.findOne({ type: refund.settlementMethod }).session(session);
            if (!settlementAcc) throw new Error(`Accounting configuration missing (${refund.settlementMethod} account)`);
            refundEntries.push({ accountId: settlementAcc._id, credit: refundAmount });
        } else {
            const arCredit = Math.min(refundAmount, Math.max(0, Number(refund.creditAppliedToReceivable) || 0));
            const issuedCredit = Math.max(0, refundAmount - arCredit);
            if (arCredit > 0) {
                const arAcc = await Account.findOne({ type: 'Accounts Receivable' }).session(session);
                if (!arAcc) throw new Error('Accounting configuration missing (Accounts Receivable account)');
                refundEntries.push({ accountId: arAcc._id, credit: arCredit });
            }
            if (issuedCredit > 0) {
                const creditAcc = await this.getOrCreateSystemAccount({
                    name: 'Customer Credit', type: 'Customer Credit', category: 'Liabilities',
                    startingCode: 2002, description: 'Refunds retained by customers as credit for future purchases'
                }, session);
                refundEntries.push({ accountId: creditAcc._id, credit: issuedCredit });
            }
            // Legacy refund records did not store the receivable/credit split.
            if (!refund.creditAppliedToReceivable && !refund.creditIssued && refundEntries.length === 1) {
                const arAcc = await Account.findOne({ type: 'Accounts Receivable' }).session(session);
                if (!arAcc) throw new Error('Accounting configuration missing (Accounts Receivable account)');
                refundEntries.push({ accountId: arAcc._id, credit: refundAmount });
            }
        }

        await this.createJournalEntry({
            description: `Refund for Invoice #${String(sale._id).slice(-6)}`,
            referenceType: 'SaleRefund', referenceId: sale._id,
            userId: refund.refundedBy,
            idempotencyKey: options.refundKey || `sale:${sale._id}:refund:${refund._id}`,
            date: refund.createdAt,
            entries: refundEntries
        }, session);

        const cogsReversal = (refund.items || []).reduce((sum, item) =>
            sum + (Number(item.unitCost) || 0) * (Number(item.quantity) || 0), 0);
        if (options.postCogs !== false && cogsReversal > 0) {
            const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
            const cogsAcc = await Account.findOne({ type: 'COGS' }).session(session);
            if (!inventoryAcc || !cogsAcc) throw new Error('Accounting configuration missing (Inventory or COGS account)');
            await this.createJournalEntry({
                description: `Returned goods - Invoice #${String(sale._id).slice(-6)}`,
                referenceType: 'SaleRefundCOGS',
                referenceId: sale._id,
                userId: refund.refundedBy,
                idempotencyKey: options.cogsRefundKey || `sale:${sale._id}:refund:${refund._id}:cogs`,
                date: refund.createdAt,
                entries: [
                    { accountId: inventoryAcc._id, debit: cogsReversal },
                    { accountId: cogsAcc._id, credit: cogsReversal }
                ]
            }, session);
        }
    }

    static async recordWarrantyClaim(sale, claim, userId, session = null) {
        const amount = (claim.items || []).reduce((sum, item) =>
            sum + (Number(item.unitCost) || 0) * (Number(item.quantity) || 0), 0);
        if (amount <= 0) return null;
        const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
        if (!inventoryAcc) throw new Error('Accounting configuration missing (Inventory account)');
        const warrantyExpense = await this.getOrCreateSystemAccount({
            name: 'Warranty Expense', type: 'Warranty Expense', category: 'Expenses',
            startingCode: 5003, description: 'Cost of replacement goods issued for warranty claims'
        }, session);
        return this.createJournalEntry({
            date: claim.createdAt || new Date(),
            description: `Warranty replacement issued - Invoice #${String(sale._id).slice(-6)}`,
            referenceType: 'WarrantyClaim', referenceId: sale._id, userId,
            idempotencyKey: `sale:${sale._id}:warranty:${claim._id}`,
            entries: [
                { accountId: warrantyExpense._id, debit: amount },
                { accountId: inventoryAcc._id, credit: amount }
            ]
        }, session);
    }

    static async recordOutsourcedWarrantyClaim(sale, claim, userId, session = null) {
        const amount = Math.round((Math.max(0, Number(claim.externalCost) || 0) + Number.EPSILON) * 100) / 100;
        if (!amount) return null;
        const warrantyExpense = await this.getOrCreateSystemAccount({
            name: 'Warranty Expense', type: 'Warranty Expense', category: 'Expenses',
            startingCode: 5003, description: 'Costs of customer warranty replacements'
        }, session);
        const ownerPayable = await this.getOrCreateSystemAccount({
            name: 'Owner Reimbursement Payable', type: 'Owner Reimbursement Payable', category: 'Liabilities',
            startingCode: 2003, description: 'Amounts the business owes the owner for personally funded purchases'
        }, session);
        return this.createJournalEntry({
            date: claim.createdAt || new Date(),
            description: `Outsourced warranty replacement - Invoice #${String(sale._id).slice(-6)}`,
            referenceType: 'WarrantyClaim', referenceId: sale._id, userId,
            idempotencyKey: `sale:${sale._id}:warranty:${claim._id}:outsourced`,
            entries: [
                { accountId: warrantyExpense._id, debit: amount },
                { accountId: ownerPayable._id, credit: amount }
            ]
        }, session);
    }

    static async recordBadDebtWriteOff(customer, ledgerEntry, userId, session = null) {
        const amount = Math.round((Math.max(0, Number(ledgerEntry.credit) || 0) + Number.EPSILON) * 100) / 100;
        if (!amount) return null;
        const arAccount = await Account.findOne({ type: 'Accounts Receivable' }).session(session);
        if (!arAccount) throw new Error('Accounting configuration missing (Accounts Receivable account)');
        const badDebtExpense = await this.getOrCreateSystemAccount({
            name: 'Bad Debt Expense', type: 'Bad Debt Expense', category: 'Expenses',
            startingCode: 5004, description: 'Customer receivables confirmed uncollectible'
        }, session);
        return this.createJournalEntry({
            date: ledgerEntry.transactionDate || new Date(),
            description: `Bad debt write-off - ${customer.name}: ${ledgerEntry.description || ''}`.trim(),
            referenceType: 'BadDebtWriteOff', referenceId: ledgerEntry._id, userId,
            idempotencyKey: `customer:${customer._id}:bad-debt:${ledgerEntry._id}`,
            entries: [
                { accountId: badDebtExpense._id, debit: amount },
                { accountId: arAccount._id, credit: amount }
            ]
        }, session);
    }

    static async recordWarrantyReplacementReceived(product, amount, userId, idempotencyKey, session = null) {
        const value = Math.round((Math.max(0, Number(amount) || 0) + Number.EPSILON) * 100) / 100;
        if (!value) return null;
        const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
        if (!inventoryAcc) throw new Error('Accounting configuration missing (Inventory account)');
        const warrantyExpense = await Account.findOne({ type: 'Warranty Expense' }).session(session);
        if (!warrantyExpense) throw new Error('Accounting configuration missing (Warranty Expense account)');
        return this.createJournalEntry({
            date: new Date(),
            description: `Warranty replacement received - ${product.name}`,
            referenceType: 'WarrantyReplacementReceived', referenceId: product._id, userId,
            idempotencyKey,
            entries: [
                { accountId: inventoryAcc._id, debit: value },
                { accountId: warrantyExpense._id, credit: value }
            ]
        }, session);
    }

    static async reverseSaleAccounting(sale, session = null) {
        return this.reverseAccountingReference(
            sale._id,
            ['Sale', 'SaleRevenue', 'SaleCOGS', 'SaleRefund', 'SaleRefundCOGS', 'CustomerPayment', 'SalePayment'],
            'SaleAccountingReversal', sale.sellerId, session
        );
    }

    static async reverseCustomerPaymentAccounting(payment, session = null) {
        return this.reverseAccountingReference(
            payment._id, ['CustomerPayment'], 'CustomerPaymentReversal', payment.receivedBy, session
        );
    }

    static async reverseAccountingReference(referenceId, referenceTypes, reversalType, userId, session = null) {
        const originals = await JournalEntry.find({
            referenceId,
            referenceType: { $in: referenceTypes }
        }).session(session);
        const reversals = await JournalEntry.find({ referenceId, referenceType: reversalType })
            .select('reversalOf').session(session);
        const reversedIds = new Set(reversals.map(entry => String(entry.reversalOf)));

        for (const original of originals) {
            if (reversedIds.has(String(original._id))) continue;
            await this.createJournalEntry({
                date: new Date(),
                description: `Reversal: ${original.description}`,
                referenceType: reversalType,
                referenceId,
                reversalOf: original._id,
                userId,
                idempotencyKey: `${reversalType}:${referenceId}:${original._id}`,
                entries: original.entries.map(entry => ({
                    accountId: entry.accountId,
                    debit: Number(entry.credit) || 0,
                    credit: Number(entry.debit) || 0
                }))
            }, session);
        }
    }

    static async recordCustomerPayment(payment, session = null, options = {}) {
        const cashBankAcc = await Account.findOne({ type: payment.paymentMethod === 'Cash' ? 'Cash' : 'Bank' }).session(session);
        const arAcc = await Account.findOne({ type: 'Accounts Receivable' }).session(session);

        if (!cashBankAcc || !arAcc) throw new Error('Accounting configuration missing (Cash/Bank or AR account)');

        await this.createJournalEntry({
            description: `Payment received - ${payment.note || 'No note'}`,
            referenceType: options.referenceType || 'CustomerPayment',
            referenceId: payment._id,
            userId: payment.receivedBy,
            idempotencyKey: options.idempotencyKey,
            entries: [
                { accountId: cashBankAcc._id, debit: payment.amount },
                { accountId: arAcc._id, credit: payment.amount }
            ]
        }, session);
    }

    static async recordPurchase(purchase, userId, session = null) {
        const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
        const apAcc = await Account.findOne({ type: 'Accounts Payable' }).session(session);

        if (!inventoryAcc || !apAcc) throw new Error('Accounting configuration missing (Inventory or AP account)');

        await this.createJournalEntry({
            description: `Purchase Order #${purchase.poNumber}`,
            referenceType: 'PurchaseOrder',
            referenceId: purchase._id,
            userId: userId,
            entries: [
                { accountId: inventoryAcc._id, debit: purchase.grandTotal },
                { accountId: apAcc._id, credit: purchase.grandTotal }
            ]
        }, session);
    }

    static async recordOpeningInventory(product, userId, session = null) {
        const quantity = Math.max(0, Number(product.totalPieces) || 0);
        const unitCost = Math.max(0, Number(product.costPerPiece) || 0);
        const amount = Math.round((quantity * unitCost + Number.EPSILON) * 100) / 100;
        if (!amount) return null;

        const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
        if (!inventoryAcc) throw new Error('Accounting configuration missing (Inventory account)');

        let openingEquityAcc = await Account.findOne({ type: 'Opening Balance Equity' }).session(session);
        if (!openingEquityAcc) {
            const existingCodes = new Set((await Account.find({}, 'code').session(session).lean()).map(account => String(account.code)));
            let codeNumber = 3001;
            while (existingCodes.has(String(codeNumber))) codeNumber += 1;
            openingEquityAcc = new Account({
                name: 'Opening Balance Equity',
                code: String(codeNumber),
                category: 'Equity',
                type: 'Opening Balance Equity',
                isSystemAccount: true,
                description: 'Counter-account for initial inventory balances'
            });
            await openingEquityAcc.save({ session });
        }

        return this.createJournalEntry({
            date: product.dateAdded || new Date(),
            description: `Opening stock - ${product.name}`,
            referenceType: 'ProductOpeningInventory',
            referenceId: product._id,
            userId,
            idempotencyKey: `product:${product._id}:opening-inventory`,
            entries: [
                { accountId: inventoryAcc._id, debit: amount },
                { accountId: openingEquityAcc._id, credit: amount }
            ]
        }, session);
    }

    static async recordProductDeletionWriteOff(product, amount, userId, session = null) {
        const value = Math.round((Math.max(0, Number(amount) || 0) + Number.EPSILON) * 100) / 100;
        if (!value) return null;

        const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
        if (!inventoryAcc) throw new Error('Accounting configuration missing (Inventory account)');

        let writeOffAcc = await Account.findOne({ type: 'Inventory Write-Off' }).session(session);
        if (!writeOffAcc) {
            const existingCodes = new Set((await Account.find({}, 'code').session(session).lean())
                .map(account => String(account.code)));
            let codeNumber = 5003;
            while (existingCodes.has(String(codeNumber))) codeNumber += 1;
            writeOffAcc = new Account({
                name: 'Inventory Write-Off',
                code: String(codeNumber),
                category: 'Expenses',
                type: 'Inventory Write-Off',
                isSystemAccount: true,
                description: 'Cost of inventory written off when a product with stock is deleted'
            });
            await writeOffAcc.save({ session });
        }

        return this.createJournalEntry({
            date: new Date(),
            description: `Inventory write-off - deleted product ${product.name}`,
            referenceType: 'ProductDeletionWriteOff',
            referenceId: product._id,
            userId,
            idempotencyKey: `product:${product._id}:deletion-write-off:${randomUUID()}`,
            entries: [
                { accountId: writeOffAcc._id, debit: value },
                { accountId: inventoryAcc._id, credit: value }
            ]
        }, session);
    }

    static async recordProductInventoryAdjustment(product, oldValue, newValue, userId, session = null) {
        const roundMoney = value => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
        const delta = roundMoney(newValue - oldValue);
        if (Math.abs(delta) < 0.01) return null;

        const inventoryAcc = await Account.findOne({ type: 'Inventory' }).session(session);
        if (!inventoryAcc) throw new Error('Accounting configuration missing (Inventory account)');

        let equityAcc = await Account.findOne({ type: 'Opening Balance Equity' }).session(session);
        if (!equityAcc) {
            const existingCodes = new Set((await Account.find({}, 'code').session(session).lean())
                .map(account => String(account.code)));
            let codeNumber = 3001;
            while (existingCodes.has(String(codeNumber))) codeNumber += 1;
            equityAcc = new Account({
                name: 'Opening Balance Equity',
                code: String(codeNumber),
                category: 'Equity',
                type: 'Opening Balance Equity',
                isSystemAccount: true,
                description: 'Counter-account for inventory balance adjustments'
            });
            await equityAcc.save({ session });
        }

        const amount = Math.abs(delta);
        return this.createJournalEntry({
            date: new Date(),
            description: `Inventory balance adjustment - ${product.name}`,
            referenceType: 'ProductInventoryAdjustment',
            referenceId: product._id,
            userId,
            idempotencyKey: `product:${product._id}:inventory-adjustment:${randomUUID()}`,
            entries: delta > 0
                ? [
                    { accountId: inventoryAcc._id, debit: amount },
                    { accountId: equityAcc._id, credit: amount }
                ]
                : [
                    { accountId: equityAcc._id, debit: amount },
                    { accountId: inventoryAcc._id, credit: amount }
                ]
        }, session);
    }

    static async recordSupplierPayment(purchase, amount, paymentMethod, userId, session = null) {
        const apAcc = await Account.findOne({ type: 'Accounts Payable' }).session(session);
        const cashBankAcc = await Account.findOne({ type: paymentMethod === 'Cash' ? 'Cash' : 'Bank' }).session(session);

        if (!apAcc || !cashBankAcc) throw new Error('Accounting configuration missing (AP or Cash/Bank account)');

        await this.createJournalEntry({
            description: `Payment to Supplier for PO #${purchase.poNumber}`,
            referenceType: 'PurchaseOrder',
            referenceId: purchase._id,
            userId: userId,
            entries: [
                { accountId: apAcc._id, debit: amount },
                { accountId: cashBankAcc._id, credit: amount }
            ]
        }, session);
    }
}

module.exports = AccountingService;
