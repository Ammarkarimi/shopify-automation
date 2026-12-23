import { chatLink } from '../whatsapp/phone.js';
import { html } from './html.js';

const STATE = {
  sending: 'being sent',
  accepted: 'sent, not delivered yet',
  sent: 'sent, not delivered yet',
  delivered: 'delivered',
  read: 'read',
  failed: 'not delivered',
};

const KIND = { quote_request: 'Price request', purchase_order: 'Order', cancellation: 'Cancellation' };

const time = (message) => String(message.created_at).slice(0, 16);

// "WhatsApp: read." for the last message sent, or nothing. `messages` are newest first.
export function deliveryState(messages) {
  const last = messages.find((m) => m.direction === 'out');
  return last ? `WhatsApp: ${STATE[last.status]}.` : '';
}

// What the supplier wrote back, as an extra table row under the one it belongs to.
export function repliesRow(messages, name, columns) {
  const replies = messages.filter((m) => m.direction === 'in').reverse();
  if (replies.length === 0) return '';
  return html`<tr class="replies">
    <td colspan="${columns}">
      ${replies.map(
        (m) =>
          html`<div>
            <span class="muted">${name} wrote on WhatsApp, ${time(m)} UTC:</span> <strong class="message">${m.body}</strong>
            ${m.unsure ? html`<span class="muted">(may be about another order)</span>` : ''}
          </div>`,
      )}
    </td>
  </tr>`;
}

export const chatButton = (phone, text, label = 'Send on WhatsApp') =>
  phone ? html`<a class="button" href="${chatLink(phone, text)}" target="_blank" rel="noreferrer">${label}</a>` : '';

export function messageTable(messages, { showSupplier = false } = {}) {
  return html`<table>
    <tr>
      <th>Time (UTC)</th>
      <th>From</th>
      <th>Message</th>
      <th>Order</th>
    </tr>
    ${messages.map(
      (m) =>
        html`<tr>
          <td class="muted nowrap">${time(m)}</td>
          <td>
            ${m.direction === 'out'
              ? 'You'
              : showSupplier && m.supplier_id
                ? html`<a href="/admin/suppliers/${m.supplier_id}">${m.supplier_name}</a>`
                : m.supplier_name || m.sender || 'unknown'}
          </td>
          <td>
            ${m.direction === 'in'
              ? html`<span class="message">${m.body}</span>`
              : html`<details>
                  <summary>${KIND[m.kind]} <span class="muted">${STATE[m.status]}</span></summary>
                  <p class="message">${m.body}</p>
                </details>`}
            ${m.error ? html`<span class="muted">${m.error}</span>` : ''}
          </td>
          <td>${m.order_id ? html`<a href="/admin/orders/${m.order_id}">${m.order_name}</a>${m.unsure ? ' ?' : ''}` : ''}</td>
        </tr>`,
    )}
  </table>`;
}
