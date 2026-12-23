import { createHmac } from 'node:crypto';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createDispatcher } from '../src/dispatch/index.js';
import { createOrderService } from '../src/orders.js';
import { createRepo } from '../src/repo.js';
import { signShopifyWebhook } from '../src/shopify/webhooks.js';
import { createWhatsAppChannel } from '../src/whatsapp/channel.js';
import { createWhatsAppClient } from '../src/whatsapp/client.js';
import { TEMPLATES } from '../src/whatsapp/templates.js';

export const WEBHOOK_SECRET = 'test-webhook-secret';
export const ADMIN_AUTH = `Basic ${Buffer.from('admin:pw').toString('base64')}`;

// With `graph` (see fakeGraph) messages go through the real dispatcher and WhatsApp client.
export function makeHarness(env = {}, { graph } = {}) {
  const config = loadConfig({
    APP_SECRET: 'test-app-secret-0123456789',
    SHOPIFY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ADMIN_PASSWORD: 'pw',
    PUBLIC_URL: 'https://router.example.com',
    MAX_DISPATCH_ATTEMPTS: '2',
    ...env,
  });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const repo = createRepo(openDatabase(':memory:'));

  const asked = [];
  const mails = [];
  const sent = [];
  const cancelled = [];
  const failing = new Set();
  const mailer = { sendMail: async (mail) => mails.push(mail) };
  const fakeDispatcher = {
    async sendQuoteRequest(supplier, request) {
      if (failing.has(supplier.id)) throw new Error('supplier endpoint down');
      asked.push({ supplier, request });
    },
    async sendPurchaseOrder(supplier, po) {
      if (failing.has(supplier.id)) throw new Error('supplier endpoint down');
      sent.push({ supplier, po });
    },
    async sendCancellation(supplier, po, reason) {
      cancelled.push({ supplier, po, reason });
    },
  };

  const fulfillments = [];
  const shopify = {
    configured: true,
    fail: false,
    async createFulfillment(input) {
      if (shopify.fail) throw new Error('Shopify is down');
      fulfillments.push(input);
      return { fulfillmentId: `gid://shopify/Fulfillment/${fulfillments.length}`, alreadyFulfilled: false };
    },
  };

  const whatsapp = graph && createWhatsAppChannel({ client: createWhatsAppClient(config.whatsapp, { fetchImpl: graph.fetch }), repo });
  const dispatcher = graph ? createDispatcher({ mailer, from: 'shop@example.com', whatsapp }) : fakeDispatcher;
  const service = createOrderService({ repo, shopify, dispatcher, mailer, config, logger });
  const app = createApp({ repo, service, shopify, config, logger });
  return { config, repo, service, app, asked, mails, sent, cancelled, failing, fulfillments, shopify };
}

export async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

let nextId = 1000;
export function shopifyOrder({ lines, country = 'US', financial_status = 'paid', id = nextId++ } = {}) {
  return {
    id,
    name: `#${id}`,
    email: 'buyer@example.com',
    currency: 'USD',
    financial_status,
    total_price: '50.00',
    shipping_address: {
      first_name: 'Ada',
      last_name: 'Buyer',
      address1: '1 Main St',
      city: 'Town',
      zip: '111',
      country: 'X',
      country_code: country,
    },
    line_items: lines.map(([sku, quantity], i) => ({ id: id * 100 + i, sku, title: `Product ${sku}`, quantity, price: '20.00' })),
  };
}

export function postWebhook(base, payload, { topic = 'orders/paid', webhookId = `wh-${Math.random()}`, secret = WEBHOOK_SECRET } = {}) {
  const body = JSON.stringify(payload);
  return fetch(`${base}/webhooks/shopify`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': topic,
      'X-Shopify-Webhook-Id': webhookId,
      'X-Shopify-Hmac-Sha256': signShopifyWebhook(body, secret),
    },
    body,
  });
}

// Wait until background work started by a webhook has settled.
export async function eventually(check, { timeout = 2000 } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      return check();
    } catch (err) {
      if (Date.now() - start > timeout) throw err;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

export const WHATSAPP_ENV = {
  WHATSAPP_ACCESS_TOKEN: 'EAA-token',
  WHATSAPP_PHONE_NUMBER_ID: '1065',
  WHATSAPP_BUSINESS_ACCOUNT_ID: '1022',
  WHATSAPP_APP_ID: '777',
  WHATSAPP_APP_SECRET: 'app-secret',
};

/**
 * Stands in for graph.facebook.com and enforces the documented rules for template messages.
 * Set `error` to refuse messages; `beforeAnswer` runs before a message is confirmed.
 */
export function fakeGraph() {
  const graph = { sent: [], calls: [], error: null, beforeAnswer: null, routes: {} };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const refuse = (code, message, details) => reply({ error: { message: `(#${code}) ${message}`, code, error_data: { details } } }, 400);

  graph.fetch = async (url, { method, headers, body }) => {
    const { host, pathname, searchParams } = new URL(url);
    if (host !== 'graph.facebook.com') throw new Error(`unexpected request to ${host}`);
    const path = pathname.replace(/^\/v27\.0\//, '');
    const data = body && JSON.parse(body);
    graph.calls.push({ method, path, token: headers.Authorization.replace('Bearer ', ''), query: Object.fromEntries(searchParams), data });
    const route = graph.routes[`${method} ${path}`];
    if (route) return reply(...[await route(data)].flat());
    if (`${method} ${path}` !== 'POST 1065/messages') return refuse(100, `Unknown path ${method} ${path}`);

    if (graph.error) return refuse(graph.error.code, graph.error.message, graph.error.details);
    const template = Object.values(TEMPLATES).find((t) => t.name === data.template.name);
    if (!template || data.template.language.code !== 'en') return refuse(132001, 'Template name does not exist in the translation');
    const values = data.template.components[0].parameters.map((p) => p.text);
    const expected = new Set(template.body.match(/\{\{\d+\}\}/g)).size;
    if (values.length !== expected) return refuse(132000, 'Number of parameters does not match the expected number of params');
    for (const value of [...values, data.template.components[1].parameters[0].text]) {
      if (typeof value !== 'string' || value.trim() === '') return refuse(131008, 'Required parameter is missing');
      if (/[\n\t]| {5,}/.test(value)) {
        return refuse(100, 'Param text cannot have new-line/tab characters or more than 4 consecutive spaces');
      }
    }
    const text = template.body.replace(/\{\{(\d+)\}\}/g, (_, n) => values[n - 1]);
    if (text.length > 1024) return refuse(132005, 'Translated text too long');
    if (!/^\+[1-9]\d{7,14}$/.test(data.to)) return refuse(131009, 'Parameter value is not valid');

    const id = `wamid.${graph.sent.length + 1}`;
    const code = data.template.components[1].parameters[0].text;
    graph.sent.push({ id, to: data.to, name: data.template.name, values, text, code, reference: data.biz_opaque_callback_data });
    await graph.beforeAnswer?.(graph.sent.at(-1));
    return reply({ messaging_product: 'whatsapp', contacts: [{ input: data.to, wa_id: data.to.slice(1) }], messages: [{ id }] });
  };
  return graph;
}

// Delivers a WhatsApp webhook the way Meta does. `value` holds `statuses` and/or `messages`.
export function postWhatsApp(base, value, { secret = WHATSAPP_ENV.WHATSAPP_APP_SECRET, phoneNumberId = '1065' } = {}) {
  const metadata = { display_phone_number: '15550783881', phone_number_id: phoneNumberId };
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: '1022', changes: [{ value: { messaging_product: 'whatsapp', metadata, ...value }, field: 'messages' }] }],
  });
  return fetch(`${base}/webhooks/whatsapp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    },
    body,
  });
}
