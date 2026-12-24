import { OUR_PROBLEM, WhatsAppError, publicText } from './client.js';
import { buildMessage } from './templates.js';

const REFERENCE = /^order-router:([a-z0-9]+):(\d+)$/;

// A delivery report carries the reference we sent along: which store, and which of its messages.
export function parseReference(reference) {
  const match = REFERENCE.exec(reference || '');
  return match && { key: match[1], messageId: Number(match[2]) };
}

// The message a delivery report is about; it can arrive before WhatsApp has answered our request.
export function findReported(repo, { id, biz_opaque_callback_data: reference }) {
  const known = repo.getWhatsAppMessageByWamid(id);
  const parsed = !known && parseReference(reference);
  if (!parsed) return known;
  const message = repo.getWhatsAppMessage(parsed.messageId);
  return message && !message.wamid ? message : undefined;
}

/**
 * Sends one store's messages on WhatsApp and records each one, so its delivery can be followed.
 * `onSent` tells the platform which store a message came from, because all stores share one number.
 */
export function createWhatsAppChannel({ client, repo, storeKey, onSent, logger }) {
  async function send(kind, supplier, data, about, reason) {
    if (!client.configured) throw new WhatsAppError(OUR_PROBLEM);
    if (!supplier.phone) throw new WhatsAppError(`${supplier.name} has no WhatsApp number. Add it on their supplier page.`);
    const { text, ...message } = buildMessage(kind, data, reason);
    const { id } = repo.addWhatsAppMessage({ direction: 'out', kind, supplier_id: supplier.id, ...about, status: 'sending', body: text });
    try {
      const sent = await client.sendTemplate({ to: supplier.phone, ...message, reference: `order-router:${storeKey}:${id}` });
      const waId = sent.waId || supplier.phone.slice(1);
      onSent({ wamid: sent.id, waId, userId: sent.userId });
      repo.updateWhatsAppMessage(id, { wamid: sent.id, wa_id: waId, user_id: sent.userId });
      // A delivery report may have been faster than this answer.
      if (repo.getWhatsAppMessage(id).status === 'sending') repo.updateWhatsAppMessage(id, { status: 'accepted' });
    } catch (err) {
      const shown = publicText(err.code, err.message);
      if (shown !== err.message) logger.error(`WhatsApp message not sent: ${err.message}`);
      repo.updateWhatsAppMessage(id, { status: 'failed', error: shown });
      throw new WhatsAppError(shown, err.code);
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
