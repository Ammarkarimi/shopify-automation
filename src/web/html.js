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

const STYLE = `
  :root { --bg:#f6f7f9; --card:#fff; --text:#1d2330; --muted:#667085; --line:#e4e7ec; --accent:#2f6fed;
          --ok:#127a3e; --warn:#b54708; --bad:#b42318; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#111418; --card:#1a1f26; --text:#e8eaed; --muted:#98a2b3; --line:#2b323c; --accent:#6b9bff;
            --ok:#4cc38a; --warn:#f5a524; --bad:#ff6b5e; }
  }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:var(--bg); color:var(--text); }
  header { background:var(--card); border-bottom:1px solid var(--line); padding:12px 16px; display:flex; gap:20px; align-items:center; flex-wrap:wrap; }
  header strong { font-size:16px; }
  header a { color:var(--muted); text-decoration:none; }
  header a.active, header a:hover { color:var(--text); }
  main { max-width:1200px; margin:0 auto; padding:20px 16px 60px; }
  h1 { font-size:22px; margin:0 0 16px; } h2 { font-size:16px; margin:28px 0 10px; }
  a { color:var(--accent); }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin-bottom:16px; overflow-x:auto; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:12px; margin-bottom:16px; }
  .stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
  .stat .label { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .stat .value { font-size:22px; font-weight:600; font-variant-numeric:tabular-nums; }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:500; font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; }
  .muted { color:var(--muted); }
  .nowrap { white-space:nowrap; }
  .badge { display:inline-block; padding:1px 8px; border-radius:999px; font-size:12px; border:1px solid var(--line); white-space:nowrap; }
  .badge.ok { color:var(--ok); border-color:currentColor; } .badge.warn { color:var(--warn); border-color:currentColor; }
  .badge.bad { color:var(--bad); border-color:currentColor; }
  form.inline { display:inline; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:end; }
  label { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--muted); }
  input, select, textarea { font:inherit; padding:7px 9px; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--text); }
  textarea { width:100%; min-height:120px; font-family:ui-monospace, monospace; font-size:13px; }
  button { white-space:nowrap; font:inherit; padding:7px 14px; border-radius:6px; border:1px solid var(--accent); background:var(--accent); color:#fff; cursor:pointer; }
  button.secondary { background:transparent; color:var(--accent); }
  button.danger { background:transparent; color:var(--bad); border-color:var(--bad); }
  code { font-family:ui-monospace, monospace; font-size:12px; word-break:break-all; }
  td code { white-space:nowrap; word-break:normal; }
  tr.best td { background:color-mix(in srgb, var(--ok) 8%, transparent); }
  .picks { grid-template-columns:repeat(auto-fit, minmax(280px, 1fr)); }
  .picks p { margin:4px 0 12px; }
  .pick { border-color:var(--accent); }
  label.check { flex-direction:row; align-items:start; gap:8px; font-size:14px; color:var(--text); margin-bottom:4px; }
  a.button { display:inline-block; white-space:nowrap; padding:7px 14px; border-radius:6px; background:var(--accent); color:#fff; text-decoration:none; }
  input[name^=price_] { width:110px; }
  .message { white-space:pre-wrap; overflow-wrap:anywhere; }
  tr.replies td { background:color-mix(in srgb, var(--accent) 7%, transparent); }
  details { margin-top:8px; }
  summary { cursor:pointer; color:var(--accent); }
  details + form { margin-top:8px; }
  textarea.message { min-width:320px; min-height:260px; }
  .popout { min-width:380px; }
  .flash { padding:10px 14px; border-radius:8px; margin-bottom:16px; border:1px solid var(--line); background:var(--card); }
  .flash.error { border-color:var(--bad); color:var(--bad); }
`;

export function page({ title, nav = [], active, flash, body }) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        <style>
          ${raw(STYLE)}
        </style>
      </head>
      <body>
        ${nav.length
          ? html`<header>
              <strong>Order Router</strong>${nav.map(
                ([href, label]) => html`<a href="${href}" class="${href === active ? 'active' : ''}">${label}</a>`,
              )}
            </header>`
          : ''}
        <main>${flash ? html`<div class="flash ${flash.type === 'error' ? 'error' : ''}">${flash.message}</div>` : ''} ${body}</main>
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
