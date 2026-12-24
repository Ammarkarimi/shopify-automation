import { findReported, parseReference } from './channel.js';
import { describeError, publicText } from './client.js';

// Reports can arrive out of order, so a message only ever moves forward. A failure reported after
// it was delivered (to another of their devices) does not count.
const PROGRESS = { sending: 0, accepted: 1, sent: 2, failed: 3, delivered: 4, read: 5 };
const REPLY_EVERY = 12 * 3_600_000;
const WHICH_ORDER =
  'Thank you for your message. We could not tell which order it is about, so nobody has received it. ' +
  'Please press and hold the order message, choose Reply, and send it again. You can also use the button under the order.';

/**
 * Handles what WhatsApp tells us: whether our messages arrived, and what suppliers write back.
 * All stores share one number, so first find the store. Never guess: a message shown to the wrong
 * store would leak one customer's business to another.
 */
export function createWhatsAppInbox({ accounts, tenants, client, config, logger }) {
  const repliedAt = new Map();

  function storeOfReport({ id, biz_opaque_callback_data: reference }) {
    const parsed = parseReference(reference);
    return parsed ? accounts.byKey(parsed.key)?.id : accounts.accountIdForWhatsApp(id);
  }

  function storesOfMessage(message) {
    const quotedId = message.context?.id || message.reaction?.message_id;
    const quoted = quotedId && accounts.accountIdForWhatsApp(quotedId);
    if (quoted) return [quoted];
    const from = digits(message.from);
    const writing = accounts.accountIdsWritingTo({ waId: from, userId: message.from_user_id });
    if (writing.length || !from) return writing;
    // A supplier who writes before we ever wrote to them.
    return accounts.idsWithStore().filter((id) => tenants.get(id).repo.findSupplierByPhone(`+${from}`));
  }

  function onReport(report) {
    const id = storeOfReport(report);
    if (!id) return null;
    // Learn how to recognise this person's answers, also when they hide their number.
    accounts.rememberWhatsApp(id, { wamid: report.id, waId: digits(report.recipient_id), userId: report.recipient_user_id });
    return onStatus(tenants.get(id), report);
  }

  function onReply(message, contacts) {
    const stores = storesOfMessage(message);
    if (stores.length === 1) return onMessage(tenants.get(stores[0]), message, contacts);
    const to = digits(message.from);
    if (!to || message.reaction || Date.now() - (repliedAt.get(to) ?? 0) < REPLY_EVERY) return null;
    repliedAt.set(to, Date.now());
    logger.info(`WhatsApp: asked someone which order their message is about (${stores.length} possible stores).`);
    return client.sendText({ to, text: WHICH_ORDER });
  }

  // Returns a promise when there is follow-up work, such as sending the message again.
  function onStatus({ repo, service }, report) {
    const message = findReported(repo, report);
    if (!message || message.direction !== 'out') return null;
    if (!(PROGRESS[report.status] > PROGRESS[message.status])) return null;
    const cause = report.status === 'failed' ? describeError(report.errors?.[0]) : null;
    const error = cause && publicText(report.errors?.[0]?.code, cause);
    if (cause !== error) logger.error(`WhatsApp message not delivered: ${cause}`);
    repo.updateWhatsAppMessage(message.id, {
      wamid: report.id,
      status: report.status,
      error,
      ...(report.recipient_user_id && { user_id: report.recipient_user_id }),
    });
    return error ? service.messageUndelivered(message.id, error) : null;
  }

  function onMessage({ repo, service }, message, contacts = []) {
    const body = messageText(message);
    if (!body) return null;
    const from = digits(message.from);
    const userId = message.from_user_id || null;

    // People who hide their number are only known by their user id, so never rely on the number alone.
    const quotedId = message.context?.id || message.reaction?.message_id;
    const quoted = quotedId ? repo.getWhatsAppMessageByWamid(quotedId) : undefined;
    const about = quoted?.order_id ? quoted : repo.lastWhatsAppMessageTo({ waId: from, userId });
    const supplier = about ? repo.getSupplier(about.supplier_id) : from && repo.findSupplierByPhone(`+${from}`);
    const openElsewhere = supplier && repo.openOrderIdsForSupplier(supplier.id).some((id) => id !== about?.order_id);

    const saved = repo.addWhatsAppMessage({
      wamid: message.id,
      direction: 'in',
      kind: message.type,
      supplier_id: supplier?.id,
      order_id: about?.order_id,
      quote_id: about?.quote_id,
      supplier_order_id: about?.supplier_order_id,
      status: 'received',
      unsure: about && about !== quoted && openElsewhere ? 1 : 0,
      wa_id: from,
      user_id: userId,
      sender: supplier ? null : [contacts.find((c) => c.wa_id === from)?.profile?.name, from && `+${from}`].filter(Boolean).join(', '),
      body: body.slice(0, 4000),
    });
    // null: WhatsApp delivered the same message twice.
    return saved && service.supplierWrote(saved.id);
  }

  /** Records everything in a webhook payload at once; returns the follow-up work still running. */
  return function receive(payload) {
    const work = [];
    for (const { field, value } of (payload.entry || []).flatMap((entry) => entry.changes || [])) {
      if (field !== 'messages' || value?.metadata?.phone_number_id !== config.whatsapp.phoneNumberId) continue;
      for (const report of value.statuses || []) work.push(onReport(report));
      for (const message of value.messages || []) work.push(onReply(message, value.contacts));
    }
    logger.debug(`WhatsApp webhook: ${work.length} update(s).`);
    return work.filter(Boolean);
  };
}

const digits = (number) => (number ? String(number).replace(/\D/g, '') : null);
const MEDIA = { image: 'photo', video: 'video', audio: 'voice message', document: 'file', sticker: 'sticker' };

function messageText(message) {
  const { type } = message;
  if (type === 'text') return message.text?.body;
  if (type === 'button') return message.button?.text;
  if (type === 'interactive') return (message.interactive?.button_reply || message.interactive?.list_reply)?.title;
  if (type === 'reaction') return message.reaction?.emoji;
  if (type === 'system') return message.system?.body;
  if (type === 'edit') return `[changed an earlier message to] ${messageText(message.edit?.message || {}) || '?'}`;
  if (type === 'revoke') return '[deleted an earlier message]';
  // WhatsApp says that a message was edited, but not what it says now. For a price that matters.
  if (message.unsupported?.type === 'edit') return '[edited an earlier message; ask them what it says now]';
  if (MEDIA[type]) return `[${MEDIA[type]}] ${message[type]?.caption || message[type]?.filename || ''}`.trim();
  return `[${type === 'unsupported' ? 'something WhatsApp cannot pass on' : type}]`;
}
