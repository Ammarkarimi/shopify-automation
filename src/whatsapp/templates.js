// WhatsApp only lets a business write first with a message whose wording Meta has approved.
// These are ours; `npm run setup-whatsapp` submits them. {{1}}, {{2}}… are filled in per message.

export const LANGUAGE = 'en';
const BODY_LIMIT = 1024;

export const TEMPLATES = {
  quote_request: {
    name: 'supplier_price_request',
    body: [
      'Hello {{1}},',
      '{{2}} has a new order and needs your price. The reference is {{3}}.',
      'Products: {{4}}',
      'Deliver to: {{5}}',
      'Please tap the button below to enter your price in {{6}}, your shipping cost and the delivery time. Please answer {{7}}.',
      'This is only a price request, so please do not ship anything yet.',
    ].join('\n\n'),
    example: [
      'Wang Trading',
      'Mug & Co.',
      '1048-Q31',
      '2 x W-88 Ceramic Mug (Black)',
      '742 Evergreen Terrace, Austin, TX, 78701',
      'USD',
      'by 24 Dec, 10:00 UTC',
    ],
    button: 'Enter your price',
  },
  purchase_order: {
    name: 'supplier_purchase_order',
    body: [
      'Hello {{1}},',
      '{{2}} has chosen you for an order. Please ship it directly to the customer. The reference is {{3}}.',
      'Products: {{4}}',
      'Ship to: {{5}}',
      'Agreed cost: {{6}}',
      'Note from the customer: {{7}}',
      'Please tap the button below to accept the order. Once it has shipped, use the same button to add the tracking number.',
    ].join('\n\n'),
    example: [
      'Wang Trading',
      'Mug & Co.',
      '1048-8',
      '2 x W-88 Ceramic Mug (Black)',
      'Sam Miller, 742 Evergreen Terrace, Austin, TX, 78701, Phone: +1 512 555 0142',
      '10.70 USD (products 7.20, shipping 3.50)',
      'none',
    ],
    button: 'Open the order',
  },
  cancellation: {
    name: 'supplier_order_cancelled',
    body: [
      'Hello {{1}},',
      '{{2}} has cancelled order {{3}}. Please do not ship it.',
      'Products: {{4}}',
      'Reason: {{5}}',
      'If you have already shipped this order, please reply to this message as soon as possible.',
    ].join('\n\n'),
    example: ['Wang Trading', 'Mug & Co.', '1048-8', '2 x W-88 Ceramic Mug (Black)', 'the customer cancelled the order'],
    button: 'Open the order',
  },
};

// WhatsApp refuses values with line breaks, tabs or long runs of spaces.
const oneLine = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const cut = (text, max) =>
  text.length <= max
    ? text
    : `${text
        .slice(0, max - 1)
        .replace(/[\uD800-\uDBFF]$/, '')
        .trimEnd()}…`;

function address(a) {
  const parts = [a.name, a.company, a.address1, a.address2, a.city, a.province, a.zip, a.country, a.phone && `Phone: ${a.phone}`];
  return cut(parts.map(oneLine).filter(Boolean).join(', '), 250) || 'see the button below';
}

// As many whole products as fit, then how many are left. A supplier must never think a cut-off list is complete.
function products(items, max) {
  const lines = items.map((i) =>
    cut(oneLine(`${i.quantity} x ${i.supplier_sku} ${i.title}${i.variant_title ? ` (${i.variant_title})` : ''}`), 110),
  );
  const more = (n) => `${n} MORE, tap the button below to see all`;
  for (let shown = lines.length; shown > 0; shown--) {
    const left = lines.length - shown;
    const text = [...lines.slice(0, shown), ...(left ? [`and ${more(left)}`] : [])].join('; ');
    if (text.length <= max) return text;
  }
  return `${lines.length} products, tap the button below to see them`;
}

function deadline(isoTime) {
  if (!isoTime) return 'as soon as you can';
  const [, month, day] = isoTime.slice(0, 10).split('-').map(Number);
  const name = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month - 1];
  return `by ${day} ${name}, ${isoTime.slice(11, 16)} UTC`;
}

function valuesFor(kind, data, reason) {
  const start = [cut(oneLine(data.supplier.name), 60), cut(oneLine(data.store.name), 60), cut(oneLine(data.reference), 40), null];
  if (kind === 'quote_request') {
    return [...start, address(data.deliver_to), oneLine(data.currency) || 'our store currency', deadline(data.reply_by)];
  }
  if (kind === 'purchase_order') {
    const currency = data.currency ? ` ${data.currency}` : '';
    const cost = `${data.total_cost.toFixed(2)}${currency} (products ${data.items_cost.toFixed(2)}, shipping ${data.shipping_cost.toFixed(2)})`;
    return [...start, address(data.ship_to), cost, cut(oneLine(data.note), 100) || 'none'];
  }
  return [...start, cut(oneLine(reason), 100) || 'not given'];
}

const PRODUCTS = 3; // filled in last, with the room that is left
const fill = (body, values) => body.replace(/\{\{(\d+)\}\}/g, (_, n) => values[n - 1]);

/**
 * @param {'quote_request'|'purchase_order'|'cancellation'} kind
 * @param {object} data  as built by buildQuoteRequest / buildPurchaseOrder
 * @returns {{template: string, values: string[], code: string, text: string}}
 *   code completes the button's link (see SHORT_LINK); text is the message as the supplier reads it
 */
export function buildMessage(kind, data, reason) {
  const { name, body } = TEMPLATES[kind];
  const values = valuesFor(kind, data, reason);
  const used = fill(
    body,
    values.map((value) => value ?? ''),
  ).length;
  values[PRODUCTS] = products(data.items, BODY_LIMIT - used);
  return { template: name, values, code: shortCode(data.quote_url || data.portal_url), text: fill(body, values) };
}

// Button links may only vary at the end and are safest without special characters, so they use
// short codes: <store>-q31-<token> is price request 31 of that store, <store>-o8-<token> is purchase order 8.
const PAGES = { q: 'quotes', o: 'orders' };

function shortCode(url) {
  const [, store, page, id, token] = /\/store\/([a-z0-9]+)\/supplier\/(quotes|orders)\/(\d+)\?token=([0-9a-f]+)$/.exec(url);
  return `${store}-${page[0]}${id}-${token}`;
}

export function pageForCode(code) {
  const match = /^([a-z0-9]+)-([qo])(\d+)-([0-9a-f]+)$/.exec(code);
  return match && `/store/${match[1]}/supplier/${PAGES[match[2]]}/${match[3]}?token=${match[4]}`;
}

// The definitions as Meta's Message Templates API takes them.
export function templateDefinitions(publicUrl) {
  return Object.values(TEMPLATES).map(({ name, body, example, button }) => ({
    name,
    language: LANGUAGE,
    category: 'UTILITY',
    components: [
      { type: 'BODY', text: body, example: { body_text: [example] } },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'URL', text: button, url: `${publicUrl}/s/{{1}}`, example: [`abc123-${name.includes('price') ? 'q31' : 'o8'}-0a1b2c3d`] },
        ],
      },
    ],
  }));
}
