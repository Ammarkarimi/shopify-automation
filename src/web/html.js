import { BRAND } from '../brand.js';

// Tiny HTML templating: values interpolated into html`` are escaped unless wrapped in raw().

class Raw {
  constructor(value) {
    this.value = value;
  }
  toString() {
    return this.value;
  }
}

export const raw = (value) => new Raw(String(value));

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function render(value) {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof Raw) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  return escapeHtml(value);
}

export function html(strings, ...values) {
  return raw(strings.reduce((out, str, i) => out + str + (i < values.length ? render(values[i]) : ''), ''));
}

export const money = (value, currency) => `${Number(value || 0).toFixed(2)}${currency ? ` ${currency}` : ''}`;

/** The dashboard and the supplier pages. `nav` and `storeName` are for people who are logged in. */
export function page({ title, nav = [], active, flash, body, storeName }) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${title}</title>
        <link rel="icon" href="/assets/icon.svg" type="image/svg+xml" />
        <link rel="stylesheet" href="/assets/fonts.css" />
        <link rel="stylesheet" href="/assets/app.css" />
      </head>
      <body>
        ${nav.length
          ? html`<header>
              <a class="logo" href="/admin"><img src="/assets/icon.svg" alt="" width="24" height="24" />${BRAND}</a>
              <nav>
                ${nav.map(([href, label]) => html`<a href="${href}" ${href === active ? raw('aria-current="page"') : ''}>${label}</a>`)}
              </nav>
              <form method="post" action="/logout"><span>${storeName}</span><button class="secondary">Log out</button></form>
            </header>`
          : ''}
        <main>
          ${flash ? html`<div class="flash ${flash.type === 'error' ? 'error' : ''}" role="status">${flash.message}</div>` : ''} ${body}
        </main>
      </body>
    </html>`.value;
}

const STATUS_TONE = {
  fulfilled: 'ok',
  shipped: 'ok',
  accepted: 'ok',
  processing: '',
  sent: '',
  partially_fulfilled: '',
  pending: '',
  received: '',
  needs_attention: 'bad',
  awaiting_quotes: '',
  choose_supplier: 'warn',
  not_chosen_yet: 'warn',
  unassigned: 'bad',
  best_price: 'ok',
  lowest: 'ok',
  chosen: 'ok',
  cannot_supply: 'warn',
  no_answer: 'warn',
  not_reached: 'bad',
  error: 'bad',
  warning: 'warn',
  failed: 'bad',
  rejected: 'warn',
  expired: 'warn',
  rerouted: 'warn',
  cancelled: 'warn',
};

export const badge = (status) => html`<span class="badge ${STATUS_TONE[status] ?? ''}">${String(status).replace(/_/g, ' ')}</span>`;
