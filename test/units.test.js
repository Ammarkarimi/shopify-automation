import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableBySku } from '../src/inventory.js';
import { parseOfferCsv, validateOffer } from '../src/offers.js';
import { clientCredentials } from '../src/shopify/auth.js';
import { createShopifyClient } from '../src/shopify/client.js';
import { parseShopifyOrder, signShopifyWebhook, verifyShopifyWebhook } from '../src/shopify/webhooks.js';

test('webhook signatures are verified against the raw body', () => {
  const body = Buffer.from('{"id":1}');
  const hmac = signShopifyWebhook(body, 'secret');
  assert.equal(verifyShopifyWebhook(body, hmac, 'secret'), true);
  assert.equal(verifyShopifyWebhook(Buffer.from('{"id":2}'), hmac, 'secret'), false);
  assert.equal(verifyShopifyWebhook(body, hmac, 'other'), false);
  assert.equal(verifyShopifyWebhook(body, undefined, 'secret'), false);
  assert.equal(verifyShopifyWebhook(body, hmac, ''), false);
});

test('Shopify orders are parsed, skipping items that need no shipping', () => {
  const { order, items } = parseShopifyOrder({
    id: 5,
    name: '#1005',
    financial_status: 'paid',
    total_price: '30.50',
    shipping_address: { country_code: 'CA' },
    line_items: [
      { id: 1, sku: ' MUG ', title: 'Mug', quantity: 2, price: '10.00' },
      { id: 2, sku: 'GIFT', title: 'Gift card', quantity: 1, price: '5', requires_shipping: false },
      { id: 3, sku: 'CAP', title: 'Cap', quantity: 1, fulfillable_quantity: 0, price: '5' },
    ],
  });
  assert.equal(order.shopify_order_id, '5');
  assert.equal(order.country_code, 'CA');
  assert.equal(order.total_price, 30.5);
  assert.deepEqual(
    items.map((i) => [i.sku, i.quantity]),
    [['MUG', 2]],
  );
});

test('offer CSV import validates rows and accepts reordered headers', () => {
  const offers = parseOfferCsv('cost,sku,ships_to\n4.5,MUG,"us, ca"\n3,CAP,\n');
  assert.deepEqual(
    offers.map((o) => [o.sku, o.cost, o.ships_to, o.shipping_days, o.stock]),
    [
      ['MUG', 4.5, 'US CA', 7, null],
      ['CAP', 3, '*', 7, null],
    ],
  );
  assert.deepEqual(
    parseOfferCsv('MUG,M-1,2,1,5,10,*').map((o) => o.supplier_sku),
    ['M-1'],
  );
  assert.throws(() => parseOfferCsv('sku,cost\nMUG,abc'), /Row 1: cost must be a non-negative number/);
  assert.throws(() => validateOffer({ sku: 'X', cost: 1, ships_to: 'USA' }), /two-letter country codes/);
  assert.equal(validateOffer({ sku: 'X' }).cost, null, 'cost is optional: suppliers can quote per order');
});

test('inventory available = sum of active supplier stock', () => {
  const totals = availableBySku(
    [
      { sku: 'A', stock: 5, active: 1, supplier_active: 1 },
      { sku: 'A', stock: null, active: 1, supplier_active: 1 },
      { sku: 'A', stock: 50, active: 1, supplier_active: 0 },
      { sku: 'B', stock: 3, active: 0, supplier_active: 1 },
    ],
    { unknownStockQuantity: 100 },
  );
  assert.equal(totals.get('A'), 105);
  assert.equal(totals.get('B'), 0, 'SKUs with no active supplier are published as sold out');
});

const fixedToken = { token: async () => 't', refused: () => false };

function fakeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init.body instanceof URLSearchParams ? init.body : JSON.parse(init.body), headers: init.headers });
    const next = responses.shift();
    return { ok: next.status === undefined || next.status < 400, status: next.status ?? 200, json: async () => next.body };
  };
  return { calls, fetchImpl };
}

test("createFulfillment fulfils only this supplier's line items across fulfillment orders", async () => {
  const { calls, fetchImpl } = fakeFetch([
    {
      body: {
        data: {
          order: {
            fulfillmentOrders: {
              nodes: [
                {
                  id: 'FO1',
                  status: 'CLOSED',
                  lineItems: { nodes: [{ id: 'X', remainingQuantity: 0, lineItem: { id: 'gid://shopify/LineItem/11' } }] },
                },
                {
                  id: 'FO2',
                  status: 'OPEN',
                  lineItems: {
                    nodes: [
                      { id: 'FOL-a', remainingQuantity: 2, lineItem: { id: 'gid://shopify/LineItem/11' } },
                      { id: 'FOL-b', remainingQuantity: 1, lineItem: { id: 'gid://shopify/LineItem/12' } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    },
    { body: { data: { fulfillmentCreate: { fulfillment: { id: 'gid://shopify/Fulfillment/9', status: 'SUCCESS' }, userErrors: [] } } } },
  ]);
  const client = createShopifyClient({ shop: 's.myshopify.com', auth: fixedToken, apiVersion: '2026-10', fetchImpl });
  const result = await client.createFulfillment({
    shopifyOrderId: '77',
    lines: [{ shopifyLineItemId: '11', quantity: 2 }],
    tracking: { number: '1Z', company: 'UPS' },
    notifyCustomer: true,
  });
  assert.equal(result.fulfillmentId, 'gid://shopify/Fulfillment/9');
  assert.equal(calls[0].url, 'https://s.myshopify.com/admin/api/2026-10/graphql.json');
  assert.equal(calls[0].headers['X-Shopify-Access-Token'], 't');
  assert.equal(calls[0].body.variables.id, 'gid://shopify/Order/77');
  assert.deepEqual(calls[1].body.variables.fulfillment, {
    lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: 'FO2', fulfillmentOrderLineItems: [{ id: 'FOL-a', quantity: 2 }] }],
    trackingInfo: { company: 'UPS', number: '1Z' },
    notifyCustomer: true,
  });
});

test('Shopify client retries when throttled and surfaces user errors', async () => {
  const { calls, fetchImpl } = fakeFetch([
    { status: 429, body: {} },
    { body: { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] } },
    { body: { data: { inventorySetQuantities: { userErrors: [{ message: 'Location not found' }] } } } },
  ]);
  const client = createShopifyClient({
    shop: 's.myshopify.com',
    auth: fixedToken,
    apiVersion: '2026-10',
    fetchImpl,
    sleep: async () => {},
  });
  await assert.rejects(client.setAvailableQuantities('123', [{ inventoryItemId: 'I', quantity: 4 }]), /Location not found/);
  assert.equal(calls.length, 3);
  const { input, idempotencyKey } = calls[2].body.variables;
  assert.ok(idempotencyKey);
  assert.deepEqual(input.quantities, [
    { inventoryItemId: 'I', locationId: 'gid://shopify/Location/123', quantity: 4, changeFromQuantity: null },
  ]);
});

test('Dev Dashboard apps get a client-credentials token that is cached and refreshed on 401', async () => {
  const { calls, fetchImpl } = fakeFetch([
    { body: { access_token: 'tok-1', scope: 'read_orders', expires_in: 86399 } },
    { body: { data: { shop: { name: 'A' } } } },
    { body: { data: { shop: { name: 'A' } } } },
    { status: 401, body: { errors: 'Invalid API key or access token' } },
    { body: { access_token: 'tok-2', expires_in: 86399 } },
    { body: { data: { shop: { name: 'A' } } } },
  ]);
  const client = createShopifyClient({
    shop: 'my-store.myshopify.com',
    auth: clientCredentials({ shop: 'my-store.myshopify.com', clientId: 'cid', clientSecret: 'sec', fetchImpl }),
    apiVersion: '2026-10',
    fetchImpl,
  });
  await client.graphql('{ shop { name } }');
  await client.graphql('{ shop { name } }');
  await client.graphql('{ shop { name } }');
  assert.equal(calls[0].url, 'https://my-store.myshopify.com/admin/oauth/access_token');
  assert.equal(calls[0].body.get('grant_type'), 'client_credentials');
  assert.equal(calls[0].body.get('client_secret'), 'sec');
  assert.deepEqual(
    calls.map((c) => c.headers['X-Shopify-Access-Token'] ?? 'token-request'),
    ['token-request', 'tok-1', 'tok-1', 'tok-1', 'token-request', 'tok-2'],
  );
});

test('nested transactions join the outer one and roll back together', async () => {
  const { openDatabase, transaction } = await import('../src/db.js');
  const db = openDatabase(':memory:');
  const add = (name) => db.prepare('INSERT INTO suppliers (name, api_key) VALUES (?, ?)').run(name, name);
  assert.throws(() =>
    transaction(db, () => {
      add('a');
      transaction(db, () => add('b'));
      throw new Error('boom');
    }),
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM suppliers').get().n, 0);
  transaction(db, () => transaction(db, () => add('c')));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM suppliers').get().n, 1);
});
