import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createOrderService } from '../src/orders.js';
import { createRepo } from '../src/repo.js';
import { signShopifyWebhook } from '../src/shopify/webhooks.js';

export const WEBHOOK_SECRET = 'test-webhook-secret';
export const ADMIN_AUTH = `Basic ${Buffer.from('admin:pw').toString('base64')}`;

export function makeHarness(env = {}) {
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
  const dispatcher = {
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

  const service = createOrderService({ repo, shopify, dispatcher, mailer: { sendMail: async (mail) => mails.push(mail) }, config, logger });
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
