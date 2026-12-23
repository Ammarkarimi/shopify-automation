import { WhatsAppError } from './client.js';
import { buildMessage } from './templates.js';

const REFERENCE = 'order-router:';

// The message a delivery report is about; it can arrive before WhatsApp has answered our request.
export function findReported(repo, { id, biz_opaque_callback_data: reference }) {
  const known = repo.getWhatsAppMessageByWamid(id);
  if (known || !reference?.startsWith(REFERENCE)) return known;
  const message = repo.getWhatsAppMessage(Number(reference.slice(REFERENCE.length)));
  return message && !message.wamid ? message : undefined;
}

/** Sends our three kinds of message on WhatsApp and records each one, so its delivery can be followed. */
export function createWhatsAppChannel({ client, repo }) {
  async function send(kind, supplier, data, about, reason) {
    if (!client.configured) throw new WhatsAppError('WhatsApp is not connected yet. See "WhatsApp" in the README.');
    if (!supplier.phone) throw new WhatsAppError(`${supplier.name} has no WhatsApp number. Add it on their supplier page.`);
    const { text, ...message } = buildMessage(kind, data, reason);
    const { id } = repo.addWhatsAppMessage({ direction: 'out', kind, supplier_id: supplier.id, ...about, status: 'sending', body: text });
    try {
      const sent = await client.sendTemplate({ to: supplier.phone, ...message, reference: `${REFERENCE}${id}` });
      repo.updateWhatsAppMessage(id, { wamid: sent.id, wa_id: sent.waId || supplier.phone.slice(1), user_id: sent.userId });
      // A delivery report may have been faster than this answer.
      if (repo.getWhatsAppMessage(id).status === 'sending') repo.updateWhatsAppMessage(id, { status: 'accepted' });
    } catch (err) {
      repo.updateWhatsAppMessage(id, { status: 'failed', error: err.message });
      throw err;
    }
  }

  const orderOf = (po) => repo.getSupplierOrder(po.id).order_id;
  return {
    sendQuoteRequest: (supplier, request) =>
      send('quote_request', supplier, request, { quote_id: request.id, order_id: repo.getQuote(request.id).order_id }),
    sendPurchaseOrder: (supplier, po) => send('purchase_order', supplier, po, { supplier_order_id: po.id, order_id: orderOf(po) }),
    sendCancellation: (supplier, po, reason) =>
      send('cancellation', supplier, po, { supplier_order_id: po.id, order_id: orderOf(po) }, reason),
  };
}
