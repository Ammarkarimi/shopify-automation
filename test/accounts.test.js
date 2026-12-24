import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { isPublicAddress, postPublicly } from '../src/dispatch/post.js';
import { startJobs } from '../src/jobs.js';
import { checkPassword, hashPassword, passwordProblem } from '../src/passwords.js';
import { normalizeShopDomain, renewedTokens, verifyShopifyQuery } from '../src/shopify/auth.js';
import { signShopifyWebhook } from '../src/shopify/webhooks.js';
import { cleanEmail, cleanStoreName } from '../src/web/account.js';
import { createLimiter, safeNext } from '../src/web/security.js';
import {
  WHATSAPP_ENV,
  eventually,
  fakeGraph,
  fakeShopify,
  listen,
  makeBrowser,
  makePlatform,
  postWhatsApp,
  shopifyOrder,
} from './helpers.js';

const SCOPES = ['write_merchant_managed_fulfillment_orders', 'read_orders', 'read_products', 'write_inventory'];
const PASSWORD = 'green teapot 42';
const APP = { SHOPIFY_CLIENT_ID: 'our-app', SHOPIFY_CLIENT_SECRET: 'our-secret' };

describe('accounts and stores', () => {
  let mails;
  let shopify;
  let graph;
  let p;
  let server;

  async function start(env = {}, { withMail = true } = {}) {
    mails = [];
    graph = fakeGraph();
    shopify = fakeShopify({
      'mugs.myshopify.com': { clientId: 'mug-id', clientSecret: 'mug-secret', scopes: SCOPES },
      'lamps.myshopify.com': { clientId: 'lamp-id', clientSecret: 'lamp-secret', scopes: SCOPES },
    });
    const mailer = withMail ? { sendMail: async (mail) => mails.push(mail) } : null;
    p = makePlatform({ ...WHATSAPP_ENV, ...env }, { graph, fetchImpl: shopify.fetch, mailer });
    server = await listen(p.app);
  }
  beforeEach(() => start());
  afterEach(() => server.close());

  const linkIn = (mail) => /https:\/\/router\.example\.com(\/\S+)/.exec(mail.text)[1];
  const messageIn = ({ url }) => url.searchParams.get('msg') || url.searchParams.get('err');

  async function signUp({ storeName = 'Mug & Co.', email = 'me@example.com', confirm = true } = {}) {
    const browser = makeBrowser(server.base);
    const page = await browser.post('/signup', { store_name: storeName, email, password: PASSWORD });
    assert.equal(page.url.pathname, '/admin', page.text.match(/role="alert">([^<]+)/)?.[1]);
    const account = p.accounts.byEmail(email);
    if (confirm && mails.length) {
      const token = new URL(linkIn(mails.findLast((mail) => mail.to === email)), server.base).searchParams.get('token');
      await browser.post('/confirm', { token });
    }
    return { browser, account, page, tenant: p.tenants.get(account.id) };
  }

  const connectByKeys = (browser, name = 'mug', shop = `${name}s.myshopify.com`) =>
    browser.post('/admin/shopify/keys', { shop, client_id: `${name}-id`, client_secret: `${name}-secret` });

  // ---- sign-up and log-in ------------------------------------------------------

  test('anyone can create an account, and is logged in right away', async () => {
    const { browser, account, page } = await signUp({ confirm: false });
    assert.match(page.text, /Get ready for your first order/);
    assert.match(page.text, /Connect your Shopify store/);
    assert.match(page.text, /Mug &amp; Co\./);
    assert.notEqual(account.password_hash, PASSWORD);
    assert.ok(await checkPassword(PASSWORD, account.password_hash));
    const [cookie] = [...browser.jar.keys()];
    assert.equal(cookie, '__Host-session');
    assert.ok(
      !JSON.stringify(p.accounts.db.prepare('SELECT * FROM sessions').all()).includes(browser.jar.get(cookie)),
      'only a hash is stored',
    );
  });

  test('sign-up explains what is wrong and keeps what was typed', async () => {
    const browser = makeBrowser(server.base);
    const attempt = (fields) => browser.post('/signup', { store_name: 'Lamps', email: 'a@example.com', password: PASSWORD, ...fields });
    for (const [fields, message] of [
      [{ store_name: ' ' }, /name of your store/],
      [{ email: 'nonsense' }, /valid email address/],
      [{ password: 'short' }, /at least 10 characters/],
      [{ password: 'password123' }, /too easy to guess/],
      [{ password: 'a@example.com' }, /Do not use your email/],
    ]) {
      const page = await attempt(fields);
      assert.equal(page.status, 400);
      assert.match(page.text, message);
      assert.match(page.text, fields.store_name ? /./ : /value="Lamps"/);
    }
    assert.equal(p.accounts.list().length, 0);
    await signUp();
    const taken = await attempt({ email: 'ME@example.com' });
    assert.equal(taken.status, 409);
    assert.match(taken.text, /already has an account/);
  });

  test('logging in and out, with the same answer for a wrong password and an unknown address', async () => {
    const { browser } = await signUp();
    await browser.post('/logout');
    assert.equal((await browser.get('/admin/orders')).url.pathname, '/login');

    const wrong = await browser.post('/login', { email: 'me@example.com', password: 'wrong password' });
    const unknown = await browser.post('/login', { email: 'who@example.com', password: 'wrong password' });
    const alert = (page) => page.text.match(/role="alert">([^<]+)/)[1];
    assert.equal(wrong.status, 401);
    assert.equal(alert(wrong), alert(unknown));

    const back = await browser.post('/login', { email: 'Me@Example.com', password: PASSWORD, next: '/admin/orders?status=received' });
    assert.equal(back.url.pathname + back.url.search, '/admin/orders?status=received');
    await browser.post('/logout');
    const elsewhere = await browser.post('/login', { email: 'me@example.com', password: PASSWORD, next: '//evil.example/admin' });
    assert.equal(elsewhere.url.href, `${server.base}/admin`);
  });

  test('guessing passwords is stopped after a few attempts', async () => {
    await signUp();
    const thief = makeBrowser(server.base);
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await thief.post('/login', { email: 'me@example.com', password: `guess ${i}` })).status);
    assert.deepEqual([statuses[9], statuses[10]], [401, 429]);
  });

  test('forms on other sites cannot act for someone who is logged in', async () => {
    const { browser } = await signUp();
    for (const [path, fields] of [
      ['/admin/settings', { store_name: 'Hacked', deadline_hours: '1' }],
      ['/admin/shopify/disconnect', {}],
      ['/logout', {}],
      ['/login', { email: 'me@example.com', password: PASSWORD }],
    ]) {
      assert.equal((await browser.post(path, fields, { Origin: 'https://evil.example' })).status, 403, path);
    }
    assert.equal(p.accounts.byEmail('me@example.com').store_name, 'Mug & Co.');
  });

  test('a forgotten password is replaced through a link that works once, and logs out everyone else', async () => {
    const { browser: old } = await signUp();
    const browser = makeBrowser(server.base);
    mails.length = 0;
    const known = await browser.post('/forgot', { email: 'me@example.com' });
    const unknown = await browser.post('/forgot', { email: 'who@example.com' });
    assert.equal(known.text.replaceAll('me@', 'x@'), unknown.text.replaceAll('who@', 'x@'), 'does not reveal who has an account');
    assert.equal(mails.length, 1);

    const { pathname, searchParams } = new URL(linkIn(mails[0]), server.base);
    const token = searchParams.get('token');
    assert.match((await browser.get(`${pathname}?token=${token}`)).text, /New password/);
    assert.equal((await browser.post('/reset', { token, password: 'short' })).status, 400);
    assert.equal((await browser.post('/reset', { token, password: 'a brand new one' })).url.pathname, '/admin');
    assert.equal((await old.get('/admin')).url.pathname, '/login');
    assert.equal((await browser.post('/reset', { token, password: 'another new one' })).status, 404);
    assert.equal((await old.post('/login', { email: 'me@example.com', password: PASSWORD })).status, 401);
  });

  test('changing the email address needs the password and a confirmed new address', async () => {
    const { browser, account } = await signUp();
    const wrong = await browser.post('/admin/settings/email', { email: 'new@example.com', password: 'nope nope nope' });
    assert.match(messageIn(wrong), /not your current password/);
    await browser.post('/admin/settings/email', { email: 'new@example.com', password: PASSWORD });
    assert.equal(p.accounts.get(account.id).email, 'me@example.com', 'not before it is confirmed');
    const link = new URL(linkIn(mails.at(-1)), server.base);
    assert.equal(mails.at(-1).to, 'new@example.com');

    // Mail programs open links by themselves, so only the button counts.
    assert.match((await browser.get(link.pathname + link.search)).text, /new@example\.com/);
    assert.equal(p.accounts.get(account.id).email, 'me@example.com');
    await browser.post('/confirm', { token: link.searchParams.get('token') });
    assert.equal(p.accounts.get(account.id).email, 'new@example.com');
  });

  test('a new password cancels an email change someone else may have started', async () => {
    const { browser, account } = await signUp();
    await browser.post('/admin/settings/email', { email: 'thief@example.com', password: PASSWORD });
    const token = new URL(linkIn(mails.at(-1)), server.base).searchParams.get('token');
    const changed = await browser.post('/admin/settings/password', { password: PASSWORD, new_password: 'much better now' });
    assert.match(messageIn(changed), /password is changed/);
    assert.equal((await browser.get('/admin')).url.pathname, '/admin', 'this device stays logged in');
    assert.equal((await browser.post('/confirm', { token })).status, 404);
    assert.equal(p.accounts.get(account.id).email, 'me@example.com');
  });

  // ---- connecting a store ----------------------------------------------------------

  test('a store can only be connected after the email address is confirmed', async () => {
    const { browser } = await signUp({ confirm: false });
    assert.match((await browser.get('/admin/shopify')).text, /First confirm your email address/);
    assert.match(messageIn(await connectByKeys(browser)), /Confirm your email address first/);
    assert.equal(shopify.requests.length, 0);
    await browser.post('/admin/settings/confirm-email');
    assert.equal(mails.length, 2);
    assert.equal((await browser.post('/confirm', { token: new URL(linkIn(mails[0]), server.base).searchParams.get('token') })).status, 404);
    await browser.post('/confirm', { token: new URL(linkIn(mails[1]), server.base).searchParams.get('token') });
    assert.match(messageIn(await connectByKeys(browser)), /is connected/);
  });

  test('without an email service people can still use everything else', async () => {
    await server.close();
    await start({}, { withMail: false });
    const { browser } = await signUp();
    assert.doesNotMatch((await browser.get('/admin')).text, /Confirm your email/);
    assert.match(messageIn(await connectByKeys(browser)), /is connected/);
    assert.equal((await browser.post('/forgot', { email: 'me@example.com' })).status, 503);
  });

  test('connecting with your own keys subscribes to the orders and stores the secret encrypted', async () => {
    const { browser, account } = await signUp();
    const page = await connectByKeys(browser, 'mug', 'https://admin.shopify.com/store/mugs/products');
    assert.match(messageIn(page), /mugs\.myshopify\.com is connected/);
    assert.deepEqual(shopify.webhooks.map((hook) => hook.topic).sort(), ['APP_UNINSTALLED', 'ORDERS_CANCELLED', 'ORDERS_PAID']);
    assert.ok(shopify.webhooks.every((hook) => hook.uri === `https://router.example.com/webhooks/shopify/${account.key}`));
    assert.doesNotMatch(p.accounts.db.prepare('SELECT credentials FROM shopify_connections').get().credentials, /mug-secret/);
    assert.doesNotMatch((await browser.get('/admin/shopify')).text, /mug-secret/);

    // Also taking orders that are not paid yet needs one more message from Shopify; turning it off removes it.
    await browser.post('/admin/settings', { store_name: 'Mug & Co.', deadline_hours: '12', process_unpaid: '1' });
    assert.ok(shopify.webhooks.some((hook) => hook.topic === 'ORDERS_CREATE'));
    await browser.post('/admin/settings', { store_name: 'Mug & Co.', deadline_hours: '12' });
    assert.equal(shopify.webhooks.length, 3);

    await browser.post('/admin/shopify/disconnect');
    assert.equal(shopify.webhooks.length, 0);
    assert.equal(p.accounts.shopify(account.id).credentials, null);
  });

  test('wrong keys, missing permissions and wrong addresses are explained', async () => {
    const { browser, account } = await signUp();
    const attempt = async (fields) => {
      const page = await browser.post('/admin/shopify/keys', {
        shop: 'mugs',
        client_id: 'mug-id',
        client_secret: 'mug-secret',
        ...fields,
      });
      assert.equal(page.status, 400);
      return page.text;
    };
    assert.match(await attempt({ client_secret: 'typo' }), /did not accept these keys/);
    assert.match(await attempt({ client_secret: 'typo' }), /value="mug-id"/, 'the rest stays filled in');
    assert.doesNotMatch(await attempt({ client_secret: 'typo' }), /typo/);
    for (const shop of ['www.mugs.com', 'evil.example/.myshopify.com', 'mugs.myshopify.com.evil.example', '127.0.0.1']) {
      assert.match(await attempt({ shop }), /Enter the address of your store/, shop);
    }
    shopify.stores['mugs.myshopify.com'].scopes = ['read_orders', 'read_products'];
    assert.match(await attempt({}), /lacks these permissions: write_merchant_managed_fulfillment_orders, write_inventory/);
    assert.equal(p.accounts.shopify(account.id), undefined);
    assert.ok(
      shopify.requests.every(({ host }) => host === 'mugs.myshopify.com'),
      'never talks to any other server',
    );
  });

  test('missing access to customer data is explained, and can be checked again', async () => {
    shopify.refuseOrders = true;
    const { browser } = await signUp();
    assert.match(messageIn(await connectByKeys(browser)), /request access to protected customer data/);
    assert.match((await browser.get('/admin')).text, /Open the Shopify page/);
    shopify.refuseOrders = false;
    assert.match(messageIn(await browser.post('/admin/shopify/check')), /is connected/);
    assert.equal(shopify.webhooks.length, 3);
    assert.doesNotMatch((await browser.get('/admin')).text, /Open the Shopify page/);
  });

  test('one store belongs to one account', async () => {
    const first = await signUp();
    const second = await signUp({ storeName: 'Copycat', email: 'copy@example.com' });
    await connectByKeys(first.browser);
    const refused = await connectByKeys(second.browser);
    assert.match(refused.text, /already connected to another account/);
    await first.browser.post('/admin/shopify/disconnect');
    assert.match(messageIn(await connectByKeys(second.browser)), /is connected/);
  });

  describe('with one click', () => {
    const shop = 'mugs.myshopify.com';
    beforeEach(async () => {
      await server.close();
      await start(APP);
      Object.assign(shopify.stores[shop], { clientId: 'our-app', clientSecret: 'our-secret', code: 'the-code' });
    });

    function returnFromShopify(state, fields = {}, secret = 'our-secret') {
      const query = { code: 'the-code', shop, state, timestamp: '1798099200', ...fields };
      const text = Object.keys(query)
        .sort()
        .map((key) => `${key}=${query[key]}`)
        .join('&');
      return `/shopify/callback?${new URLSearchParams({ ...query, hmac: createHmac('sha256', secret).update(text).digest('hex') })}`;
    }

    async function approve(browser) {
      const { url } = await browser.post('/admin/shopify/approve', { shop: 'mugs' });
      assert.equal(url.origin + url.pathname, `https://${shop}/admin/oauth/authorize`);
      assert.equal(url.searchParams.get('redirect_uri'), 'https://router.example.com/shopify/callback');
      assert.equal(url.searchParams.get('client_id'), 'our-app');
      return url.searchParams.get('state');
    }

    test('people approve in Shopify and come back connected', async () => {
      const { browser, account } = await signUp();
      assert.match((await browser.get('/admin/shopify')).text, /Connect with one click/);
      const state = await approve(browser);
      const page = await browser.get(returnFromShopify(state));
      assert.match(messageIn(page), /mugs\.myshopify\.com is connected/);
      assert.equal(p.accounts.shopify(account.id).method, 'oauth');
      assert.equal(shopify.webhooks.length, 3);
      assert.match(messageIn(await browser.get(returnFromShopify(state))), /took too long or was started somewhere else/, 'works once');
    });

    test('a forged, foreign or borrowed answer connects nothing', async () => {
      const { browser, account } = await signUp();
      const other = await signUp({ storeName: 'Other', email: 'other@example.com' });
      const state = await approve(browser);
      assert.match(messageIn(await browser.get(returnFromShopify(state, {}, 'guessed'))), /did not confirm/);
      assert.match(messageIn(await other.browser.get(returnFromShopify(state))), /started somewhere else/);
      const again = await approve(browser);
      assert.match(messageIn(await browser.get(returnFromShopify(again, { shop: 'lamps.myshopify.com' }))), /started somewhere else/);
      assert.equal(p.accounts.shopify(account.id), undefined);
      assert.equal(p.accounts.shopify(other.account.id), undefined);
    });

    test('access is renewed when it runs out; when the store removed us, the owner is told once', async () => {
      const { browser, account, tenant } = await signUp();
      await browser.get(returnFromShopify(await approve(browser)));
      const first = p.accounts.shopify(account.id).credentials;
      p.accounts.updateShopifyCredentials(account.id, { ...first, expiresAt: Date.now() - 1 });
      shopify.requests.length = 0;
      await Promise.all([tenant.shopify.listLocations(), tenant.shopify.listLocations()]);
      assert.equal(shopify.requests.filter((r) => r.pathname.endsWith('access_token')).length, 1, 'renewed once, not twice');
      const second = p.accounts.shopify(account.id).credentials;
      assert.notEqual(second.refreshToken, first.refreshToken);

      mails.length = 0;
      p.accounts.updateShopifyCredentials(account.id, { ...second, refreshToken: 'dead', expiresAt: Date.now() - 1 });
      await assert.rejects(tenant.shopify.listLocations(), /invalid_grant/);
      await assert.rejects(tenant.shopify.listLocations(), /invalid_grant/);
      assert.equal(mails.length, 1);
      assert.match(mails[0].subject, /Connect your Shopify store again/);
      assert.match((await browser.get('/admin')).text, /no longer lets us into your store/);

      shopify.stores[shop].code = 'the-code';
      await browser.get(returnFromShopify(await approve(browser)));
      assert.equal(p.accounts.shopify(account.id).problem, null);
      assert.equal(shopify.webhooks.length, 3, 'no message is subscribed to twice');
    });

    test('privacy requests from Shopify are answered', async () => {
      const { browser, account, tenant } = await signUp();
      await browser.get(returnFromShopify(await approve(browser)));
      const orders = [shopifyOrder({ lines: [['MUG', 1]] }), shopifyOrder({ lines: [['MUG', 1]] })];
      for (const order of orders) assert.deepEqual(await shopify.deliver(server.base, shop, 'ORDERS_PAID', order), [200]);
      const ask = (topic, payload, secret = 'our-secret') => {
        const body = JSON.stringify({ shop_domain: shop, ...payload });
        const headers = {
          'X-Shopify-Topic': topic,
          'X-Shopify-Hmac-Sha256': signShopifyWebhook(body, secret),
          'Content-Type': 'application/json',
        };
        return fetch(`${server.base}/webhooks/shopify`, { method: 'POST', headers, body });
      };
      const stored = (order) => tenant.repo.getOrderByShopifyId(order.id);
      assert.equal((await ask('customers/redact', { orders_to_redact: [orders[0].id] }, 'wrong')).status, 401);
      assert.ok(stored(orders[0]).email);

      mails.length = 0;
      await ask('customers/data_request', { customer: { email: 'buyer@example.com' }, orders_requested: [orders[0].id] });
      assert.match(mails[0].text, /1 Main St/);
      assert.equal(mails[0].to, 'me@example.com');

      assert.equal((await ask('customers/redact', { orders_to_redact: [orders[0].id] })).status, 200);
      assert.deepEqual([stored(orders[0]).email, stored(orders[0]).shipping_address], [null, null]);
      assert.ok(stored(orders[1]).email);
      await shopify.deliver(server.base, shop, 'ORDERS_PAID', orders[0]);
      assert.equal(stored(orders[0]).email, null, 'a late copy of the order does not bring it back');

      await ask('shop/redact', {});
      assert.ok(stored(orders[1]).email, 'the store is still connected');
      await shopify.deliver(server.base, shop, 'APP_UNINSTALLED', {});
      assert.equal(p.accounts.shopify(account.id).connected, false);
      await ask('shop/redact', {});
      assert.equal(stored(orders[1]).email, null);
      assert.equal(p.accounts.shopify(account.id), undefined);
    });
  });

  // ---- orders ----------------------------------------------------------------------

  async function openShop(name, email) {
    const shop = `${name}s.myshopify.com`;
    const opened = await signUp({ storeName: `${name} shop`, email });
    await connectByKeys(opened.browser, name);
    const { browser, tenant } = opened;
    await browser.post('/admin/suppliers', { name: 'Wang', dispatch_method: 'whatsapp', phone: '+8613800138000' });
    await browser.post('/admin/suppliers', { name: 'Ali', dispatch_method: 'email', email: 'ali@example.com' });
    for (const id of [1, 2]) await browser.post(`/admin/suppliers/${id}/offers`, { sku: 'MUG', supplier_sku: `S${id}` });
    const buy = async (options) => {
      const payload = shopifyOrder({ lines: [['MUG', 2]], ...options });
      (shopify.stores[shop].orders ??= []).push(payload);
      assert.deepEqual(await shopify.deliver(server.base, shop, 'ORDERS_PAID', payload), [200]);
      return eventually(() => {
        const order = tenant.repo.getOrderByShopifyId(payload.id);
        assert.notEqual(order.status, 'received');
        return order;
      });
    };
    return { ...opened, shop, buy };
  }

  test('the whole way: sign up, connect, order, prices, choose, ship, tracking in Shopify', async () => {
    const { browser, buy, shop, tenant } = await openShop('mug', 'me@example.com');
    mails.length = 0;
    const order = await buy();
    assert.equal(graph.sent.length, 1);
    assert.match(graph.sent[0].text, /mug shop has a new order/);
    const [request] = mails;
    assert.equal(request.to, 'ali@example.com');
    assert.equal(request.fromName, 'mug shop');
    assert.equal(request.replyTo, 'me@example.com');
    assert.doesNotMatch(request.text, /Ada|Buyer/, 'nobody sees the customer before being chosen');

    // Both suppliers follow their link without any account.
    const supplier = makeBrowser(server.base);
    const answer = async (path, price) => {
      const { url, text } = await supplier.get(path);
      assert.match(text, /From mug shop/);
      const item = text.match(/name="(price_\d+)"/)[1];
      const page = await supplier.post(url.pathname, {
        token: url.searchParams.get('token'),
        action: 'quote',
        [item]: price,
        shipping_cost: '2',
        delivery_days: '6',
      });
      assert.match(page.text, /we received your price/);
    };
    await answer(`/s/${graph.sent[0].code}`, '4.50');
    await answer(linkIn(request), '3.60');
    assert.match(mails.at(-1).subject, /\[mug shop\] Choose a supplier/);
    assert.equal(mails.at(-1).to, 'me@example.com');

    const page = await browser.get(`/admin/orders/${order.id}`);
    assert.match(page.text, /best price/);
    const ali = tenant.repo.listQuotesForOrder(order.id).find((quote) => quote.supplier_name === 'Ali');
    const chosen = await browser.post(`/admin/quotes/${ali.id}/choose`);
    assert.match(messageIn(chosen), /You chose Ali/);
    assert.match(mails.at(-1).text, /Ada Buyer/, 'the chosen supplier gets the full address');

    const po = new URL(linkIn(mails.at(-1)), server.base);
    await supplier.post(po.pathname, { token: po.searchParams.get('token'), action: 'shipped', tracking_number: 'UPS123' });
    assert.equal(shopify.fulfillments.length, 1);
    assert.equal(shopify.fulfillments[0].shop, shop);
    assert.equal(shopify.fulfillments[0].trackingInfo.number, 'UPS123');
    assert.match((await browser.get(`/admin/orders/${order.id}`)).text, /fulfilled/);
  });

  test('two stores never see or change anything of each other', async () => {
    const mug = await openShop('mug', 'mug@example.com');
    const lamp = await openShop('lamp', 'lamp@example.com');
    const mugOrder = await mug.buy();
    const lampOrder = await lamp.buy();
    assert.equal(mugOrder.id, lampOrder.id, 'the same number in both stores, which must not mix them up');

    assert.match((await mug.browser.get(`/admin/orders/${mugOrder.id}`)).text, new RegExp(mugOrder.name));
    assert.doesNotMatch((await mug.browser.get('/admin/orders')).text, new RegExp(lampOrder.name));

    // A supplier link of one store does not open the other's.
    const token = lamp.tenant.service.portalToken(1, 'quote');
    const visitor = makeBrowser(server.base);
    assert.equal((await visitor.get(`/store/${lamp.account.key}/supplier/quotes/1?token=${token}`)).status, 200);
    assert.equal((await visitor.get(`/store/${mug.account.key}/supplier/quotes/1?token=${token}`)).status, 404);
    const api = (store, key) => fetch(`${server.base}/store/${store}/api/supplier/quotes`, { headers: { Authorization: `Bearer ${key}` } });
    const { api_key: key } = lamp.tenant.repo.getSupplier(1);
    assert.equal((await api(lamp.account.key, key)).status, 200);
    assert.equal((await api(mug.account.key, key)).status, 401);

    // An order signed by one store cannot be sent to the other.
    const body = JSON.stringify(shopifyOrder({ lines: [['MUG', 1]] }));
    const send = (secret, shop) =>
      fetch(`${server.base}/webhooks/shopify/${mug.account.key}`, {
        method: 'POST',
        headers: {
          'X-Shopify-Topic': 'orders/paid',
          'X-Shopify-Shop-Domain': shop,
          'X-Shopify-Hmac-Sha256': signShopifyWebhook(body, secret),
        },
        body,
      });
    assert.equal((await send('lamp-secret', 'lamps.myshopify.com')).status, 401);
    assert.equal((await send('mug-secret', 'lamps.myshopify.com')).status, 401);
    assert.equal((await send('mug-secret', 'mugs.myshopify.com')).status, 200);
  });

  test('a WhatsApp reply reaches the store it was meant for, and is never guessed', async () => {
    const mug = await openShop('mug', 'mug@example.com');
    const lamp = await openShop('lamp', 'lamp@example.com');
    await mug.buy();
    await lamp.buy();
    const inbox = ({ tenant }) => tenant.repo.listWhatsAppMessages({ direction: 'in' }).map((m) => m.body);
    const write = (id, body, context) =>
      postWhatsApp(server.base, {
        messages: [{ from: '8613800138000', id, type: 'text', text: { body }, ...(context && { context: { id: context } }) }],
      });
    const [, toLamp] = graph.sent;

    await write('in.1', '4 dollars', toLamp.id);
    assert.deepEqual([inbox(mug), inbox(lamp)], [[], ['4 dollars']]);

    // Wang works for both stores, so without a quoted message it could be about either.
    const answers = [];
    graph.routes['POST 1065/messages'] = (data) => (answers.push(data.text.body), { messages: [{ id: 'wamid.reply' }] });
    await write('in.2', '5 dollars');
    await eventually(() => assert.match(answers[0], /could not tell which order/));
    assert.deepEqual([inbox(mug), inbox(lamp)], [[], ['4 dollars']]);
    delete graph.routes['POST 1065/messages'];

    await postWhatsApp(server.base, { statuses: [{ id: toLamp.id, status: 'read', recipient_id: '8613800138000' }] });
    assert.equal(lamp.tenant.repo.getWhatsAppMessageByWamid(toLamp.id).status, 'read');
  });

  test('an order that arrives without an address is pointed out', async () => {
    const { buy, browser } = await openShop('mug', 'me@example.com');
    const payload = shopifyOrder({ lines: [['MUG', 1]] });
    payload.shipping_address = null;
    await shopify.deliver(server.base, 'mugs.myshopify.com', 'ORDERS_PAID', payload);
    await eventually(() => assert.ok(mails.some((mail) => /has no delivery address/.test(mail.subject))));
    assert.match((await browser.get('/admin/orders/1')).text, /request access to protected customer data/);
    await buy();
    assert.equal(mails.filter((mail) => /has no delivery address/.test(mail.subject)).length, 1);
  });

  test('a late "not paid yet" does not undo a payment', async () => {
    const { tenant, buy, browser } = await openShop('mug', 'me@example.com');
    await browser.post('/admin/settings', { store_name: 'Mug', deadline_hours: '24', process_unpaid: '1' });
    const order = await buy();
    const late = shopifyOrder({ lines: [['MUG', 2]], id: Number(order.shopify_order_id), financial_status: 'pending' });
    await shopify.deliver(server.base, 'mugs.myshopify.com', 'ORDERS_CREATE', late);
    assert.equal(tenant.repo.getOrder(order.id).financial_status, 'paid');
  });

  test('one account cannot send more than its daily share of messages', async () => {
    await server.close();
    await start({ MESSAGES_PER_DAY: '3' });
    const { buy, browser } = await openShop('mug', 'me@example.com');
    await buy();
    const second = await buy();
    assert.equal(graph.sent.length + mails.filter((mail) => mail.to === 'ali@example.com').length, 3);
    assert.match((await browser.get(`/admin/orders/${second.id}`)).text, /today&#39;s limit of 3 messages/);
  });

  test('stock goes to the location the owner chose, and background work covers every store', async () => {
    const mug = await openShop('mug', 'mug@example.com');
    const lamp = await openShop('lamp', 'lamp@example.com');
    assert.match((await mug.browser.get('/admin/settings')).text, /Yes, at Main warehouse/);
    const wrong = await mug.browser.post('/admin/settings', {
      store_name: 'Mug',
      deadline_hours: '24',
      location_id: 'gid://shopify/Location/999',
    });
    assert.match(messageIn(wrong), /not found in your store/);
    await mug.browser.post('/admin/settings', { store_name: 'Mug', deadline_hours: '24', location_id: 'gid://shopify/Location/7' });

    await lamp.buy();
    lamp.tenant.repo.updateQuote(1, { status: 'pending' });
    const jobs = startJobs({ ...p, logger: { warn() {}, info() {}, error: assert.fail } });
    await jobs.tick();
    jobs.stop();
    assert.deepEqual(
      shopify.inventory.map((i) => i.shop),
      ['mugs.myshopify.com'],
    );
    assert.equal(lamp.tenant.repo.getQuote(1).status, 'requested');
  });

  test('removing the app in Shopify disconnects the store; an old notice does not', async () => {
    const { account, browser, shop } = await openShop('mug', 'me@example.com');
    await shopify.deliver(server.base, shop, 'APP_UNINSTALLED', {}, { triggeredAt: '2026-01-01T00:00:00Z' });
    assert.equal(p.accounts.shopify(account.id).connected, true);
    await shopify.deliver(server.base, shop, 'APP_UNINSTALLED', {}, { triggeredAt: new Date(Date.now() + 2000).toISOString() });
    assert.equal(p.accounts.shopify(account.id).connected, false);
    assert.match(mails.at(-1).subject, /store is disconnected/);
    assert.match((await browser.get('/admin')).text, /The app was removed from mugs\.myshopify\.com/);
    assert.deepEqual(await shopify.deliver(server.base, shop, 'ORDERS_PAID', shopifyOrder({ lines: [['MUG', 1]] })), [404]);
    assert.match(messageIn(await connectByKeys(browser)), /is connected/);
  });

  test('deleting an account needs the password and removes everything', async () => {
    const { browser, account, buy } = await openShop('mug', 'me@example.com');
    await buy();
    assert.match(messageIn(await browser.post('/admin/settings/delete', { password: 'wrong wrong' })), /not your current password/);
    const page = await browser.post('/admin/settings/delete', { password: PASSWORD });
    assert.match(page.text, /Your account and its data are deleted/);
    assert.equal(p.accounts.get(account.id), undefined);
    assert.equal(shopify.webhooks.length, 0);
    assert.equal((await browser.get('/admin')).url.pathname, '/login');
    for (const table of ['sessions', 'one_time_tokens', 'shopify_connections', 'whatsapp_routes', 'messages_per_day']) {
      assert.equal(p.accounts.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
    }
    assert.equal((await fetch(`${server.base}/store/${account.key}/supplier/quotes/1?token=x`)).status, 404);
    await signUp();
  });

  test('public pages load, with strict security headers', async () => {
    const browser = makeBrowser(server.base);
    for (const path of ['/', '/privacy', '/signup', '/login', '/forgot']) {
      const { status, text, headers } = await browser.get(path);
      assert.equal(status, 200, path);
      assert.doesNotMatch(text, /undefined|\[object|<script>|https?:\/\/(?!router)[^"]*\.(js|css|woff2)/, path);
      assert.match(headers.get('content-security-policy'), /script-src 'self'/);
      assert.equal(headers.get('referrer-policy'), 'same-origin');
      assert.ok(headers.get('strict-transport-security'));
      for (const [, asset] of text.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g))
        assert.equal((await browser.get(asset)).status, 200, asset);
    }
    assert.match((await browser.get('/')).text, /href="\/signup"/);
    const { browser: member } = await signUp();
    assert.match((await member.get('/')).text, /Open your dashboard/);
    assert.equal((await member.get('/signup')).url.pathname, '/admin');
  });
});

test('passwords are stored so that they cannot be read back, and weak ones are refused', async () => {
  const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
  assert.notEqual(a, b);
  assert.equal(await checkPassword(PASSWORD, a), true);
  assert.equal(await checkPassword(`${PASSWORD} `, a), false);
  assert.equal(await checkPassword(undefined, a), false);
  for (const weak of ['', 'short', 'aaaaaaaaaaaa', 'qwertyuiop', '1234567890', 'x'.repeat(201)]) assert.ok(passwordProblem(weak), weak);
  assert.equal(passwordProblem(PASSWORD, { email: 'me@example.com' }), null);
});

test('shop addresses are understood however they are pasted, and never lead elsewhere', () => {
  for (const written of [
    'mugs',
    ' Mugs.myshopify.com ',
    'https://mugs.myshopify.com/admin',
    'https://admin.shopify.com/store/mugs/orders?x=1',
  ]) {
    assert.equal(normalizeShopDomain(written), 'mugs.myshopify.com', written);
  }
  for (const wrong of [
    '',
    null,
    'mugs.com',
    'mugs.myshopify.com.evil.example',
    'evil.example#.myshopify.com',
    'a@mugs.myshopify.com',
    '-x',
    'a b',
  ]) {
    assert.equal(normalizeShopDomain(wrong), '', String(wrong));
  }
});

test('answers from Shopify must carry its signature', () => {
  const query = { code: 'c', shop: 'mugs.myshopify.com', state: 's', timestamp: '1' };
  const hmac = createHmac('sha256', 'secret').update('code=c&shop=mugs.myshopify.com&state=s&timestamp=1').digest('hex');
  assert.equal(verifyShopifyQuery({ ...query, hmac }, 'secret'), true);
  assert.equal(verifyShopifyQuery({ ...query, hmac, shop: 'x.myshopify.com' }, 'secret'), false);
  assert.equal(verifyShopifyQuery({ ...query, hmac: [hmac] }, 'secret'), false);
  assert.equal(verifyShopifyQuery(query, 'secret'), false);
  assert.equal(verifyShopifyQuery({ ...query, hmac }, ''), false);
});

test('a renewal that finishes after the owner connected again does not overwrite the new connection', async () => {
  let stored = { accessToken: 'old', refreshToken: 'r1', expiresAt: 0 };
  const auth = renewedTokens({
    shop: 'mugs.myshopify.com',
    clientId: 'c',
    clientSecret: 's',
    load: () => stored,
    save: (next, used) => {
      if (stored.refreshToken === used) stored = next;
    },
    fetchImpl: async () => {
      stored = { accessToken: 'fresh', refreshToken: 'r9', expiresAt: Date.now() + 3_600_000 };
      return new Response(JSON.stringify({ access_token: 'late', refresh_token: 'r2', expires_in: 3600 }));
    },
  });
  await auth.token();
  assert.equal(stored.accessToken, 'fresh');
  assert.equal(await auth.token(), 'fresh');
});

test('supplier webhooks only go to public addresses', async () => {
  for (const address of [
    '10.0.0.8',
    '127.0.0.1',
    '169.254.169.254',
    '192.168.1.1',
    '172.16.0.1',
    '::1',
    'fd00::1',
    '::ffff:10.0.0.1',
    'x',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPublicAddress(address), true, address);
  const send = (url) => postPublicly(url, { headers: {}, body: '{}' });
  await assert.rejects(send('https://localhost/x'), /not a public address/);
  await assert.rejects(send('https://169.254.169.254/latest'), /not a public address/);
  await assert.rejects(send('https://[::1]/'), /not a public address/);
  await assert.rejects(send('http://example.com/'), /https/);
});

test('small helpers', () => {
  assert.equal(cleanEmail(' me@example.com '), 'me@example.com');
  for (const wrong of ['me', 'me@x', 'a b@example.com', 'me@example.com\nBcc: x@y.zz', '<me@example.com>'])
    assert.equal(cleanEmail(wrong), null, wrong);
  assert.equal(cleanStoreName('  Mug\r\nBcc: x \u202e& Co. '), 'Mug Bcc: x & Co.');
  for (const next of ['https://evil.example', '//evil.example', '/\\evil.example', '/administrator', '/admin\r\nx', undefined]) {
    assert.equal(safeNext(next), '/admin', next);
  }
  assert.equal(safeNext('/admin/shopify?shop=mugs.myshopify.com'), '/admin/shopify?shop=mugs.myshopify.com');
  const limiter = createLimiter({ max: 2, minutes: 1 });
  limiter.count('a');
  limiter.count('a');
  assert.deepEqual([limiter.blocked('a'), limiter.blocked('b')], [true, false]);
});
