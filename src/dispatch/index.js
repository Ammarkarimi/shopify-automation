import { createHmac } from 'node:crypto';
import nodemailer from 'nodemailer';
import { escapeHtml } from '../web/html.js';

export class DispatchError extends Error {}

export function createMailer(smtpUrl) {
  return smtpUrl ? nodemailer.createTransport(smtpUrl) : null;
}

/**
 * Delivers price requests and purchase orders to suppliers by their chosen method:
 *  - whatsapp: an approved WhatsApp message with a button to the supplier portal (see whatsapp/channel.js)
 *  - email:    a formatted email with a link to the supplier portal
 *  - webhook:  a signed JSON POST to the supplier's own system
 *  - manual:   nothing is sent; you contact the supplier yourself from the dashboard
 */
export function createDispatcher({ mailer, from, whatsapp, fetchImpl = globalThis.fetch }) {
  async function sendEmail(supplier, subject, text, html) {
    if (!mailer) throw new DispatchError('SMTP_URL is not configured, so email suppliers cannot be reached.');
    if (!supplier.email) throw new DispatchError(`Supplier ${supplier.name} has no email address.`);
    await mailer.sendMail({ from, to: supplier.email, subject, text, html });
  }

  async function postWebhook(supplier, event, payload) {
    if (!supplier.webhook_url) throw new DispatchError(`Supplier ${supplier.name} has no webhook URL.`);
    const body = JSON.stringify({ event, data: payload });
    let res;
    try {
      res = await fetchImpl(supplier.webhook_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Event': event,
          // Suppliers verify this with their API key to know the request came from us.
          'X-Signature-SHA256': createHmac('sha256', supplier.api_key).update(body).digest('hex'),
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new DispatchError(`Could not reach ${supplier.webhook_url}: ${err.message}`);
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      throw new DispatchError(`Supplier endpoint returned HTTP ${res.status} ${detail}`.trim());
    }
  }

  return {
    async sendQuoteRequest(supplier, request) {
      if (supplier.dispatch_method === 'manual') return;
      if (supplier.dispatch_method === 'whatsapp') return whatsapp.sendQuoteRequest(supplier, request);
      if (supplier.dispatch_method === 'webhook') return postWebhook(supplier, 'quote_request.created', request);
      return sendEmail(supplier, `Price request ${request.reference}`, quoteRequestText(request), quoteRequestHtml(request));
    },

    async sendPurchaseOrder(supplier, po) {
      if (supplier.dispatch_method === 'manual') return;
      if (supplier.dispatch_method === 'whatsapp') return whatsapp.sendPurchaseOrder(supplier, po);
      if (supplier.dispatch_method === 'webhook') return postWebhook(supplier, 'purchase_order.created', po);
      return sendEmail(supplier, `New order ${po.reference} – please ship`, purchaseOrderText(po), purchaseOrderHtml(po));
    },

    async sendCancellation(supplier, po, reason) {
      if (supplier.dispatch_method === 'manual') return;
      if (supplier.dispatch_method === 'whatsapp') return whatsapp.sendCancellation(supplier, po, reason);
      if (supplier.dispatch_method === 'webhook') return postWebhook(supplier, 'purchase_order.cancelled', { ...po, reason });
      const text = `Please CANCEL order ${po.reference} and do not ship it.\n\nReason: ${reason}\n`;
      return sendEmail(
        supplier,
        `CANCELLED: order ${po.reference} – do not ship`,
        text,
        `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`,
      );
    },
  };
}

function addressLines(a) {
  return [
    a.name,
    a.company,
    a.address1,
    a.address2,
    [a.city, a.province, a.zip].filter(Boolean).join(', '),
    a.country,
    a.phone && `Phone: ${a.phone}`,
  ].filter(Boolean);
}

const itemLines = (items) =>
  items.map((i) => `  ${i.quantity} x ${i.supplier_sku}  ${i.title}${i.variant_title ? ` (${i.variant_title})` : ''}`);

function itemTable(items) {
  const rows = items
    .map(
      (i) =>
        `<tr><td>${i.quantity}</td><td>${escapeHtml(i.supplier_sku)}</td><td>${escapeHtml(i.title)}${
          i.variant_title ? ` (${escapeHtml(i.variant_title)})` : ''
        }</td></tr>`,
    )
    .join('');
  return `<table border="1" cellpadding="6" cellspacing="0"><tr><th>Qty</th><th>Your SKU</th><th>Product</th></tr>${rows}</table>`;
}

const replyBy = (request) => (request.reply_by ? `${request.reply_by.slice(0, 16).replace('T', ' ')} UTC` : null);

// Also shown on the dashboard, to paste into WhatsApp or any other chat.
export function quoteRequestText(request) {
  const currency = request.currency ? ` in ${request.currency}` : '';
  return [
    `Hello ${request.supplier.name},`,
    '',
    `Please send us your best price${currency} for this order (reference ${request.reference}):`,
    '',
    ...itemLines(request.items),
    '',
    'Deliver to:',
    ...addressLines(request.deliver_to).map((line) => `  ${line}`),
    '',
    'Enter your price, shipping cost and delivery time here:',
    request.quote_url,
    '',
    ...(replyBy(request) ? [`Please reply by ${replyBy(request)}.`] : []),
    'This is only a price request. Please do not ship anything yet.',
  ].join('\n');
}

function quoteRequestHtml(request) {
  return `
    <p>Hello ${escapeHtml(request.supplier.name)},</p>
    <p>Please send us your best price${request.currency ? ` in ${escapeHtml(request.currency)}` : ''} for this order (reference <strong>${escapeHtml(request.reference)}</strong>):</p>
    ${itemTable(request.items)}
    <p><strong>Deliver to:</strong><br>${addressLines(request.deliver_to).map(escapeHtml).join('<br>')}</p>
    <p><a href="${escapeHtml(request.quote_url)}"><strong>Enter your price</strong></a></p>
    ${replyBy(request) ? `<p>Please reply by ${replyBy(request)}.</p>` : ''}
    <p>This is only a price request. Please do not ship anything yet.</p>`;
}

export function purchaseOrderText(po) {
  return [
    `Hello ${po.supplier.name},`,
    '',
    `Please ship the following order (reference ${po.reference}) directly to our customer.`,
    '',
    'Items:',
    ...itemLines(po.items),
    '',
    'Ship to:',
    ...addressLines(po.ship_to).map((line) => `  ${line}`),
    '',
    po.note ? `Customer note: ${po.note}\n` : '',
    `Agreed cost: ${po.total_cost.toFixed(2)} (items ${po.items_cost.toFixed(2)} + shipping ${po.shipping_cost.toFixed(2)})`,
    '',
    'Please accept the order and add the tracking number once shipped:',
    po.portal_url,
    '',
    'Thank you!',
  ].join('\n');
}

function purchaseOrderHtml(po) {
  return `
    <p>Hello ${escapeHtml(po.supplier.name)},</p>
    <p>Please ship order <strong>${escapeHtml(po.reference)}</strong> directly to our customer.</p>
    ${itemTable(po.items)}
    <p><strong>Ship to:</strong><br>${addressLines(po.ship_to).map(escapeHtml).join('<br>')}</p>
    ${po.note ? `<p><strong>Customer note:</strong> ${escapeHtml(po.note)}</p>` : ''}
    <p>Agreed cost: ${po.total_cost.toFixed(2)}</p>
    <p><a href="${escapeHtml(po.portal_url)}">Accept the order and add tracking</a></p>`;
}
