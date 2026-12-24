import { createHmac } from 'node:crypto';
import { ACCOUNT_MIGRATIONS, createAccounts } from '../src/accounts.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { signShopifyWebhook } from '../src/shopify/webhooks.js';
import { createTenants } from '../src/tenants.js';
import { createWhatsAppClient } from '../src/whatsapp/client.js';
import { TEMPLATES } from '../src/whatsapp/templates.js';

export const WEBHOOK_SECRET = 'test-webhook-secret';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** The whole platform in memory. `fetchImpl` stands in for Shopify, `graph` for WhatsApp (see fakeGraph). */
export function makePlatform(env = {}, { graph, fetchImpl, mailer, post } = {}) {
  const config = loadConfig({
    APP_SECRET: 'test-app-secret-0123456789',
    PUBLIC_URL: 'https://router.example.com',
    MAX_DISPATCH_ATTEMPTS: '2',
    ...env,
  });
  const accounts = createAccounts(openDatabase(':memory:', ACCOUNT_MIGRATIONS), { secret: config.appSecret });
  const whatsapp = createWhatsAppClient(config.whatsapp, { fetchImpl: graph?.fetch });
  const sleep = async () => {};
  const tenants = createTenants({ accounts, config, mailer, whatsapp, logger: quiet, dataDir: ':memory:', fetchImpl, sleep, post });
  const app = createApp({ accounts, tenants, mailer, whatsapp, config, logger: quiet, fetchImpl, sleep });
  return { config, accounts, tenants, app };
}

// One store that is connected to Shopify. With `graph` its messages go through the real dispatcher and WhatsApp client.
export function makeHarness(env = {}, { graph } = {}) {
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
  const { accounts, tenants, app } = makePlatform(env, { graph, mailer });
  const account = accounts.create({ storeName: 'Mug & Co.', email: 'me@example.com', passwordHash: 'x', confirmed: true });
  accounts.saveShopify(account.id, {
    shop: 'mugs.myshopify.com',
    method: 'keys',
    credentials: { clientId: 'cid', clientSecret: WEBHOOK_SECRET },
  });
  const tenant = tenants.get(account.id);
  const { repo, service, shopify, config } = tenant;
  shopify.createFulfillment = async (input) => {
    if (shopify.fail) throw new Error('Shopify is down');
    fulfillments.push(input);
    return { fulfillmentId: `gid://shopify/Fulfillment/${fulfillments.length}`, alreadyFulfilled: false };
  };
  if (!graph) Object.assign(tenant.dispatcher, fakeDispatcher);
  return {
    config,
    repo,
    service,
    app,
    accounts,
    tenants,
    account,
    asked,
    mails,
    sent,
    cancelled,
    failing,
    fulfillments,
    shopify,
    store: `/store/${account.key}`,
    login: { Cookie: `__Host-session=${accounts.startSession(account.id)}` },
    postWebhook: (base, payload, options) => postWebhook(`${base}/webhooks/shopify/${account.key}`, payload, options),
  };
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

export function postWebhook(url, payload, { topic = 'orders/paid', webhookId = `wh-${Math.random()}`, secret = WEBHOOK_SECRET } = {}) {
  const body = JSON.stringify(payload);
  return fetch(url, {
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

/**
 * Stands in for Shopify: `stores[domain] = { clientId, clientSecret, scopes }` are the stores that installed an app.
 * Keeps the webhooks and shipments we create, and hands out tokens the way Shopify documents.
 */
export function fakeShopify(stores) {
  const shopify = { stores, webhooks: [], fulfillments: [], inventory: [], tokens: new Map(), requests: [], refuseOrders: false };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  let n = 0;

  function grant(shop, extra = {}) {
    const access = `shpat_${++n}`;
    shopify.tokens.set(access, shop);
    return reply({ access_token: access, scope: stores[shop].scopes.join(','), ...extra });
  }

  function answerTokenRequest(shop, form) {
    const store = stores[shop];
    if (!store || form.get('client_id') !== store.clientId || form.get('client_secret') !== store.clientSecret) {
      return reply({ error: 'invalid_client', error_description: 'The client is not known.' }, 400);
    }
    if (form.get('grant_type') === 'client_credentials') return grant(shop, { expires_in: 86399 });
    const renewal = form.get('grant_type') === 'refresh_token';
    if (renewal ? form.get('refresh_token') !== store.refreshToken : form.get('code') !== store.code || form.get('expiring') !== '1') {
      return reply({ error: 'invalid_grant' }, 401);
    }
    store.code = null; // works once
    store.refreshToken = `shprt_${++n}`;
    return grant(shop, { expires_in: 3600, refresh_token: store.refreshToken, refresh_token_expires_in: 7776000 });
  }

  function answerGraphql(shop, { query, variables }) {
    const operation = /(?:query|mutation) (\w+)/.exec(query)[1];
    const answers = {
      Identify: () => ({
        shop: { name: shop.split('.')[0], myshopifyDomain: shop },
        currentAppInstallation: { accessScopes: stores[shop].scopes.map((handle) => ({ handle })) },
      }),
      Locations: () => ({ locations: { nodes: [{ id: 'gid://shopify/Location/7', name: 'Main warehouse' }] } }),
      Webhooks: () => ({ webhookSubscriptions: { nodes: shopify.webhooks.filter((hook) => hook.shop === shop) } }),
      Subscribe: () => {
        const { topic, webhookSubscription } = variables;
        if (shopify.refuseOrders && topic.startsWith('ORDERS_')) {
          const message = 'This app is not approved to subscribe to webhook topics containing protected customer data.';
          return { webhookSubscriptionCreate: { webhookSubscription: null, userErrors: [{ field: ['topic'], message }] } };
        }
        const hook = { id: `gid://shopify/WebhookSubscription/${++n}`, shop, topic, uri: webhookSubscription.uri };
        shopify.webhooks.push(hook);
        return { webhookSubscriptionCreate: { webhookSubscription: hook, userErrors: [] } };
      },
      Unsubscribe: () => {
        shopify.webhooks = shopify.webhooks.filter((hook) => hook.id !== variables.id);
        return { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: variables.id, userErrors: [] } };
      },
      FulfillmentOrders: () => {
        const order = stores[shop].orders?.find((o) => variables.id.endsWith(`/${o.id}`));
        const line = (l) => ({ id: `FOL-${l.id}`, remainingQuantity: l.quantity, lineItem: { id: `gid://shopify/LineItem/${l.id}` } });
        const nodes = order && [{ id: `FO-${order.id}`, status: 'OPEN', lineItems: { nodes: order.line_items.map(line) } }];
        return { order: order ? { fulfillmentOrders: { nodes } } : null };
      },
      FulfillmentCreate: () => {
        shopify.fulfillments.push({ shop, ...variables.fulfillment });
        const fulfillment = { id: `gid://shopify/Fulfillment/${++n}`, status: 'SUCCESS' };
        return { fulfillmentCreate: { fulfillment, userErrors: [] } };
      },
      VariantBySku: () => {
        const sku = JSON.parse(variables.query.slice('sku:'.length));
        return { productVariants: { nodes: [{ sku, inventoryItem: { id: `gid://shopify/InventoryItem/${sku}` } }] } };
      },
      SetQuantities: () => {
        shopify.inventory.push({ shop, ...variables.input });
        return { inventorySetQuantities: { userErrors: [] } };
      },
    };
    return reply({ data: answers[operation]() });
  }

  shopify.fetch = async (url, { headers, body }) => {
    const { host, pathname } = new URL(url);
    shopify.requests.push({ host, pathname, body });
    if (pathname === '/admin/oauth/access_token') return answerTokenRequest(host, body);
    if (!/^\/admin\/api\/\d{4}-\d\d\/graphql\.json$/.test(pathname)) return reply({ errors: 'Not Found' }, 404);
    if (shopify.tokens.get(headers['X-Shopify-Access-Token']) !== host || !stores[host]) {
      return reply({ errors: '[API] Invalid API key or access token' }, 401);
    }
    return answerGraphql(host, JSON.parse(body));
  };

  // What Shopify does when someone buys something: tells everyone who subscribed. Returns the HTTP statuses.
  shopify.deliver = (
    base,
    shop,
    topic,
    payload,
    { triggeredAt = new Date().toISOString(), publicUrl = 'https://router.example.com' } = {},
  ) =>
    Promise.all(
      shopify.webhooks
        .filter((hook) => hook.shop === shop && hook.topic === topic)
        .map(async (hook) => {
          const text = JSON.stringify(payload);
          const res = await fetch(hook.uri.replace(publicUrl, base), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Shopify-Topic': topic.toLowerCase().replace('_', '/'),
              'X-Shopify-Shop-Domain': shop,
              'X-Shopify-Webhook-Id': `wh-${++n}`,
              'X-Shopify-Triggered-At': triggeredAt,
              'X-Shopify-Hmac-Sha256': signShopifyWebhook(text, stores[shop].clientSecret),
            },
            body: text,
          });
          return res.status;
        }),
    );
  return shopify;
}

// A browser without a screen: keeps cookies, sends the Origin header, follows redirects.
export function makeBrowser(base) {
  const jar = new Map();
  async function go(path, init = {}) {
    let url = new URL(path, base);
    let options = init;
    for (let hops = 0; hops < 10; hops++) {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const res = await fetch(url, { ...options, redirect: 'manual', headers: { ...options.headers, ...(cookie && { Cookie: cookie }) } });
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split('; ');
        const [name, value] = pair.split('=');
        if (value && !attributes.includes('Expires=Thu, 01 Jan 1970 00:00:00 GMT')) jar.set(name, value);
        else jar.delete(name);
      }
      const location = res.headers.get('location');
      if (!location) return { status: res.status, url, text: await res.text(), headers: res.headers };
      url = new URL(location, url);
      if (url.origin !== new URL(base).origin) return { status: res.status, url, text: '', headers: res.headers };
      options = {};
    }
    throw new Error('too many redirects');
  }
  return {
    jar,
    get: (path) => go(path),
    post: (path, fields = {}, headers = {}) =>
      go(path, { method: 'POST', body: new URLSearchParams(fields), headers: { Origin: new URL(base).origin, ...headers } }),
  };
}
