import { quoteRequestText } from '../dispatch/index.js';
import { QuoteError } from '../quotes.js';
import { badge, html, money } from './html.js';
import { chatButton, deliveryState, repliesRow } from './whatsapp.js';

const productName = (item) => `${item.title}${item.variant_title ? ` – ${item.variant_title}` : ''}`;
const days = (n) => (n === null ? '–' : `${n} day${n === 1 ? '' : 's'}`);
const times = (n) => `${n} time${n === 1 ? '' : 's'}`;

function parseNumber(value, label) {
  const raw = String(value ?? '').trim();
  if (raw === '') return null;
  // "4,20" is how much of Europe writes 4.20; "1,200" could mean either, so ask instead of guessing.
  const n = Number(/^\d+,\d{1,2}$/.test(raw) ? raw.replace(',', '.') : raw);
  if (!Number.isFinite(n)) throw new QuoteError(`${label} "${raw}" is not a number. Write it like 1200.50.`);
  return n;
}

// Answer posted by a web form (supplier portal or dashboard) -> input for service.answerQuote.
export function answerFromForm(body, request) {
  if (body.action === 'decline')
    return {
      declined: true,
      reason: String(body.reason || '')
        .trim()
        .slice(0, 500),
    };
  return {
    prices: new Map(request.items.map((i) => [i.order_item_id, parseNumber(body[`price_${i.order_item_id}`], 'Price')])),
    shippingCost: parseNumber(body.shipping_cost, 'Shipping') ?? 0,
    deliveryDays: parseNumber(body.delivery_days, 'Delivery days'),
    note:
      String(body.note || '')
        .trim()
        .slice(0, 500) || null,
  };
}

// Answer posted to the supplier API. Prices are matched by our SKU or the supplier's own.
export function answerFromApi(body, request) {
  if (body?.declined) return { declined: true, reason: body.reason ? String(body.reason).slice(0, 500) : undefined };
  if (!Array.isArray(body?.items)) throw new QuoteError('Expected {"items": [{"sku", "unit_price"}], "shipping_cost", "delivery_days"}.');
  const prices = new Map();
  for (const given of body.items) {
    const matches = request.items.filter((i) => given?.sku != null && [i.sku, i.supplier_sku].includes(String(given.sku)));
    if (matches.length === 0) throw new QuoteError(`SKU ${given?.sku} is not part of this price request.`);
    for (const item of matches) prices.set(item.order_item_id, parseNumber(given.unit_price, 'unit_price'));
  }
  return {
    prices,
    shippingCost: parseNumber(body.shipping_cost, 'shipping_cost') ?? 0,
    deliveryDays: parseNumber(body.delivery_days, 'delivery_days'),
    note: body.note ? String(body.note).slice(0, 500) : null,
  };
}

// The fields a quote consists of; the caller wraps them in a form.
export function quoteFields(request, quote) {
  return html`${request.items.length > 1 ? html`<p class="muted">Leave the price empty for a product you cannot supply.</p>` : ''}
    <table>
      <tr>
        <th class="num">Qty</th>
        <th>Product</th>
        <th>Price per unit${request.currency ? ` (${request.currency})` : ''}</th>
      </tr>
      ${request.items.map(
        (i) =>
          html`<tr>
            <td class="num">${i.quantity}</td>
            <td>${productName(i)}<br /><code class="muted">${i.supplier_sku}</code></td>
            <td>
              <input
                name="price_${i.order_item_id}"
                type="number"
                min="0.01"
                step="0.01"
                value="${i.unit_price ?? ''}"
                aria-label="Price per unit for ${productName(i)}"
                ${request.items.length === 1 ? html` required` : ''}
              />
            </td>
          </tr>`,
      )}
    </table>
    <div class="row" style="margin-top:12px">
      <label
        >Shipping, whole order<input
          name="shipping_cost"
          type="number"
          min="0"
          step="0.01"
          value="${quote.shipping_cost ?? ''}"
          placeholder="0"
      /></label>
      <label>Days to deliver<input name="delivery_days" type="number" min="0" step="1" value="${quote.delivery_days ?? ''}" /></label>
      <label style="flex:1">Note (optional)<input name="note" value="${quote.status === 'quoted' ? quote.note || '' : ''}" /></label>
    </div>`;
}

/**
 * The part of the order page where prices are compared and a supplier is chosen.
 * Once every item has a supplier it stays as a read-only record of what was quoted.
 */
export function quoteSection({ order, service, repo, config }) {
  const open = repo.unassignedItems(order.id).length > 0 && order.status !== 'cancelled';
  const { items, rows, best, usual, bestUnitPrice } = service.quotes.comparison(order.id, { all: !open });
  const several = items.length > 1;
  const answered = rows.filter((row) => ['quoted', 'declined'].includes(row.quote.status)).length;
  const canChoose = open && rows.some((row) => row.priced.length > 0);
  const waiting = open && rows.some((row) => service.quotes.isWaiting(row.quote));
  const chat = repo.listWhatsAppMessages({ orderId: order.id });
  const chatAbout = (quote) => chat.filter((message) => message.quote_id === quote.id);

  if (rows.length === 0) {
    if (!open) return '';
    const held = order.status === 'received' && order.financial_status !== 'paid' && !config.orders.processUnpaid;
    return html`<h2>Supplier prices</h2>
      <div class="card">
        ${held
          ? 'Suppliers are asked for prices as soon as Shopify marks this order as paid.'
          : html`No supplier could be asked. Check on the <a href="/admin/suppliers">suppliers page</a> that someone lists these products
              and ships to ${order.country_code || 'this country'}, then ask again. ${askButton('Ask suppliers now')}`}
      </div>`;
  }

  return html`<h2>Supplier prices</h2>
    ${open ? html`<div class="grid picks">${bestCard()} ${usualCard()}</div>` : ''}
    <div class="card">
      <p class="muted" style="margin-top:0">
        ${answered} of ${rows.length} supplier${rows.length === 1 ? '' : 's'}
        answered${waiting && canChoose ? '. You can choose now or wait for the others.' : '.'}
        ${several && canChoose ? 'Untick products to buy them from someone else.' : ''}
      </p>
      <table>
        <tr>
          <th>Supplier</th>
          <th>Price per unit</th>
          <th class="num">Shipping</th>
          <th class="num">Total</th>
          <th class="num">Delivery</th>
          <th>Bought before</th>
          <th></th>
        </tr>
        ${rows.map(quoteRow)}
      </table>
      ${open ? html`<p style="margin-bottom:0">${askButton('Ask suppliers I added since')}</p>` : ''}
    </div>`;

  function askButton(label) {
    return html`<form method="post" action="/admin/orders/${order.id}/route" class="inline">
      <button class="secondary">${label}</button>
    </form>`;
  }

  function chooseButton(row, label, secondary) {
    return html`<form method="post" action="/admin/quotes/${row.quote.id}/choose" class="inline">
      <button class="${secondary ? 'secondary' : ''}">${label}</button>
    </form>`;
  }

  function bestCard() {
    if (!best) {
      return html`<div class="stat">
        <div class="label">Best price</div>
        <p class="muted">
          ${rows.some((row) => row.priced.length) ? 'Nobody has quoted for every product yet; see each price below.' : 'No prices yet.'}
        </p>
      </div>`;
    }
    return html`<div class="stat pick">
      <div class="label">Best price</div>
      <div class="value">${best.quote.supplier_name}</div>
      <p>
        <strong>${money(best.total, order.currency)}</strong> delivered${best.quote.delivery_days === null
          ? ''
          : ` in ${days(best.quote.delivery_days)}`}
      </p>
      ${chooseButton(best, `Choose ${best.quote.supplier_name}`)}
    </div>`;
  }

  function usualCard() {
    if (!usual) {
      return html`<div class="stat">
        <div class="label">You usually buy from</div>
        <p class="muted">Nobody yet. This fills in once you have bought these products through this system.</p>
      </div>`;
    }
    const difference = usual.complete && best ? Math.round((usual.total - best.total) * 100) / 100 : null;
    return html`<div class="stat pick">
      <div class="label">You usually buy from</div>
      <div class="value">${usual.quote.supplier_name}</div>
      <p>
        Bought ${times(usual.timesBought)}.
        ${usual.complete
          ? html`<strong>${money(usual.total, order.currency)}</strong> delivered${usual === best
                ? ', also the best price'
                : `, ${money(difference)} more than the best price`}`
          : usual.priced.length
            ? 'Quoted for only some of the products.'
            : usual.quote.status === 'declined'
              ? 'Cannot supply this order.'
              : 'No price from them yet.'}
      </p>
      ${usual.complete && usual !== best ? chooseButton(usual, `Choose ${usual.quote.supplier_name}`, true) : ''}
    </div>`;
  }

  function quoteRow(row) {
    const { quote } = row;
    const won = !open && service.quotes.outcome(quote) === 'won';
    const priced = row.priced.length > 0;
    const formId = `choose-${quote.id}`;
    return html`<tr class="${open && row === best ? 'best' : ''}">
        <td>
          <strong>${quote.supplier_name}</strong>
          ${row === best ? html`<br />${badge('best_price')}` : ''}${row === usual ? html`<br />${badge('usual_supplier')}` : ''}${won
            ? html`<br />${badge('chosen')}`
            : ''}
        </td>
        ${priced
          ? html`<td>
                ${items.map((item) => priceLine(row, item, formId))}${quote.note ? html`<span class="muted">“${quote.note}”</span>` : ''}
              </td>
              <td class="num">${money(quote.shipping_cost)}</td>
              <td class="num">
                <strong>${money(row.total)}</strong>${row.complete
                  ? ''
                  : html`<br /><span class="muted">${row.priced.length} of ${items.length} products</span>`}
              </td>
              <td class="num">${days(quote.delivery_days)}</td>`
          : html`<td colspan="4">${noPrice(quote)}</td>`}
        <td>
          ${row.timesBought
            ? html`${times(row.timesBought)}<br /><span class="muted nowrap">last ${String(row.lastBoughtAt).slice(0, 10)}</span>`
            : html`<span class="muted">never</span>`}
        </td>
        <td>
          ${open && priced
            ? html`<form method="post" action="/admin/quotes/${quote.id}/choose" id="${formId}">
                ${several ? html`<input type="hidden" name="pick" value="1" />` : ''}<button class="${row === best ? '' : 'secondary'}">
                  Choose
                </button>
              </form>`
            : ''}
          ${open ? contactDetails(row) : ''}
        </td>
      </tr>
      ${repliesRow(chatAbout(quote), quote.supplier_name, 7)}`;
  }

  function priceLine(row, item, formId) {
    const line = row.lines.find((l) => l.item.id === item.id);
    const price = line?.unitPrice ?? null;
    const name = several ? `${item.quantity} × ${productName(item)}: ` : '';
    if (price === null) return html`<div class="muted">${name}not available</div>`;
    const lastPaid = repo.lastPricePaid(row.quote.supplier_id, item.sku, order.id);
    const text = html`${name}<strong>${money(price)}</strong>${several && bestUnitPrice.get(item.id) === price
      ? html` ${badge('lowest')}`
      : ''}${lastPaid === null ? '' : html` <span class="muted">last paid ${money(lastPaid)}</span>`}`;
    if (!several || !open) return html`<div>${text}</div>`;
    return html`<label class="check"
      ><input type="checkbox" name="item_id" value="${item.id}" form="${formId}" checked /><span>${text}</span></label
    >`;
  }

  function noPrice(quote) {
    if (quote.status === 'declined') return html`${badge('cannot_supply')} <span class="muted">${quote.note || ''}</span>`;
    if (quote.status === 'failed') return html`${badge('not_reached')} <span class="muted">${quote.last_error}</span>`;
    if (quote.status === 'cancelled') return html`<span class="muted">no longer asked</span>`;
    if (quote.status === 'pending' && quote.last_error) {
      return html`${badge('sending')} <span class="muted">Retrying. Last error: ${quote.last_error}</span>`;
    }
    if (!open || !service.quotes.isWaiting(quote))
      return html`${badge('no_answer')} <span class="muted">A late answer is still accepted.</span>`;
    const by = service.quotes.buildRequest(quote).reply_by;
    return html`${badge('waiting')}
      <span class="muted">
        ${quote.dispatch_method === 'manual' ? 'Send them the message, then enter their price.' : 'Asked for a price.'}
        ${deliveryState(chatAbout(quote))} ${by ? `Answer due ${by.slice(0, 16).replace('T', ' ')} UTC.` : ''}</span
      >`;
  }

  function contactDetails({ quote }) {
    const request = service.quotes.buildRequest(quote);
    const manual = quote.dispatch_method === 'manual';
    const canAskAgain = ['requested', 'failed', 'declined'].includes(quote.status) && !manual;
    const message = quoteRequestText(request);
    return html`${manual && service.quotes.isWaiting(quote) ? html`<p>${chatButton(quote.supplier_phone, message)}</p>` : ''}
      <details>
        <summary>Enter price</summary>
        <form method="post" action="/admin/quotes/${quote.id}/answer" class="popout">
          ${quoteFields(request, quote)}
          <p><button name="action" value="quote">Save price</button></p>
        </form>
        <form method="post" action="/admin/quotes/${quote.id}/answer">
          <button name="action" value="decline" class="danger">They cannot supply it</button>
        </form>
      </details>
      <details>
        <summary>Message</summary>
        <p class="muted">Copy this into any chat${quote.supplier_phone ? ', or open it in your own WhatsApp:' : ':'}</p>
        <textarea readonly rows="16" class="message">${message}</textarea>
        ${chatButton(quote.supplier_phone, message, 'Open in WhatsApp')}
      </details>
      ${canAskAgain
        ? html`<form method="post" action="/admin/quotes/${quote.id}/ask-again"><button class="secondary">Ask again</button></form>`
        : ''}`;
  }
}
