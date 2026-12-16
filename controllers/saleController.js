const Sale = require('../models/Sale');
const Product = require('../models/Product');
const User = require('../models/User');
const Business = require('../models/Business');
const Customer = require('../models/Customer');
const customerController = require('./customerController');
const AccountingService = require('../services/accountingService');
const nodemailer = require('nodemailer');
const db = require('../db/pool');
const { isUuid } = require('../db/orm');

// Helper: send email invoice via Gmail SMTP with App Password
async function sendInvoiceEmail(to, subject, htmlBody) {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, EMAIL_FROM } = process.env;
  
  if (!SMTP_USER || !SMTP_PASS) {
    return { success: false, error: 'SMTP credentials missing. Set SMTP_USER and SMTP_PASS in .env.' };
  }

  const fromEmail = EMAIL_FROM || SMTP_USER;

  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST || 'smtp.gmail.com',
      port: Number(SMTP_PORT) || 587,
      secure: SMTP_SECURE === 'true',
      auth: {
        user: SMTP_USER,
        pass: SMTP_PASS
      },
      connectionTimeout: 15000,
      socketTimeout: 15000
    });

    const info = await transporter.sendMail({
      from: fromEmail,
      to: to,
      subject: subject,
      html: htmlBody
    });

    return { success: true, result: { messageId: info.messageId } };
  } catch (err) {
    const msg = err?.message || String(err);
    console.error('Email send error:', msg);
    return { success: false, error: msg };
  }
}

// Helper: generate invoice HTML (adapted from frontend invoiceUtils.js)
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

async function getBusinessProfile(sale) {
  return Business.findById(sale.tenantId).lean();
}

function businessHeader(business, sale) {
  const name = business?.name || sale.sellerName || 'StockFlow business';
  const details = [business?.address, business?.phone, business?.website].filter(Boolean).map(escapeHtml);
  return `<h1>${escapeHtml(name)}</h1>${details.map(item => `<p>${item}</p>`).join('')}`;
}

function generateInvoiceHTML(sale, products = [], business = null) {
  if (!sale || !sale.items) {
    return `<html><body><h1>Invoice</h1><p>Invalid sale data</p></body></html>`;
  }
  
  const itemsHaveDiscount = (sale.items || []).some(i => Number(i.discount) > 0);
  // build refund maps keyed by productId/SKU to total refunded qty and amount
  const refundQtyMap = new Map();
  const refundAmtMap = new Map();
  try {
    (sale.refunds || []).forEach(r => {
      (r.items || []).forEach(it => {
        const key = String(it.productId || it.SKU || it._id || '');
        const qty = Number(it.quantity) || 0;
        const price = Number(it.perPiecePrice || 0);
        refundQtyMap.set(key, (refundQtyMap.get(key) || 0) + qty);
        refundAmtMap.set(key, (refundAmtMap.get(key) || 0) + qty * price);
      });
    });
  } catch (err) {
    console.error('Error processing refunds:', err);
    // Continue without refund info
  }

  // net amount should come from sale if available
  let netAmount = Number(sale.netAmount) || 0;

  // Subtract global discount if present
  if (sale.discountAmount && Number(sale.discountAmount) > 0) {
    netAmount -= Number(sale.discountAmount);
  }

  // Calculate total selling amount without any discounts
  const totalWithoutDiscount = (sale.items || []).reduce((s, i) => {
    const key = String(i.productId || i.SKU || i._id || '');
    const origQty = Number(i.quantity) || 0;
    const refundedQty = Number(refundQtyMap.get(key) || 0);
    const usedQty = Math.max(0, origQty - refundedQty);
    return s + ((Number(i.perPiecePrice) || 0) * usedQty);
  }, 0);

  // check if sale has any refunds at all
  const hasRefunds = (sale.refunds || []).length > 0;

  // helper to compute warranty string for an item
  const warrantyForItem = (i) => {
    let warrantyString = 'No warranty';
    const prod = products.find(p => String(p._id) === String(i.productId || i._id));
    const months = prod ? Number(prod.warrantyMonths || 0) : 0;
    if (months > 0) {
      const saleDate = new Date(sale.createdAt || sale.date || Date.now());
      const warrantyUntil = new Date(saleDate);
      warrantyUntil.setMonth(warrantyUntil.getMonth() + months);
      const now = new Date();
      if (now <= warrantyUntil) {
        warrantyString = warrantyUntil.toISOString().split('T')[0];
      } else {
        warrantyString = 'Expired';
      }
    }
    return warrantyString;
  };

  // Generate payment info HTML
  const paidVal = sale.paymentMethod === 'Cash'
    ? (sale.cashAmount || sale.paidAmount || 0)
    : (sale.paidAmount || 0);
  const changeVal = sale.changeAmount || 0;
  const discountVal = sale.discountAmount || 0;
  const grossTotal = netAmount + discountVal;
  const totalRefundAmount = (sale.refunds || []).reduce((s, r) => s + (Number(r.totalRefundAmount) || 0), 0);
  let extra = '';
  if (sale.paymentStatus === 'Partial Paid') {
    const remaining = Math.max(0, netAmount - (sale.paidAmount || 0));
    extra = `<div><span>Remaining</span> <span>Rs. ${remaining.toLocaleString()}</span></div>`;
  } else if (sale.paymentStatus === 'Credit') {
    extra = `<div><span>Due Date</span> <span>${sale.dueDate ? new Date(sale.dueDate).toISOString().split('T')[0] : '-'}</span></div>`;
  }
  const paymentInfoHtml = `
    ${discountVal > 0 ? `<div><span>Discount Amount</span> <span>Rs. ${Number(discountVal).toLocaleString()}</span></div>` : ''}
    <div><span>Total Amount</span> <span>Rs. ${Number(grossTotal).toLocaleString()}</span></div>
    <div><span>Paid Amount</span> <span>Rs. ${Number(paidVal).toLocaleString()}</span></div>
    ${totalRefundAmount > 0 ? `<div><span>Refunded</span> <span>Rs. ${totalRefundAmount.toLocaleString()}</span></div>` : ''}
    <div><span>Change</span> <span>Rs. ${Number(changeVal).toLocaleString()}</span></div>
    ${extra}
  `;

  return `
      <html>
        <head>
          <title>Invoice #${(sale._id || '').toString().slice(-6)}</title>
          <style>
            html, body { width: 100%; margin: 0; padding: 0; }
            body { font-family: 'Courier New', monospace; margin: 0 auto; padding: 15px; width: 80mm; color: #333; }
            html { display: flex; justify-content: center; }
            .header { text-align: center; margin-bottom: 15px; border-bottom: 2px solid #000; padding-bottom: 10px; }
            .header h1 { margin: 0 0 5px 0; font-size: 16px; font-weight: bold; }
            .header p { margin: 2px 0; font-size: 11px; }
            .invoice-info { margin: 12px 0; font-size: 11px; }
            .invoice-info div { margin: 3px 0; }
            .invoice-info strong { font-weight: bold; }
            table { width: 100%; border-collapse: collapse; margin: 12px 0; }
            th { background: #f5f5f5; border-top: 1px solid #000; border-bottom: 1px solid #000; padding: 6px 4px; text-align: left; font-weight: bold; font-size: 10px; }
            td { padding: 5px 4px; border-bottom: 1px solid #eee; font-size: 10px; }
            tr:last-child td { border-bottom: 1px solid #000; }
            .text-right { text-align: right !important; }
            .total-row { border-top: 2px solid #000; border-bottom: 2px solid #000; font-weight: bold; background: #f9f9f9; }
            .total-amount { font-weight: bold; font-size: 11px; }
            .payment-info { margin-top: 8px; }
            .payment-info div { margin: 2px 0; font-size: 10px; display: flex; justify-content: space-between; }
            .footer { text-align: center; margin-top: 15px; font-size: 11px; font-weight: bold; }
            @media print { body { margin: 0 auto; padding: 10px; } }
          </style>
        </head>
        <body>
          <div class="header">
            ${businessHeader(business, sale)}
            ${sale.sellerAddress ? `<p><strong>Address:</strong> ${escapeHtml(sale.sellerAddress)}</p>` : ''}
          </div>

          <div class="invoice-info">
            <div><strong>Invoice #</strong>${(sale._id || '').toString().slice(-6)}</div>
            <div><strong>Date:</strong> ${new Date(sale.createdAt || sale.date).toISOString().split('T')[0]} <strong>Time:</strong> ${new Date(sale.createdAt || sale.date).toTimeString().split(' ')[0]}</div>
            <div><strong>Seller:</strong> ${escapeHtml(sale.sellerName || '-')} ${sale.sellerPhone ? `| <strong>Phone:</strong> ${escapeHtml(sale.sellerPhone)}` : ''}</div>
            <div><strong>Customer:</strong> ${escapeHtml(sale.customerName || '-')} | <strong>Contact:</strong> ${escapeHtml(sale.customerContact || '-')}</div>
            <div><strong>Payment:</strong> ${escapeHtml(sale.paymentMethod || '-')} | <strong>Status:</strong> ${escapeHtml(sale.paymentStatus || '-')} ${sale.paymentStatus === 'Credit' && sale.dueDate ? `| <strong>Due:</strong> ${new Date(sale.dueDate).toISOString().split('T')[0]}` : ''}</div>
          </div>

          <table>
            <thead>
              <tr>
                <th>S/N</th>
                <th>Item</th>
                <th class="text-right">Qty</th>
                <th class="text-right">Rate</th>
                ${hasRefunds ? '<th class="text-right">Refund</th>' : ''}
                <th class="text-right">Warranty</th>
                ${itemsHaveDiscount ? '<th class="text-right">Disc.</th>' : ''}
                <th class="text-right">SubTotal</th>
              </tr>
            </thead>
            <tbody>
              ${(sale.items || []).map((i, idx) => {
                const warrantyString = warrantyForItem(i);
                const key = String(i.productId || i.SKU || i._id || '');
                const origQty = Number(i.quantity) || 0;
                const refundedQty = Number(refundQtyMap.get(key) || 0);
                const refundAmt = Number(refundAmtMap.get(key) || 0);
                const remainingQty = Math.max(0, origQty - refundedQty);
                const itemSubtotal = ((Number(i.perPiecePrice) || 0) * remainingQty) - (Number(i.discount) || 0);
                return `
                <tr>
                  <td>${idx + 1}</td>
                  <td>${escapeHtml(i.productName || 'Item')}</td>
                  <td class="text-right">${origQty}${refundedQty ? ` (-${refundedQty} ref)` : ''}</td>
                  <td class="text-right">${Number(i.perPiecePrice || 0).toLocaleString()}</td>
                  ${hasRefunds ? `<td class="text-right">${refundAmt ? 'Rs. ' + refundAmt.toLocaleString() : ''}</td>` : ''}
                  <td class="text-right">${escapeHtml(warrantyString)}</td>
                  ${itemsHaveDiscount ? `<td class="text-right">${i.discount || 0}</td>` : ''}
                  <td class="text-right">${Number(itemSubtotal).toLocaleString()}</td>
                </tr>
              `;
              }).join('')}
              
              
              <tr class="total-row">
                <td colspan="${5 + (hasRefunds ? 1 : 0) + (itemsHaveDiscount ? 1 : 0)}"></td>
                <td class="text-right total-amount">Rs.${Number(totalWithoutDiscount).toLocaleString()}</td>
              </tr>
            </tbody>
          </table>

          <div class="payment-info">
            ${paymentInfoHtml}
          </div>

          <div class="footer">Thank you for your business!</div>
        </body>
      </html>
    `;
}

// Helper: generate refund invoice HTML (matching regular invoice design)
function generateRefundInvoiceHTML(sale, refundRecord, business = null) {
  if (!sale || !refundRecord || !refundRecord.items) {
    return `<html><body><h1>Refund Invoice</h1><p>Invalid refund data</p></body></html>`;
  }

  const totalRefundAmount = Number(refundRecord.totalRefundAmount) || 0;
  const originalTotal = (sale.items || []).reduce((total, item) => {
    return total + (item.perPiecePrice * item.quantity - (item.discount || 0));
  }, 0);

  return `
      <html>
        <head>
          <title>Refund Invoice #${sale._id?.toString?.()?.slice(-6) || ''}</title>
          <style>
            html, body { width: 100%; margin: 0; padding: 0; }
            body { font-family: 'Courier New', monospace; margin: 0 auto; padding: 15px; width: 80mm; color: #333; }
            html { display: flex; justify-content: center; }
            .header { text-align: center; margin-bottom: 15px; border-bottom: 2px solid #000; padding-bottom: 10px; }
            .header h1 { margin: 0 0 5px 0; font-size: 16px; font-weight: bold; }
            .header p { margin: 2px 0; font-size: 11px; }
            .invoice-info { margin: 12px 0; font-size: 11px; }
            .invoice-info div { margin: 3px 0; }
            .invoice-info strong { font-weight: bold; }
            table { width: 100%; border-collapse: collapse; margin: 12px 0; }
            th { background: #f5f5f5; border-top: 1px solid #000; border-bottom: 1px solid #000; padding: 6px 4px; text-align: left; font-weight: bold; font-size: 10px; }
            td { padding: 5px 4px; border-bottom: 1px solid #eee; font-size: 10px; }
            tr:last-child td { border-bottom: 1px solid #000; }
            .text-right { text-align: right !important; }
            .total-row { border-top: 2px solid #000; border-bottom: 2px solid #000; font-weight: bold; background: #f9f9f9; }
            .total-amount { font-weight: bold; font-size: 11px; }
            .footer { text-align: center; margin-top: 15px; font-size: 11px; font-weight: bold; }
            @media print { body { margin: 0 auto; padding: 10px; } }
          </style>
        </head>
        <body>
          <div class="header">
            ${businessHeader(business, sale)}
          </div>

          <div class="invoice-info">
            <div><strong>Refund Invoice #</strong>${sale._id?.toString?.()?.slice(-6) || ''}</div>
            <div><strong>Date:</strong> ${new Date(sale.createdAt || Date.now()).toISOString().split('T')[0]} <strong>Time:</strong> ${new Date(sale.createdAt || Date.now()).toTimeString().split(' ')[0]}</div>
            <div><strong>Seller:</strong> ${escapeHtml(sale.sellerName || sale.sellerId || '-')}</div>
            <div><strong>Customer:</strong> ${escapeHtml(sale.customerName || '-')} | <strong>Contact:</strong> ${escapeHtml(sale.customerContact || '-')}</div>
          </div>

          <table>
            <thead>
              <tr>
                <th>S/N</th>
                <th>Item</th>
                <th class="text-right">Qty</th>
                <th class="text-right">Rate</th>
                <th class="text-right">Amount</th>
                <th class="text-right">Reason</th>
              </tr>
            </thead>
            <tbody>
              ${refundRecord.items.map((item, idx) => {
                const itemPrice = Number(item.perPiecePrice || 0);
                const itemTotal = itemPrice * (Number(item.quantity || 0));
                return `
                <tr>
                  <td>${idx + 1}</td>
                  <td>${escapeHtml(item.productName || '-')}</td>
                  <td class="text-right">${item.quantity || 0}</td>
                  <td class="text-right">${Number(itemPrice || 0).toLocaleString()}</td>
                  <td class="text-right">${Number(itemTotal).toLocaleString()}</td>
                  <td class="text-right" style="font-size: 9px;">${escapeHtml(refundRecord.reason || '-')}</td>
                </tr>
              `;
              }).join('')}
              
              <tr class="total-row">
                <td colspan="5">Original Total</td>
                <td class="text-right total-amount">Rs.${Number(originalTotal).toLocaleString()}</td>
                <td></td>
              </tr>
              <tr class="total-row">
                <td colspan="5">Total Refund</td>
                <td class="text-right total-amount" style="color: #d32f2f;">Rs.${Number(totalRefundAmount).toLocaleString()}</td>
                <td></td>
              </tr>
              <tr class="total-row">
                <td colspan="5">Final Total</td>
                <td class="text-right total-amount">Rs.${Number(originalTotal - totalRefundAmount).toLocaleString()}</td>
                <td></td>
              </tr>
            </tbody>
          </table>

          <div class="footer">Thank you for your business!</div>
        </body>
      </html>
    `;
}

// Create a new sale (POST /sales)
exports.createSale = async (req, res) => {
  try {
    const { items, sellerId, sellerName, cashierName, customerName, customerContact, customerEmail, customerId, paidAmount, paymentMethod, paymentStatus: paymentStatusInput, paymentProofUrl, cashAmount, changeAmount, dueDate, discountAmount, emailFallbackToAdmin, adminEmail, paymentParts } = req.body;
    if (!items?.length) return res.status(400).json({ message: 'Missing sale items' });
    const resolvedSellerId = req.user.role === 'admin' && sellerId ? sellerId : req.user._id;
    const seller = await User.findById(resolvedSellerId);
    if (!seller) return res.status(400).json({ message: 'Seller is not part of this business' });
    const business = await Business.findById(req.user.tenantId);

    let totalQuantity = 0;
    let totalAmount = 0; // gross total (sum of price * qty, without discount)
    let discountTotal = 0;

    const saleItems = items.map(item => {
      const quantity = Number(item.quantity);
      const perPiecePrice = Number(item.perPiecePrice);
      const discount = Number(item.discount || 0);
      const lineGross = perPiecePrice * quantity; // without discount

      totalQuantity += quantity;
      totalAmount += lineGross; // accumulate gross
      discountTotal += discount;

      return {
        ...item,
        quantity,
        perPiecePrice,
        discount,
        subtotal: lineGross - discount, // keep for reference
      };
    });
    const netAmount = Math.max(0, totalAmount - discountTotal - (Number(discountAmount) || 0));
    // Determine payment status
    let computedStatus = paidAmount >= netAmount ? 'Paid' : paidAmount > 0 ? 'Partial' : 'Unpaid';
    // If client provided a valid mapped status, normalize and use it
    const normalizeStatus = (s) => {
      if (!s) return '';
      const map = {
        'paid': 'Paid',
        'unpaid': 'Unpaid',
        'partial': 'Partial',
        'partial paid': 'Partial Paid',
        'credit': 'Credit'
      };
      const key = String(s).toLowerCase();
      return map[key] || '';
    };
    const providedStatus = normalizeStatus(paymentStatusInput);
    const paymentStatus = providedStatus || computedStatus;

    // 1. Fetch all products in a single database query to optimize performance
    const productIds = saleItems.map(item => item.productId).filter(Boolean);
    const skus = saleItems.map(item => item.SKU).filter(Boolean);

    const dbProducts = await Product.find({
      $and: [
        {
          $or: [
            { _id: { $in: productIds } },
            { SKU: { $in: skus } }
          ]
        },
        { $or: [{ status: 'active' }, { status: { $exists: false } }] }
      ]
    });

    const productMap = new Map();
    dbProducts.forEach(p => {
      productMap.set(p._id.toString(), p);
      if (p.SKU) {
        productMap.set(p.SKU.toString().trim().toLowerCase(), p);
      }
    });

    // 2. Process stock adjustments in memory
    for (const item of saleItems) {
      let product = null;
      if (item.productId) {
        product = productMap.get(item.productId.toString());
      }
      if (!product && item.SKU) {
        product = productMap.get(item.SKU.toString().trim().toLowerCase());
      }

      if (!product) {
        return res.status(400).json({ message: `Product not found for item ${item.productName || item.SKU || ''}` });
      }

      const piecesPerCarton = Number(product.piecesPerCarton) || 0;
      // Capture unit cost at sale time so later product cost changes do not rewrite historical COGS.
      item.unitCost = Number(product.costPerPiece) || 0;
      item.costBasis = 'sale-time';
      const currentTotalPieces = Number(product.totalPieces) || ((Number(product.cartonQuantity) || 0) * piecesPerCarton) + (Number(product.losePieces) || 0);
      const sellPieces = Number(item.quantity) || 0;

      if (sellPieces > currentTotalPieces) {
        return res.status(400).json({ message: `Insufficient stock for ${product.name}. In stock: ${currentTotalPieces}, requested: ${sellPieces}` });
      }

      const remainingPieces = currentTotalPieces - sellPieces;

      let newCartons = Number(product.cartonQuantity) || 0;
      let newLosePieces = Number(product.losePieces) || 0;
      if (piecesPerCarton > 0) {
        newCartons = Math.floor(remainingPieces / piecesPerCarton);
        newLosePieces = remainingPieces % piecesPerCarton;
      } else {
        newCartons = Number(product.cartonQuantity) || 0;
        newLosePieces = remainingPieces;
      }

      const stockQuantity = newCartons + (newLosePieces > 0 ? 1 : 0);

      product.totalPieces = remainingPieces;
      product.cartonQuantity = newCartons;
      product.losePieces = newLosePieces;
      product.stockQuantity = stockQuantity;

      // Recompute derived totals for reporting
      const costPerPiece = Number(product.costPerPiece) || 0;
      const sellingPerPiece = Number(product.sellingPerPiece) || 0;
      product.totalUnitCost = costPerPiece * remainingPieces;
      product.perPieceProfit = sellingPerPiece - costPerPiece;
      product.totalUnitProfit = product.perPieceProfit * remainingPieces;
    }

    // 3. Save all modified products in parallel
    await Promise.all(dbProducts.map(product => product.save()));

    const sale = new Sale({
      sellerId: resolvedSellerId,
      sellerName: req.user.role === 'admin' ? (sellerName || seller.username) : req.user.username,
      sellerAddress: seller.address || '',
      sellerPhone: seller.phone || '',
      businessName: business?.name || '',
      cashierName,
      items: saleItems,
      totalQuantity,
      totalAmount,
      discountTotal,
      discountAmount: Number(discountAmount) || 0,
      netAmount,
      accountingBaseAmount: netAmount,
      paymentStatus,
      paymentMethod: paymentMethod || 'Cash',
      paymentProofUrl,
      cashAmount: Number(cashAmount || 0),
      changeAmount: Number(changeAmount || 0),
      paidAmount: paidAmount || 0,
      dueDate: dueDate ? new Date(dueDate) : undefined,
      customerName,
      customerContact,
      customerEmail,
      customerId: customerId || undefined,
      dueAmount: Math.max(0, netAmount - (Number(paidAmount) || 0)),
      emailStatus: 'pending',
      paymentParts: Array.isArray(paymentParts) ? paymentParts.map(p => ({ amount: Number(p.amount) || 0, date: p.date ? new Date(p.date) : new Date() })) : []
    });
    await sale.save();

    // 4. CUSTOMER & GENERAL LEDGER INTEGRATION (Executed in parallel)
    const integrationPromises = [];

    if (customerId) {
      // The sale and its payment both read-modify-write the same customer row, so
      // they run one after the other to keep the running balances correct.
      integrationPromises.push((async () => {
        // 1. Record Sale (Debit)
        await customerController.updateCustomerLedger(
          customerId,
          netAmount,
          'Sale',
          sale._id,
          'Sale',
          `Sale Invoice #${String(sale._id).slice(-6)}`
        );

        // 2. Record Payment if any (Credit)
        if (paidAmount > 0) {
          await customerController.updateCustomerLedger(
            customerId,
            Number(paidAmount),
            'Payment',
            sale._id,
            'Sale',
            `Payment for Invoice #${String(sale._id).slice(-6)}`
          );
        }
      })());
    }

    // General Ledger Integration
    const glPromise = (async () => {
      try {
        const glPromises = [];
        // 1. Record Sale (AR vs Sales Revenue)
        glPromises.push(AccountingService.recordSale(sale));

        // 2. Record Payment if any (Cash/Bank vs AR)
        if (sale.paidAmount > 0) {
          const tempPayment = {
            _id: sale._id,
            amount: sale.paidAmount,
            paymentMethod: sale.paymentMethod,
            note: `Initial payment for Sale #${String(sale._id).slice(-6)}`,
            receivedBy: sale.sellerId
          };
          glPromises.push(AccountingService.recordCustomerPayment(tempPayment, null, {
            referenceType: 'SalePayment', idempotencyKey: `sale:${sale._id}:initial-payment`
          }));
        }
        await Promise.all(glPromises);
      } catch (glError) {
        console.error('GL Integration Error:', glError.message);
      }
    })();
    integrationPromises.push(glPromise);

    await Promise.all(integrationPromises);

    // 5. Invoice email preparation & sending (Executed asynchronously in the background)
    if (emailFallbackToAdmin && adminEmail && req.user.role === 'admin') {
      (async () => {
        try {
          const invoiceNum = sale.invoiceNumber || String(sale._id).slice(-6);
          const subject = `Invoice #${invoiceNum} - Admin Copy (No Customer Email)`;
          
          let products = [];
          try {
            const productIds = sale.items.map(i => i.productId).filter(id => id);
            if (productIds.length > 0) {
              products = await Product.find({ _id: { $in: productIds } }).lean();
            }
          } catch (err) {
            console.error('Error fetching products for warranty:', err);
          }

          let html;
          try {
            html = generateInvoiceHTML(sale, products, await getBusinessProfile(sale));
          } catch (err) {
            console.error('Error generating invoice HTML:', err);
            html = `<html><body><h1>Invoice</h1><p>Error generating invoice. Please contact support.</p></body></html>`;
          }

          const mailRes = await sendInvoiceEmail(adminEmail, subject, html);
          if (mailRes.success) {
            const messageId = mailRes.result?.messageId || '';
            await Sale.findByIdAndUpdate(sale._id, { emailStatus: 'sent_to_admin', emailError: '', emailMessageId: messageId }).catch(()=>{});
          } else {
            const errStr = typeof mailRes.error === 'string' ? mailRes.error : JSON.stringify(mailRes.error);
            await Sale.findByIdAndUpdate(sale._id, { emailStatus: 'failed', emailError: errStr }).catch(()=>{});
          }
        } catch (e) {
          console.error('Background email send failed:', e.message);
        }
      })();
    } else if (sale.customerEmail) {
      (async () => {
        try {
          let products = [];
          try {
            const productIds = sale.items.map(i => i.productId).filter(id => id);
            if (productIds.length > 0) {
              products = await Product.find({ _id: { $in: productIds } }).lean();
            }
          } catch (err) {
            console.error('Error fetching products for warranty:', err);
          }

          let html;
          try {
            html = generateInvoiceHTML(sale, products, await getBusinessProfile(sale));
          } catch (err) {
            console.error('Error generating invoice HTML:', err);
            html = `<html><body><h1>Invoice</h1><p>Error generating invoice. Please contact support.</p></body></html>`;
          }

          const subject = `Invoice #${sale.invoiceNumber || String(sale._id).slice(-8)} - ${sale.sellerName || 'StockFlow'}`;
          const mailRes = await sendInvoiceEmail(sale.customerEmail, subject, html);
          if (mailRes.success) {
            const messageId = mailRes.result?.messageId || '';
            await Sale.findByIdAndUpdate(sale._id, { emailStatus: 'sent', emailError: '', emailMessageId: messageId }).catch(()=>{});
          } else {
            const errStr = typeof mailRes.error === 'string' ? mailRes.error : JSON.stringify(mailRes.error);
            await Sale.findByIdAndUpdate(sale._id, { emailStatus: 'failed', emailError: errStr }).catch(()=>{});
          }
          
          if (req.user.role === 'admin' && adminEmail) {
            const adminSubject = `[ADMIN] Invoice #${sale.invoiceNumber || String(sale._id).slice(-6)}`;
            await sendInvoiceEmail(adminEmail, adminSubject, html).catch(()=>{});
          }
        } catch (e) {
          console.error('Background email send failed:', e.message);
        }
      })();
    } else {
      Sale.findByIdAndUpdate(sale._id, { emailStatus: 'failed', emailError: 'No customer email provided' }).catch(()=>{});
    }

    // Return response immediately - email status updates will happen in background
    const updatedSale = await Sale.findById(sale._id).lean();

    return res.status(201).json(updatedSale);
  } catch (e) {
    res.status(500).json({ message: 'Failed to create sale', error: e.message });
  }
};

// Get all sales (Admin: all; Seller: only their own)
exports.getSales = async (req, res) => {
  try {
    const { sellerId, limit } = req.query;
    const query = req.user.role === 'admin'
      ? (sellerId ? { sellerId } : {})
      : { sellerId: req.user._id };
    let q = Sale.find(query).sort({ createdAt: -1 });
    if (limit) {
      const l = Number(limit);
      if (!Number.isNaN(l) && l > 0) q = q.limit(l);
    }
    const sales = await q.exec();
    res.json(sales);
  } catch (e) {
    res.status(500).json({ message: 'Failed to fetch sales', error: e.message });
  }
};

// Get a single sale by ID
exports.getSaleById = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ message: 'Sale not found' });
    if (req.user.role !== 'admin' && String(sale.sellerId) !== String(req.user._id)) return res.status(403).json({ message: 'You can only view your own sales' });
    res.json(sale);
  } catch (e) {
    res.status(500).json({ message: 'Server error', error: e.message });
  }
};

// Update sale basic details (cashier/customer fields only)
exports.updateSale = async (req, res) => {
  try {
    const {
      cashierName, customerName, customerContact, customerEmail,
      paymentStatus, paymentMethod, paidAmount, cashAmount, changeAmount, dueDate,
      items, netAmount, totalAmount, discountTotal, discountAmount, totalQuantity, paymentProofUrl, edited,
      paymentParts
    } = req.body;
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ message: 'Sale not found' });
    if (req.user.role !== 'admin' && String(sale.sellerId) !== String(req.user._id)) {
      return res.status(403).json({ message: 'You can only edit your own sales' });
    }
    // What this invoice has already posted to the customer ledger, so only the
    // change is posted after the edit (see syncCustomerWithSale).
    const previousNet = Number(sale.netAmount) || 0;
    const previousPaid = Number(sale.paidAmount) || 0;

    if (cashierName !== undefined) sale.cashierName = cashierName;
    if (customerName !== undefined) sale.customerName = customerName;
    if (customerContact !== undefined) sale.customerContact = customerContact;
    if (customerEmail !== undefined) sale.customerEmail = customerEmail;
    if (paymentStatus !== undefined) sale.paymentStatus = paymentStatus;
    if (paymentMethod !== undefined) sale.paymentMethod = paymentMethod;
    if (paidAmount !== undefined) sale.paidAmount = Number(paidAmount) || 0;
    if (cashAmount !== undefined) sale.cashAmount = Number(cashAmount) || 0;
    if (changeAmount !== undefined) sale.changeAmount = Number(changeAmount) || 0;
    if (dueDate !== undefined) sale.dueDate = dueDate ? new Date(dueDate) : undefined;
    if (paymentProofUrl !== undefined) sale.paymentProofUrl = paymentProofUrl;
    if (Array.isArray(paymentParts)) {
      sale.paymentParts = paymentParts.map(p => ({ amount: Number(p.amount) || 0, date: p.date ? new Date(p.date) : new Date() }));
    }

    // If items/totals provided, update them (frontend sends computed values)
    if (Array.isArray(items)) {
      // Compute differences between existing sale items and new items and adjust product stocks accordingly
      const origMap = new Map();
      (sale.items || []).forEach(it => {
        origMap.set(String(it.productId), {
          quantity: Number(it.quantity) || 0,
          unitCost: it.unitCost,
          costBasis: it.costBasis
        });
      });
      const newMap = new Map();
      items.forEach(it => { newMap.set(String(it.productId || it._id || ''), Number(it.quantity) || 0); });

      // For each product, handle restock (when newQty < origQty) and deduction (when newQty > origQty)
      const pids = new Set([...Array.from(origMap.keys()), ...Array.from(newMap.keys())]);
      for (const pid of pids) {
        const origQty = Number(origMap.get(pid)?.quantity || 0);
        const newQty = Number(newMap.get(pid) || 0);
        if (newQty < origQty) {
          // Restock the difference (edit removed items)
          const diff = origQty - newQty;
          const product = await Product.findById(pid);
          if (!product) continue;
          const piecesPerCarton = Number(product.piecesPerCarton) || 0;
          const currentTotalPieces = Number(product.totalPieces) || ((Number(product.cartonQuantity) || 0) * piecesPerCarton) + (Number(product.losePieces) || 0);
          const newTotalPieces = currentTotalPieces + diff;
          let newCartons = Number(product.cartonQuantity) || 0;
          let newLosePieces = Number(product.losePieces) || 0;
          if (piecesPerCarton > 0) {
            newCartons = Math.floor(newTotalPieces / piecesPerCarton);
            newLosePieces = newTotalPieces % piecesPerCarton;
          } else {
            newLosePieces = newTotalPieces;
          }
          const stockQuantity = newCartons + (newLosePieces > 0 ? 1 : 0);
          product.totalPieces = newTotalPieces;
          product.cartonQuantity = newCartons;
          product.losePieces = newLosePieces;
          product.stockQuantity = stockQuantity;
          const costPerPiece = Number(product.costPerPiece) || 0;
          const sellingPerPiece = Number(product.sellingPerPiece) || 0;
          product.totalUnitCost = costPerPiece * newTotalPieces;
          product.perPieceProfit = sellingPerPiece - costPerPiece;
          product.totalUnitProfit = product.perPieceProfit * newTotalPieces;
          await product.save();
        } else if (newQty > origQty) {
          // Deduct additional pieces (edit added/increased items)
          const diff = newQty - origQty;
          const product = await Product.findById(pid);
          if (!product) return res.status(400).json({ message: `Product not found for adjustment: ${pid}` });
          const piecesPerCarton = Number(product.piecesPerCarton) || 0;
          const currentTotalPieces = Number(product.totalPieces) || ((Number(product.cartonQuantity) || 0) * piecesPerCarton) + (Number(product.losePieces) || 0);
          if (diff > currentTotalPieces) {
            return res.status(400).json({ message: `Insufficient stock for ${product.name}. In stock: ${currentTotalPieces}, required additional: ${diff}` });
          }
          const newTotalPieces = currentTotalPieces - diff;
          let newCartons = Number(product.cartonQuantity) || 0;
          let newLosePieces = Number(product.losePieces) || 0;
          if (piecesPerCarton > 0) {
            newCartons = Math.floor(newTotalPieces / piecesPerCarton);
            newLosePieces = newTotalPieces % piecesPerCarton;
          } else {
            newLosePieces = newTotalPieces;
          }
          const stockQuantity = newCartons + (newLosePieces > 0 ? 1 : 0);
          product.totalPieces = newTotalPieces;
          product.cartonQuantity = newCartons;
          product.losePieces = newLosePieces;
          product.stockQuantity = stockQuantity;
          const costPerPiece = Number(product.costPerPiece) || 0;
          const sellingPerPiece = Number(product.sellingPerPiece) || 0;
          product.totalUnitCost = costPerPiece * newTotalPieces;
          product.perPieceProfit = sellingPerPiece - costPerPiece;
          product.totalUnitProfit = product.perPieceProfit * newTotalPieces;
          await product.save();
        }
      }

      sale.items = await Promise.all(items.map(async item => {
        let product = item.productId ? await Product.findById(item.productId) : null;
        if (!product && item.SKU) product = await Product.findOne({ SKU: item.SKU });
        if (!product) throw new Error(`Product not found for sale item ${item.productName || item.SKU || item.productId || ''}`);
        const previousItem = origMap.get(String(product._id));
        const preservedCost = previousItem?.unitCost;
        return {
          ...item,
          productId: product._id,
          unitCost: preservedCost !== undefined && preservedCost !== null
            ? Number(preservedCost) : Number(product.costPerPiece) || 0,
          costBasis: previousItem?.costBasis || 'sale-time'
        };
      }));
    }
    if (netAmount !== undefined) sale.netAmount = Number(netAmount) || 0;
    if (totalAmount !== undefined) sale.totalAmount = Number(totalAmount) || 0;
    if (discountTotal !== undefined) sale.discountTotal = Number(discountTotal) || 0;
    if (discountAmount !== undefined) sale.discountAmount = Number(discountAmount) || 0;
    if (totalQuantity !== undefined) sale.totalQuantity = Number(totalQuantity) || 0;

    const totalRefunds = (sale.refunds || []).reduce((sum, refund) => sum + (Number(refund.totalRefundAmount) || 0), 0);
    if (sale.accountingBaseAmount === undefined || sale.accountingBaseAmount === null
      || netAmount !== undefined || Array.isArray(items)) {
      sale.accountingBaseAmount = Math.max(0, Number(sale.netAmount) + totalRefunds);
    }

    if (edited !== undefined) sale.edited = !!edited;
    sale.edited = true;
    sale.editedAt = new Date();
    sale.accountingRevision = (Number(sale.accountingRevision) || 0) + 1;

    sale.dueAmount = Math.max(0, Math.round(((Number(sale.netAmount) || 0) - (Number(sale.paidAmount) || 0)) * 100) / 100);

    await sale.save();
    // Bring the customer's balance in line with the invoice straight away. If
    // the accounting step below fails, the invoice is already saved, so the
    // customer ledger must not depend on it.
    await customerController.syncCustomerWithSale(sale, previousNet, previousPaid, { createdBy: req.user._id });
    await AccountingService.reverseSaleAccounting(sale);
    const revision = sale.accountingRevision;
    await AccountingService.recordSale(sale, null, {
      revenueKey: `sale:${sale._id}:revenue:r${revision}`,
      cogsKey: `sale:${sale._id}:cogs:r${revision}`
    });
    if (sale.paidAmount > 0) {
      await AccountingService.recordCustomerPayment({
        _id: sale._id, amount: sale.paidAmount, paymentMethod: sale.paymentMethod,
        note: `Updated payment for Sale #${String(sale._id).slice(-6)}`, receivedBy: sale.sellerId
      }, null, { referenceType: 'SalePayment', idempotencyKey: `sale:${sale._id}:payment:r${revision}` });
    }
    for (const refund of (sale.refunds || [])) {
      await AccountingService.recordSaleRefund(sale, refund, null, {
        refundKey: `sale:${sale._id}:refund:${refund._id}:r${revision}`,
        cogsRefundKey: `sale:${sale._id}:refund:${refund._id}:cogs:r${revision}`
      });
    }
    const updated = await Sale.findById(req.params.id).lean();
    res.json(updated);
  } catch (e) {
    console.error('Update Sale Error Trace:', e);
    res.status(500).json({ message: 'Failed to update sale', error: e.message });
  }
};

// Resend sale invoice email (POST /sales/:id/resend-email)
exports.resendEmail = async (req, res) => {
  try {
    console.log('[resendEmail] Starting email resend for sale:', req.params.id);
    const saleId = req.params.id;
    const { fallbackToAdmin, adminEmail, reason } = req.body;
    console.log('[resendEmail] Request body:', { fallbackToAdmin, adminEmail, reason });
    
    const sale = await Sale.findById(saleId);
    if (!sale) {
      console.error('[resendEmail] Sale not found:', saleId);
      return res.status(404).json({ message: 'Sale not found' });
    }
    console.log('[resendEmail] Sale found:', sale._id, 'customerEmail:', sale.customerEmail);

    // Build professional invoice HTML (same as createSale)
    const invoiceNum = sale.invoiceNumber || String(sale._id).substr(-6);
    
    // Fetch products for warranty info
    let products = [];
    try {
      const productIds = sale.items.map(i => i.productId).filter(id => id);
      if (productIds.length > 0) {
        products = await Product.find({ _id: { $in: productIds } }).lean();
      }
    } catch (err) {
      console.error('Error fetching products for warranty:', err);
      // Continue without products - warranties will show as 'No warranty'
    }
    
    // Generate invoice HTML
    let html;
    try {
      console.log('[resendEmail] Generating invoice HTML...');
      html = generateInvoiceHTML(sale, products, await getBusinessProfile(sale));
      console.log('[resendEmail] Invoice HTML generated successfully');
    } catch (err) {
      console.error('[resendEmail] Error generating invoice HTML:', err);
      return res.status(500).json({ success: false, error: 'Failed to generate invoice HTML' });
    }

    let targetEmail, subject, emailStatus, emailError;
    
    if (fallbackToAdmin || !sale.customerEmail) {
      // Send to admin email instead
      console.log('[resendEmail] Using admin email fallback');
      targetEmail = adminEmail;
      if (!targetEmail) return res.status(400).json({ success: false, message: 'Provide a business admin email for this copy' });
      subject = `Invoice #${invoiceNum} - Admin Copy (No Customer Email)`;
      if (reason) {
        subject += ` - ${reason}`;
      }
      emailStatus = 'sent_to_admin';
      emailError = '';
      
      console.log('[resendEmail] Sending email to admin:', targetEmail);
      const mailRes = await sendInvoiceEmail(targetEmail, subject, html);
      console.log('[resendEmail] Email send result:', mailRes);
      
      if (mailRes.success) {
        const messageId = mailRes.result?.messageId || '';
        await Sale.findByIdAndUpdate(saleId, { emailStatus, emailError, emailMessageId: messageId }).catch(()=>{});
        const updated = await Sale.findById(saleId).lean();
        return res.json({ success: true, sale: updated, sentTo: 'admin', reason: reason || 'No customer email' });
      } else {
        const errStr = typeof mailRes.error === 'string' ? mailRes.error : JSON.stringify(mailRes.error);
        console.error('[resendEmail] Email send failed:', errStr);
        emailStatus = 'failed';
        emailError = errStr;
        await Sale.findByIdAndUpdate(saleId, { emailStatus, emailError }).catch(()=>{});
        const updated = await Sale.findById(saleId).lean();
        return res.status(500).json({ success: false, error: errStr, sale: updated });
      }
    } else {
      // Normal customer email
      console.log('[resendEmail] Sending to customer email:', sale.customerEmail);
      targetEmail = sale.customerEmail;
      subject = `Invoice #${sale.invoiceNumber || String(sale._id).slice(-8)} - ${sale.sellerName || 'StockFlow'}`;
      emailStatus = 'sent';
      emailError = '';
      
      console.log('[resendEmail] Sending email to customer:', targetEmail);
      const mailRes = await sendInvoiceEmail(targetEmail, subject, html);
      console.log('[resendEmail] Email send result:', mailRes);
      
      if (mailRes.success) {
        const messageId = mailRes.result?.messageId || '';
        await Sale.findByIdAndUpdate(saleId, { emailStatus, emailError, emailMessageId: messageId }).catch(()=>{});
        
        // Also send to admin
        if (adminEmail) await sendInvoiceEmail(adminEmail, `[ADMIN] Invoice #${invoiceNum}`, html).catch(() => {});
        
        const updated = await Sale.findById(saleId).lean();
        return res.json({ success: true, sale: updated, sentTo: 'customer' });
      } else {
        const errStr = typeof mailRes.error === 'string' ? mailRes.error : JSON.stringify(mailRes.error);
        console.error('[resendEmail] Email send failed:', errStr);
        emailStatus = 'failed';
        emailError = errStr;
        await Sale.findByIdAndUpdate(saleId, { emailStatus, emailError }).catch(()=>{});
        const updated = await Sale.findById(saleId).lean();
        return res.status(500).json({ success: false, error: errStr, sale: updated });
      }
    }
  } catch (e) {
    console.error('[resendEmail] Unhandled error:', e);
    return res.status(500).json({ success: false, error: e.message });
  }
};

// Refund items from a sale and restock products (POST /sales/:id/refund)
exports.refundSale = async (req, res) => {
  let session;
  let updatedSale = null;
  let refundForEmail = null;
  try {
    const saleId = req.params.id;
    const { items, reason } = req.body;
    const refundMethod = ['Cash', 'Bank', 'Customer Credit'].includes(req.body.refundMethod)
      ? req.body.refundMethod : null;
    const user = req.user || null;
    if (!refundMethod) return res.status(400).json({ success: false, message: 'Select a valid refund method' });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ success: false, message: 'No items specified for refund' });

    session = await db.startSession();
    let notFound = false;
    let forbidden = false;
    let validationMessage = '';

    await session.withTransaction(async () => {
      const sale = await Sale.findById(saleId).session(session);
      if (!sale) {
        notFound = true;
        return;
      }
      if (user?.role !== 'admin' && String(sale.sellerId) !== String(user?._id)) {
        forbidden = true;
        return;
      }

      const origMap = new Map();
      (sale.items || []).forEach(item => {
        const key = String(item.productId || item.SKU || item._id || '');
        origMap.set(key, {
          quantity: Number(item.quantity) || 0,
          perPiecePrice: Number(item.perPiecePrice) || 0,
          unitCost: Number(item.unitCost) || 0,
          productName: item.productName || '',
          SKU: item.SKU || ''
        });
      });
      const refundedSoFar = new Map();
      (sale.refunds || []).forEach(refund => (refund.items || []).forEach(item => {
        const key = String(item.productId || item.SKU || item._id || '');
        refundedSoFar.set(key, (refundedSoFar.get(key) || 0) + (Number(item.quantity) || 0));
      }));

      const refundItems = [];
      let totalRefundQty = 0;
      let totalRefundAmount = 0;
      for (const item of items) {
        const key = String(item.productId || item.SKU || item._id || '');
        const quantity = Number(item.quantity) || 0;
        if (!key || quantity <= 0) continue;
        const original = origMap.get(key);
        if (!original) {
          validationMessage = `Product not found in sale: ${item.productName || key}`;
          return;
        }
        const maxRefundable = Math.max(0, original.quantity - (Number(refundedSoFar.get(key)) || 0));
        if (quantity > maxRefundable) {
          validationMessage = `Refund quantity for ${original.productName || key} exceeds the remaining refundable amount (${maxRefundable})`;
          return;
        }
        refundItems.push({
          productId: key, productName: original.productName, SKU: original.SKU,
          quantity, perPiecePrice: original.perPiecePrice, unitCost: original.unitCost
        });
        totalRefundQty += quantity;
        totalRefundAmount += original.perPiecePrice * quantity;
      }

      if (!refundItems.length) {
        validationMessage = 'No valid refund items';
        return;
      }
      const oldNetAmount = Math.max(0, Number(sale.netAmount) || 0);
      if (totalRefundAmount > oldNetAmount + 0.01) {
        validationMessage = 'Refund amount exceeds the remaining sale amount';
        return;
      }
      if ((refundMethod === 'Cash' || refundMethod === 'Bank') && totalRefundAmount > (Number(sale.paidAmount) || 0) + 0.01) {
        validationMessage = 'Cash or bank refunds cannot exceed the amount already paid by the customer';
        return;
      }

      // This refund flow treats the returned products as saleable stock.
      const productsToRestock = [];
      for (const refundItem of refundItems) {
        let product = null;
        if (isUuid(refundItem.productId)) {
          product = await Product.findById(refundItem.productId).session(session);
        }
        if (!product && refundItem.SKU) {
          product = await Product.findOne({ SKU: refundItem.SKU }).session(session);
        }
        if (!product) {
          validationMessage = `Product record is missing for ${refundItem.productName || refundItem.SKU || refundItem.productId}; restore it before refunding returned stock`;
          return;
        }
        const piecesPerCarton = Number(product.piecesPerCarton) || 0;
        const currentPieces = Number(product.totalPieces) || ((Number(product.cartonQuantity) || 0) * piecesPerCarton) + (Number(product.losePieces) || 0);
        const newPieces = currentPieces + refundItem.quantity;
        product.totalPieces = newPieces;
        product.cartonQuantity = piecesPerCarton > 0 ? Math.floor(newPieces / piecesPerCarton) : 0;
        product.losePieces = piecesPerCarton > 0 ? newPieces % piecesPerCarton : newPieces;
        product.stockQuantity = product.cartonQuantity + (product.losePieces > 0 ? 1 : 0);
        product.totalUnitCost = (Number(product.costPerPiece) || 0) * newPieces;
        product.perPieceProfit = (Number(product.sellingPerPiece) || 0) - (Number(product.costPerPiece) || 0);
        product.totalUnitProfit = product.perPieceProfit * newPieces;
        productsToRestock.push(product);
      }
      if (validationMessage) return;
      for (const product of productsToRestock) await product.save({ session });

      const oldDue = Math.max(0, Number(sale.dueAmount) || Math.max(0, oldNetAmount - (Number(sale.paidAmount) || 0)));
      const creditAppliedToReceivable = refundMethod === 'Customer Credit'
        ? Math.min(totalRefundAmount, oldDue) : 0;
      const creditIssued = refundMethod === 'Customer Credit'
        ? Math.max(0, totalRefundAmount - creditAppliedToReceivable) : 0;
      const newNetAmount = Math.max(0, oldNetAmount - totalRefundAmount);
      const newPaidAmount = Math.min(
        newNetAmount,
        Math.max(0, (Number(sale.paidAmount) || 0) - (refundMethod === 'Cash' || refundMethod === 'Bank' ? totalRefundAmount : 0))
      );

      const refundRecord = {
        items: refundItems,
        totalRefundQty,
        totalRefundAmount,
        settlementMethod: refundMethod,
        creditAppliedToReceivable,
        creditIssued,
        refundedBy: user?._id || undefined,
        refundedByName: user?.username || user?.name || user?.email || 'system',
        refundedByRole: user?.role || 'seller',
        reason: reason || '',
        createdAt: new Date()
      };
      sale.refunds = sale.refunds || [];
      sale.refunds.push(refundRecord);
      sale.totalQuantity = Math.max(0, (Number(sale.totalQuantity) || 0) - totalRefundQty);
      sale.netAmount = newNetAmount;
      sale.paidAmount = newPaidAmount;
      sale.dueAmount = Math.max(0, newNetAmount - newPaidAmount);
      sale.paymentStatus = sale.dueAmount <= 0 ? 'Paid' : (newPaidAmount > 0 ? 'Partial' : 'Unpaid');
      await sale.save({ session });

      const savedRefund = sale.refunds[sale.refunds.length - 1];
      await AccountingService.recordSaleRefund(sale, savedRefund, session);
      if (sale.customerId && totalRefundAmount > 0) {
        await customerController.recordCustomerRefund(
          sale.customerId, totalRefundAmount, refundMethod, sale._id,
          `Refund for Invoice #${String(sale._id).slice(-6)}`, session
        );
      }
      refundForEmail = savedRefund;
      updatedSale = await Sale.findById(saleId).session(session).lean();
    });

    if (notFound) return res.status(404).json({ success: false, message: 'Sale not found' });
    if (forbidden) return res.status(403).json({ success: false, message: 'You can only refund your own sales' });
    if (validationMessage) return res.status(400).json({ success: false, message: validationMessage });

    try {
      const subject = `Refund processed - Invoice #${String(updatedSale._id).slice(-6)}`;
      const html = generateRefundInvoiceHTML(updatedSale, refundForEmail, await getBusinessProfile(updatedSale));
      if (req.user?.email) sendInvoiceEmail(req.user.email, subject, html).catch(() => {});
    } catch (emailError) {
      console.error('Failed to send refund email:', emailError.message);
    }
    return res.json({ success: true, sale: updatedSale });
  } catch (error) {
    console.error('Refund error', error);
    return res.status(500).json({ success: false, message: error.message || 'Refund failed' });
  } finally {
    if (session) await session.endSession();
  }
};


// Register a warranty case for later replacement (POST /sales/:id/warranty-claim).
exports.claimWarranty = async (req, res) => {
  let session;
  let updatedSale = null;
  try {
    const saleId = req.params.id;
    const { items, reason, expectedPickupAt, fulfillmentMethod = 'wait-company', externalShopName } = req.body;
    const user = req.user || null;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'No items specified for warranty claim' });
    }
    if (!['own-stock', 'wait-company', 'external-shop'].includes(fulfillmentMethod)) {
      return res.status(400).json({ success: false, message: 'Choose a valid replacement option' });
    }
    const pickupDate = expectedPickupAt ? new Date(expectedPickupAt) : null;
    if (fulfillmentMethod === 'wait-company' && (!pickupDate || Number.isNaN(pickupDate.getTime()))) {
      return res.status(400).json({ success: false, message: 'A valid expected pickup date is required' });
    }
    if (fulfillmentMethod === 'external-shop' && !String(externalShopName || '').trim()) {
      return res.status(400).json({ success: false, message: 'Enter the outside shop name' });
    }

    session = await db.startSession();
    let notFound = false;
    let forbidden = false;
    let validationMessage = '';

    await session.withTransaction(async () => {
      const sale = await Sale.findById(saleId).session(session);
      if (!sale) {
        notFound = true;
        return;
      }
      if (user?.role !== 'admin' && String(sale.sellerId) !== String(user?._id)) {
        forbidden = true;
        return;
      }

      const originalItems = new Map();
      (sale.items || []).forEach(item => {
        const key = String(item.productId || item.SKU || item._id || '');
        originalItems.set(key, {
          quantity: Number(item.quantity) || 0,
          productId: item.productId,
          productName: item.productName || '',
          SKU: item.SKU || ''
        });
      });
      const alreadyClaimed = new Map();
      (sale.warrantyClaims || []).forEach(claim => (claim.items || []).forEach(item => {
        const key = String(item.productId || item.SKU || item._id || '');
        alreadyClaimed.set(key, (alreadyClaimed.get(key) || 0) + (Number(item.quantity) || 0));
      }));

      const claimItems = [];
      const claimTotalsByProduct = new Map();
      let externalCost = 0;
      for (const requested of items) {
        const key = String(requested.productId || requested.SKU || requested._id || '');
        const quantity = Number(requested.quantity) || 0;
        if (!key || quantity <= 0) continue;
        const original = originalItems.get(key);
        if (!original) {
          validationMessage = `Product not found in sale: ${requested.productName || key}`;
          return;
        }
        const remainingWarrantyQty = Math.max(0, original.quantity - (alreadyClaimed.get(key) || 0));
        if (quantity > remainingWarrantyQty) {
          validationMessage = `Warranty quantity for ${original.productName || key} exceeds the unclaimed sold quantity (${remainingWarrantyQty})`;
          return;
        }

        let product = null;
        const productId = requested.productId || original.productId;
        if (productId && isUuid(String(productId))) {
          product = await Product.findById(productId).session(session);
        }
        if (!product && original.SKU) product = await Product.findOne({ SKU: original.SKU }).session(session);
        if (!product && requested.SKU) product = await Product.findOne({ SKU: requested.SKU }).session(session);
        if (!product) {
          validationMessage = `Product record not found for warranty check: ${original.productName || key}`;
          return;
        }

        const warrantyMonths = product.warrantyMonths == null ? 0 : Number(product.warrantyMonths);
        if (warrantyMonths <= 0) {
          validationMessage = `No warranty available for ${original.productName || key}`;
          return;
        }
        const warrantyUntil = new Date(sale.createdAt || Date.now());
        warrantyUntil.setMonth(warrantyUntil.getMonth() + warrantyMonths);
        if (new Date() > warrantyUntil) {
          validationMessage = `Warranty expired for ${original.productName || key}`;
          return;
        }

        const externalUnitCost = Number(requested.externalUnitCost) || 0;
        if (fulfillmentMethod === 'external-shop' && externalUnitCost <= 0) {
          validationMessage = `Enter the price paid per piece for ${original.productName || key}`;
          return;
        }
        const productKey = String(product._id);
        claimTotalsByProduct.set(productKey, (claimTotalsByProduct.get(productKey) || 0) + quantity);
        if (fulfillmentMethod === 'external-shop') externalCost += externalUnitCost * quantity;

        claimItems.push({
          productId: product._id,
          productName: original.productName || product.name,
          SKU: original.SKU || product.SKU,
          quantity,
          // Use normal product cost for any company replacement later received
          // into inventory; keep the outside-shop price separately for the
          // owner-funded expense entry.
          unitCost: Math.max(0, Number(product.costPerPiece) || 0),
          externalUnitCost: fulfillmentMethod === 'external-shop' ? externalUnitCost : undefined,
          resolvedQuantity: 0
        });
        alreadyClaimed.set(key, (alreadyClaimed.get(key) || 0) + quantity);
      }

      if (validationMessage) return;
      if (claimItems.length === 0) {
        validationMessage = 'No valid warranty claim items';
        return;
      }

      if (fulfillmentMethod !== 'wait-company') {
        for (const [productId, claimQty] of claimTotalsByProduct.entries()) {
          const product = await Product.findById(productId).session(session);
          if (!product) {
            validationMessage = 'A product record is missing for one of the warranty items';
            return;
          }
          const piecesPerCarton = Number(product.piecesPerCarton) || 0;
          const availablePieces = Number(product.totalPieces) || ((Number(product.cartonQuantity) || 0) * piecesPerCarton) + (Number(product.losePieces) || 0);
          if (fulfillmentMethod === 'own-stock' && claimQty > availablePieces) {
            validationMessage = `Insufficient stock for ${product.name}. In stock: ${availablePieces}, requested: ${claimQty}. Choose wait for company or outside shop instead.`;
            return;
          }
          const nextPieces = fulfillmentMethod === 'own-stock' ? availablePieces - claimQty : availablePieces;
          product.totalPieces = nextPieces;
          product.cartonQuantity = piecesPerCarton > 0 ? Math.floor(nextPieces / piecesPerCarton) : 0;
          product.losePieces = piecesPerCarton > 0 ? nextPieces % piecesPerCarton : nextPieces;
          product.stockQuantity = product.cartonQuantity + (product.losePieces > 0 ? 1 : 0);
          product.totalUnitCost = (Number(product.costPerPiece) || 0) * nextPieces;
          product.perPieceProfit = (Number(product.sellingPerPiece) || 0) - (Number(product.costPerPiece) || 0);
          product.totalUnitProfit = product.perPieceProfit * nextPieces;
          product.warrantyClaimedPieces = (Number(product.warrantyClaimedPieces) || 0) + claimQty;
          await product.save({ session });
        }
      }

      const claimRecord = {
        items: claimItems,
        totalWarrantyQty: claimItems.reduce((sum, item) => sum + item.quantity, 0),
        claimedBy: user?._id || undefined,
        claimedByName: user?.username || user?.name || user?.email || 'system',
        claimedByRole: user?.role || 'seller',
        reason: reason || '',
        expectedPickupAt: pickupDate || undefined,
        status: 'pending',
        fulfillmentMethod,
        customerFulfilled: fulfillmentMethod !== 'wait-company',
        externalShopName: fulfillmentMethod === 'external-shop' ? String(externalShopName).trim() : undefined,
        externalCost: fulfillmentMethod === 'external-shop' ? Math.round((externalCost + Number.EPSILON) * 100) / 100 : 0,
        createdAt: new Date()
      };
      sale.warrantyClaims = sale.warrantyClaims || [];
      sale.warrantyClaims.push(claimRecord);
      await sale.save({ session });
      updatedSale = await Sale.findById(saleId).session(session).lean();
      const savedClaim = sale.warrantyClaims[sale.warrantyClaims.length - 1];
      if (fulfillmentMethod === 'own-stock') {
        await AccountingService.recordWarrantyClaim(sale, savedClaim, user?._id, session);
      } else if (fulfillmentMethod === 'external-shop') {
        await AccountingService.recordOutsourcedWarrantyClaim(sale, savedClaim, user?._id, session);
      }
    });

    if (notFound) return res.status(404).json({ success: false, message: 'Sale not found' });
    if (forbidden) return res.status(403).json({ success: false, message: 'You can only claim warranty for your own sales' });
    if (validationMessage) return res.status(400).json({ success: false, message: validationMessage });
    return res.json({ success: true, sale: updatedSale });
  } catch (error) {
    console.error('Warranty claim error', error);
    return res.status(500).json({ success: false, message: error.message || 'Warranty claim failed' });
  } finally {
    if (session) await session.endSession();
  }
};


// Get recent refunds for notifications (GET /sales/refunds/recent)
exports.getRecentRefunds = async (req, res) => {
  try {
    const limit = Number(req.query.limit) || 10;
    const filter = { $where: { sql: 'jsonb_array_length(refunds) > 0', params: [] } };
    if (req.user.role !== 'admin') filter.sellerId = req.user._id;
    const sales = await Sale.find(filter)
      .sortRaw("(refunds->0->>'createdAt')::timestamptz DESC NULLS LAST")
      .limit(limit)
      .lean();
    
    const refunds = [];
    sales.forEach(sale => {
      (sale.refunds || []).forEach((refund, idx) => {
        refunds.push({
          id: `${sale._id}-refund-${idx}`,
          saleId: sale._id,
          invoiceNumber: sale.invoiceNumber,
          customerName: sale.customerName,
          items: refund.items,
          totalRefundQty: refund.totalRefundQty,
          totalRefundAmount: refund.totalRefundAmount,
          refundedBy: refund.refundedBy,
          refundedByName: refund.refundedByName,
          refundedByRole: refund.refundedByRole,
          reason: refund.reason,
          createdAt: refund.createdAt || sale.updatedAt,
          ts: new Date(refund.createdAt || sale.updatedAt).getTime()
        });
      });
    });
    
    refunds.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return res.json(refunds.slice(0, limit));
  } catch (e) {
    console.error('Error fetching recent refunds:', e);
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Get recent warranty claims for notifications (GET /sales/warranty/recent)
exports.getRecentWarrantyClaims = async (req, res) => {
  try {
    const limit = Number(req.query.limit) || 10;
    const filter = { $where: { sql: 'jsonb_array_length(warranty_claims) > 0', params: [] } };
    if (req.user.role !== 'admin') filter.sellerId = req.user._id;
    const sales = await Sale.find(filter)
      .sortRaw("(warranty_claims->0->>'createdAt')::timestamptz DESC NULLS LAST")
      .limit(limit)
      .lean();
    
    const claims = [];
    sales.forEach(sale => {
      (sale.warrantyClaims || []).forEach((claim, idx) => {
        claims.push({
          id: `${sale._id}-warranty-${idx}`,
          saleId: sale._id,
          invoiceNumber: sale.invoiceNumber,
          customerName: sale.customerName,
          items: claim.items,
          totalWarrantyQty: claim.totalWarrantyQty,
          claimedBy: claim.claimedBy,
          claimedByName: claim.claimedByName,
          claimedByRole: claim.claimedByRole,
          reason: claim.reason,
          createdAt: claim.createdAt || sale.updatedAt,
          ts: new Date(claim.createdAt || sale.updatedAt).getTime()
        });
      });
    });
    
    claims.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return res.json(claims.slice(0, limit));
  } catch (e) {
    console.error('Error fetching recent warranty claims:', e);
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Admin product list uses this tenant-scoped view to show open warranty cases.
exports.getPendingWarrantyClaims = async (req, res) => {
  try {
    const sales = await Sale.find({
      $where: {
        sql: "EXISTS (SELECT 1 FROM jsonb_array_elements(warranty_claims) AS claim WHERE claim->>'status' = 'pending')",
        params: []
      }
    })
      .select('_id invoiceNumber customerName warrantyClaims')
      .lean();
    const claims = [];
    for (const sale of sales) {
      (sale.warrantyClaims || []).forEach((claim, claimIndex) => {
        if (claim.status !== 'pending') return;
        (claim.items || []).forEach(item => {
          claims.push({
            id: `${sale._id}-warranty-${claimIndex}`,
            saleId: sale._id,
            invoiceNumber: sale.invoiceNumber,
            customerName: sale.customerName,
            productId: item.productId,
            SKU: item.SKU,
            productName: item.productName,
            quantity: item.quantity,
            expectedPickupAt: claim.expectedPickupAt,
            fulfillmentMethod: claim.fulfillmentMethod || 'wait-company',
            customerFulfilled: Boolean(claim.customerFulfilled),
            externalShopName: claim.externalShopName || '',
            createdAt: claim.createdAt
          });
        });
      });
    }
    return res.json(claims);
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Could not load pending warranty claims' });
  }
};

// Delete all sales for a specific seller (admin only)
exports.deleteSale = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
    await AccountingService.reverseSaleAccounting(sale);
    await Sale.deleteOne({ _id: sale._id });
    return res.json({ success: true, message: 'Sale deleted and accounting entries reversed' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Failed to delete sale' });
  }
};

exports.deleteSalesBySeller = async (req, res) => {
  try {
    const { sellerId } = req.params;
    
    if (!sellerId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Seller ID is required' 
      });
    }
    
    const sales = await Sale.find({ sellerId });
    for (const sale of sales) await AccountingService.reverseSaleAccounting(sale);

    // Reverse postings before deleting the operational sale records.
    const result = await Sale.deleteMany({ sellerId });
    
    res.json({ 
      success: true,
      message: `Deleted ${result.deletedCount} sales records for seller`,
      deletedCount: result.deletedCount 
    });
  } catch (error) {
    console.error('Error deleting sales by seller:', error);
    res.status(500).json({ 
      success: false, 
      message: error.message || 'Failed to delete sales records' 
    });
  }
};

// Delete all refunds for a specific seller (admin only)
exports.deleteRefundsBySeller = async (req, res) => {
  try {
    const { sellerId } = req.params;
    
    if (!sellerId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Seller ID is required' 
      });
    }
    
    // Find all sales for this seller to access their refunds
    const sales = await Sale.find({ sellerId });
    
    let totalRefundsDeleted = 0;
    
    // Remove all refunds from each sale
    for (const sale of sales) {
      if (sale.refunds && sale.refunds.length > 0) {
        const refundCount = sale.refunds.length;
        const refundAmount = sale.refunds.reduce((sum, refund) => sum + (Number(refund.totalRefundAmount) || 0), 0);
        const refundedQuantity = sale.refunds.reduce((sum, refund) => sum + (Number(refund.totalRefundQty) || 0), 0);
        await AccountingService.reverseSaleAccounting(sale);
        sale.accountingBaseAmount = Number(sale.accountingBaseAmount ?? ((Number(sale.netAmount) || 0) + refundAmount));
        sale.netAmount = sale.accountingBaseAmount;
        sale.totalQuantity = (Number(sale.totalQuantity) || 0) + refundedQuantity;
        sale.refunds = [];
        sale.accountingRevision = (Number(sale.accountingRevision) || 0) + 1;
        await sale.save();
        const revision = sale.accountingRevision;
        await AccountingService.recordSale(sale, null, {
          revenueKey: `sale:${sale._id}:revenue:r${revision}`,
          cogsKey: `sale:${sale._id}:cogs:r${revision}`
        });
        if (sale.paidAmount > 0) {
          await AccountingService.recordCustomerPayment({
            _id: sale._id, amount: sale.paidAmount, paymentMethod: sale.paymentMethod,
            note: `Updated payment for Sale #${String(sale._id).slice(-6)}`, receivedBy: sale.sellerId
          }, null, { referenceType: 'SalePayment', idempotencyKey: `sale:${sale._id}:payment:r${revision}` });
        }
        totalRefundsDeleted += refundCount;
      }
    }
    
    res.json({ 
      success: true,
      message: `Deleted ${totalRefundsDeleted} refund records for seller`,
      deletedCount: totalRefundsDeleted 
    });
  } catch (error) {
    console.error('Error deleting refunds by seller:', error);
    res.status(500).json({ 
      success: false, 
      message: error.message || 'Failed to delete refund records' 
    });
  }
};

// Get all refunds for a specific seller
exports.getRefundsBySeller = async (req, res) => {
  try {
    const sellerId = req.user.role === 'admin' ? req.query.sellerId : req.user._id;
    
    if (!sellerId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Seller ID is required' 
      });
    }
    
    // Find all sales for this seller
    const sales = await Sale.find({ sellerId }).sort({ createdAt: -1 });
    
    const allRefunds = [];
    
    // Extract all refunds from sales
    for (const sale of sales) {
      if (sale.refunds && sale.refunds.length > 0) {
        // Add sale info to each refund
        sale.refunds.forEach(refund => {
          allRefunds.push({
            ...refund,
            saleId: sale._id,
            saleDate: sale.createdAt,
            customerName: sale.customerName,
            customerEmail: sale.customerEmail,
            totalAmount: sale.totalAmount
          });
        });
      }
    }
    
    // Sort refunds by date
    allRefunds.sort((a, b) => new Date(b.refundDate) - new Date(a.refundDate));
    
    res.json({ 
      success: true,
      refunds: allRefunds,
      count: allRefunds.length 
    });
  } catch (error) {
    console.error('Error fetching refunds by seller:', error);
    res.status(500).json({ 
      success: false, 
      message: error.message || 'Failed to fetch refund records' 
    });
  }
};
