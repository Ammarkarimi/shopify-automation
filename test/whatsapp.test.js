import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { createWhatsAppClient } from '../src/whatsapp/client.js';
import { chatLink, normalizePhone } from '../src/whatsapp/phone.js';
import { setUpWhatsApp } from '../src/whatsapp/setup.js';
import { TEMPLATES, buildMessage, pageForCode, templateDefinitions } from '../src/whatsapp/templates.js';
import { WHATSAPP_ENV, eventually, fakeGraph, listen, makeHarness, postWhatsApp, shopifyOrder } from './helpers.js';

const form = (fields) => new URLSearchParams(fields);

describe('suppliers on WhatsApp', () => {
  let h;
  let graph;
  let server;
  let wang;
  let ali;

  async function start(env = WHATSAPP_ENV) {
    graph = fakeGraph();
    h = makeHarness({ ADMIN_EMAIL: 'me@example.com', ...env }, { graph });
    server = await listen(h.app);
    wang = h.repo.createSupplier({ name: 'Wang', dispatch_method: 'whatsapp', phone: '+8613800138000' });
    ali = h.repo.createSupplier({ name: 'Ali', dispatch_method: 'whatsapp', phone: '+923001234567' });
    for (const supplier of [wang, ali]) h.repo.upsertOffer(supplier.id, { sku: 'MUG', supplier_sku: `${supplier.name}-MUG` });
  }

  beforeEach(() => start());
  afterEach(() => server.close());

  async function newOrder(options = {}) {
    const payload = shopifyOrder({ lines: [['MUG', 2]], ...options });
    assert.equal((await h.postWebhook(server.base, payload)).status, 200);
    return eventually(() => {
      const order = h.repo.getOrderByShopifyId(String(payload.id));
      assert.notEqual(order.status, 'received');
      return order;
    });
  }

  const quoteOf = (order, supplier) => h.repo.listQuotesForOrder(order.id).find((quote) => quote.supplier_id === supplier.id);
  const lastTo = (supplier) => graph.sent.findLast((m) => m.to === supplier.phone);
  const orderStatus = (order) => h.repo.getOrder(order.id).status;
  const orderPage = async (order) =>
    (await (await fetch(`${server.base}/admin/orders/${order.id}`, { headers: h.login })).text()).replace(/\s+/g, ' ');
  const report = (message, status, extra = {}) => postWhatsApp(server.base, { statuses: [{ id: message.id, status, ...extra }] });
  const failure = { errors: [{ code: 131026, title: 'Message undeliverable', error_data: { details: 'Message Undeliverable.' } }] };
  const answer = (order, supplier, price) => {
    const { id, items } = quoteOf(order, supplier);
    return h.service.answerQuote(id, { prices: new Map(items.map((i) => [i.order_item_id, price])) });
  };
  let nextReply = 0;
  const write = (supplier, body, extra = {}) => {
    const from = supplier.phone.slice(1);
    const message = { from, id: `wamid.in.${++nextReply}`, type: 'text', text: { body }, ...extra };
    return postWhatsApp(server.base, { contacts: [{ profile: { name: 'Mr W' }, wa_id: from }], messages: [message] });
  };

  test('every supplier gets the price request by itself, and answers through its button', async () => {
    const order = await newOrder();
    assert.deepEqual(graph.sent.map((m) => m.to).sort(), [wang.phone, ali.phone].sort());
    const message = lastTo(wang);
    assert.equal(message.name, 'supplier_price_request');
    for (const expected of ['Hello Wang', '2 x Wang-MUG', '1 Main St', 'USD', 'do not ship anything yet'])
      assert.ok(message.text.includes(expected), expected);
    assert.ok(!message.text.includes('Ada'), 'the customer stays anonymous');
    assert.equal(quoteOf(order, wang).status, 'requested');

    const page = await fetch(`${server.base}/s/${message.code}`);
    assert.equal(page.status, 200);
    assert.match(page.url, /\/supplier\/quotes\/\d+\?token=/);
    const item = quoteOf(order, wang).items[0].order_item_id;
    await fetch(page.url, { method: 'POST', body: form({ action: 'quote', [`price_${item}`]: '3.75', shipping_cost: '4' }) });
    assert.equal(h.service.quotes.comparison(order.id).best.total, 11.5);

    assert.equal((await fetch(`${server.base}/s/${message.code.slice(0, -1)}x`)).status, 404);
    assert.equal((await fetch(`${server.base}/s/nonsense`)).status, 404);
  });

  test('the chosen supplier gets the order with the full address, and is told when it is cancelled', async () => {
    const order = await newOrder();
    await answer(order, ali, 3);
    await h.service.chooseQuote(quoteOf(order, ali).id);
    let message = lastTo(ali);
    assert.equal(message.name, 'supplier_purchase_order');
    for (const expected of ['Ada Buyer', '1 Main St', '6.00 USD']) assert.ok(message.text.includes(expected), expected);
    assert.match((await fetch(`${server.base}/s/${message.code}`)).url, /\/supplier\/orders\/\d+/);
    assert.equal(lastTo(wang).name, 'supplier_price_request', 'nobody else is told about the customer');

    await h.service.cancelShopifyOrder({ id: order.shopify_order_id });
    message = lastTo(ali);
    assert.equal(message.name, 'supplier_order_cancelled');
    assert.match(message.text, /do not ship it/);
  });

  test('the order page shows whether a message was delivered and read, whatever order the reports come in', async () => {
    const order = await newOrder();
    assert.match(await orderPage(order), /WhatsApp: sent, not delivered yet/);
    await report(lastTo(wang), 'delivered');
    await report(lastTo(wang), 'sent');
    assert.match(await orderPage(order), /WhatsApp: delivered/);
    await report(lastTo(wang), 'read');
    await report(lastTo(wang), 'delivered');
    await report(lastTo(wang), 'failed', failure);
    assert.match(await orderPage(order), /WhatsApp: read/);
    assert.equal(quoteOf(order, wang).status, 'requested', 'a message that was read did arrive');
  });

  test('a price request that turns out undeliverable is sent again, then reported', async () => {
    const order = await newOrder();
    const first = lastTo(wang);
    await report(first, 'failed', failure);
    await eventually(() => assert.equal(quoteOf(order, wang).status, 'pending'));
    await h.service.retryQuoteRequests();
    const second = lastTo(wang);
    assert.notEqual(second.id, first.id);
    assert.equal(quoteOf(order, wang).status, 'requested');

    await report(first, 'failed', failure);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(quoteOf(order, wang).status, 'requested', 'a repeated report about the first attempt changes nothing');

    await report(second, 'failed', failure);
    await eventually(() => assert.equal(quoteOf(order, wang).status, 'failed'));
    assert.match(await orderPage(order), /not reached.*This number cannot receive the message/);

    await answer(order, ali, 3);
    assert.equal(orderStatus(order), 'choose_supplier', 'the others are not held up');
    assert.match(h.mails.at(-1).text, /Could not be reached: Wang/);
  });

  test('a late failure of an earlier message does not undo asking again', async () => {
    const order = await newOrder();
    const first = lastTo(wang);
    await h.service.askAgain(quoteOf(order, wang).id);
    assert.notEqual(lastTo(wang).id, first.id);
    await report(first, 'failed', failure);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(quoteOf(order, wang).status, 'requested');
  });

  test('an order that never reached the chosen supplier comes back to the user', async () => {
    const order = await newOrder();
    await answer(order, wang, 3);
    await answer(order, ali, 4);
    const so = await h.service.chooseQuote(quoteOf(order, wang).id);
    h.mails.length = 0;
    await report(lastTo(wang), 'failed', failure);
    await eventually(() => assert.equal(h.repo.getSupplierOrder(so.id).status, 'pending'));
    await h.service.retryDispatches();
    assert.equal(h.repo.getSupplierOrder(so.id).status, 'sent');
    await report(lastTo(wang), 'failed', failure);
    await eventually(() => assert.equal(h.repo.getSupplierOrder(so.id).status, 'failed'));
    await eventually(() => assert.equal(orderStatus(order), 'choose_supplier'));
    await eventually(() => assert.match(h.mails.at(-1).subject, /Choose a supplier/));
    assert.equal(h.service.quotes.comparison(order.id).best.quote.supplier_name, 'Ali');
  });

  test('an order the supplier already accepted is not taken away by a late failure report', async () => {
    const order = await newOrder();
    await answer(order, wang, 3);
    const so = await h.service.chooseQuote(quoteOf(order, wang).id);
    await h.service.supplierUpdate(so, { status: 'accepted' });
    await report(lastTo(wang), 'failed', failure);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.repo.getSupplierOrder(so.id).status, 'accepted');
  });

  test('the user is told to step in when a cancellation does not arrive', async () => {
    const order = await newOrder();
    await answer(order, wang, 3);
    await h.service.chooseQuote(quoteOf(order, wang).id);
    await h.service.cancelShopifyOrder({ id: order.shopify_order_id });
    await report(lastTo(wang), 'failed', failure);
    await eventually(() => assert.match(h.mails.at(-1).subject, /Tell Wang to cancel/));
  });

  test('a report that overtakes the answer to our own request is not lost', async () => {
    graph.beforeAnswer = async (message) => {
      if (message.to === wang.phone) await report(message, 'delivered', { biz_opaque_callback_data: message.reference });
    };
    const order = await newOrder();
    assert.match(await orderPage(order), /WhatsApp: delivered/);
  });

  test('when WhatsApp refuses a message, the order page says what to do', async () => {
    graph.error = { code: 190, message: 'Error validating access token' };
    const order = await newOrder();
    const page = await orderPage(order);
    assert.match(page, /WhatsApp is not working on our side/);
    assert.doesNotMatch(page, /access token/, 'store owners cannot fix that, so it goes to the server log');
    graph.error = { code: 131026, message: 'Message undeliverable' };
    await h.service.retryQuoteRequests();
    assert.match(await orderPage(order), /Check that it is right and has WhatsApp/);
    await h.service.askAgain(quoteOf(order, wang).id);
    graph.error = null;
    await h.service.retryQuoteRequests();
    assert.equal(quoteOf(order, wang).status, 'requested');
  });

  test('what a supplier writes back is shown with the order and emailed, but never taken as a price', async () => {
    const order = await newOrder();
    h.mails.length = 0;
    await write(wang, '3.75 each <b>ok</b>', { context: { id: lastTo(wang).id } });
    await eventually(() => assert.equal(h.mails.length, 1));
    assert.match(h.mails[0].subject, new RegExp(`Wang wrote on WhatsApp \\(order ${order.name}\\)`));
    assert.match(h.mails[0].text, /3\.75 each/);
    const page = await orderPage(order);
    assert.match(page, /Wang wrote on WhatsApp.*3\.75 each &lt;b&gt;ok/);
    assert.doesNotMatch(page, /may be about another order/);
    assert.equal(quoteOf(order, wang).status, 'requested');
  });

  test('Meta delivering the same reply twice makes no difference', async () => {
    await newOrder();
    h.mails.length = 0;
    await write(wang, 'hello', { id: 'wamid.same' });
    await write(wang, 'hello', { id: 'wamid.same' });
    await eventually(() => assert.equal(h.mails.length, 1));
    assert.equal(h.repo.listWhatsAppMessages({ direction: 'in' }).length, 1);
  });

  test('a loose reply goes to the latest order, marked as unsure when it could be about another', async () => {
    const first = await newOrder();
    const second = await newOrder();
    await write(wang, '4 dollars');
    assert.match(await orderPage(second), /4 dollars.*may be about another order/);
    assert.doesNotMatch(await orderPage(first), /4 dollars/);

    await write(wang, 'for the first one: 5', { context: { id: graph.sent.find((m) => m.to === wang.phone).id } });
    const page = await orderPage(first);
    assert.match(page, /for the first one: 5/);
    assert.doesNotMatch(page, /may be about another order/);
  });

  test('replies from people who hide their phone number are still recognised', async () => {
    const order = await newOrder();
    await report(lastTo(wang), 'delivered', { recipient_user_id: 'CN.123' });
    await postWhatsApp(server.base, { messages: [{ from_user_id: 'CN.123', id: 'wamid.u1', type: 'text', text: { body: 'price 4' } }] });
    assert.match(await orderPage(order), /Wang wrote on WhatsApp.*price 4/);
  });

  test('a supplier who writes first is recognised by their number', async () => {
    await write(ali, 'Hello, we have new lamps');
    await eventually(() => assert.match(h.mails.at(-1).subject, /Ali wrote on WhatsApp/));
    const dashboard = await (await fetch(`${server.base}/admin`, { headers: h.login })).text();
    assert.match(dashboard, /Hello, we have new lamps/);
  });

  test('a stranger is asked which order they mean, once, and no store sees the message', async () => {
    const answers = [];
    graph.routes['POST 1065/messages'] = (data) => (answers.push(data), { messages: [{ id: 'wamid.reply' }] });
    await write({ phone: '+15550001111' }, 'Do you sell lamps?');
    await write({ phone: '+15550001111' }, 'Hello?');
    await eventually(() => assert.equal(answers.length, 1));
    assert.equal(answers[0].to, '15550001111');
    assert.match(answers[0].text.body, /could not tell which order/);
    assert.equal(h.mails.length, 0);
    assert.equal(h.repo.listWhatsAppMessages({ direction: 'in' }).length, 0);
  });

  test('voice messages, photos, edits and reactions are not silently dropped', async () => {
    const order = await newOrder();
    await write(wang, '', { type: 'audio', audio: { id: '1' } });
    await write(wang, '', { type: 'image', image: { id: '2', caption: 'our price list' } });
    await write(wang, '', { type: 'unsupported', unsupported: { type: 'edit' } });
    await write(wang, '', { type: 'reaction', reaction: { message_id: lastTo(wang).id, emoji: '👍' } });
    await write(wang, '', { type: 'location', location: { latitude: 1, longitude: 2 } });
    const page = await orderPage(order);
    for (const expected of ['[voice message]', '[photo] our price list', 'ask them what it says now', '👍', '[location]']) {
      assert.ok(page.includes(expected), expected);
    }
  });

  test('only genuine webhooks for our own number are accepted', async () => {
    const order = await newOrder();
    const statuses = [{ id: lastTo(wang).id, status: 'read' }];
    assert.equal((await postWhatsApp(server.base, { statuses }, { secret: 'wrong' })).status, 401);
    assert.equal((await postWhatsApp(server.base, { statuses }, { phoneNumberId: '999' })).status, 200);
    assert.doesNotMatch(await orderPage(order), /WhatsApp: read/);

    const verify = (token) =>
      fetch(`${server.base}/webhooks/whatsapp?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${token}`);
    const res = await verify(h.config.whatsapp.verifyToken);
    assert.equal(await res.text(), '1158201444');
    assert.match(res.headers.get('content-type'), /text\/plain/);
    assert.equal((await verify('guess')).status, 403);
  });

  test('before WhatsApp is connected, the dashboard says what is missing', async () => {
    await server.close();
    await start({ WHATSAPP_ACCESS_TOKEN: '' });
    const order = await newOrder();
    assert.equal(graph.calls.length, 0);
    assert.match(await orderPage(order), /WhatsApp is not working on our side/);
    const dashboard = await (await fetch(`${server.base}/admin`, { headers: h.login })).text();
    assert.match(dashboard, /WhatsApp is not switched on here yet/);
  });

  test('suppliers are added with a full international number', async () => {
    const add = async (fields) => {
      const res = await fetch(`${server.base}/admin/suppliers`, {
        method: 'POST',
        headers: h.login,
        body: form({ name: 'New', dispatch_method: 'whatsapp', ...fields }),
        redirect: 'manual',
      });
      return new URL(res.headers.get('location'), server.base);
    };
    assert.match((await add({})).searchParams.get('err'), /need a WhatsApp number/);
    assert.match((await add({ phone: '0300 1234567' })).searchParams.get('err'), /country code/);
    const page = await add({ phone: '+44 (0)7700 900123' });
    assert.equal(h.repo.getSupplier(Number(page.pathname.split('/').pop())).phone, '+447700900123');
  });

  test('without the WhatsApp API, a message you send yourself opens ready to go', async () => {
    h.repo.updateSupplier(wang.id, { dispatch_method: 'manual' });
    const order = await newOrder();
    assert.equal(graph.sent.length, 1, 'only Ali is messaged automatically');
    const [, link] = (await orderPage(order)).match(/href="(https:\/\/wa\.me\/8613800138000\?text=[^"]+)"/);
    assert.match(
      new URL(link.replace(/&amp;/g, '&')).searchParams.get('text'),
      /Hello Wang,\n\nMug & Co\. has a new order\. Please send your best price/,
    );
  });
});

test('phone numbers are understood however they are written, but never guessed', () => {
  for (const written of ['+92 300 1234567', '0092-300-1234567', '+92 (0) 300 123 4567', ' +923001234567 ']) {
    assert.equal(normalizePhone(written), '+923001234567', written);
  }
  for (const wrong of ['0300 1234567', '923001234567', '+92', 'call me', '+92 300 1234567 ext 4'])
    assert.throws(() => normalizePhone(wrong), /country code/, wrong);
  assert.equal(normalizePhone('  '), null);
  assert.equal(chatLink('+923001234567', 'a & b'), 'https://wa.me/923001234567?text=a%20%26%20b');
});

test('long orders still fit in a WhatsApp message, and say that something was left out', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({
    quantity: i + 1,
    supplier_sku: `CODE-${i}`,
    title: 'Très long\nproduct\tname 😀'.repeat(5),
  }));
  const long = 'x'.repeat(255);
  const data = {
    supplier: { name: long },
    reference: '#1048-Q31',
    currency: 'USD',
    items,
    deliver_to: { address1: `${long}\n\n\n${long}`, address2: long },
    ship_to: { name: long, address1: long, phone: long },
    items_cost: 1,
    shipping_cost: 2,
    total_cost: 3,
    note: `${long}\nleave at\tdoor`,
    store: { name: 'Mug & Co.' },
    quote_url: 'https://x.example/store/abc123/supplier/quotes/31?token=ab',
    portal_url: 'https://x.example/store/abc123/supplier/orders/8?token=ab',
  };
  for (const kind of Object.keys(TEMPLATES)) {
    const { text, values } = buildMessage(kind, data, long);
    assert.ok(text.length <= 1024, `${kind} is ${text.length} long`);
    assert.ok(text.length > 700, `${kind} uses the room there is`);
    for (const value of values) assert.ok(value && !/[\n\t]| {5,}|\{\{/.test(value), value);
    assert.match(text, /1 x CODE-0 .*; and \d+ MORE, tap the button/);
  }
  const { text, code } = buildMessage('quote_request', { ...data, items: items.slice(0, 1), deliver_to: {}, currency: null });
  assert.doesNotMatch(text, /MORE|undefined|null/);
  assert.equal(pageForCode(code), '/store/abc123/supplier/quotes/31?token=ab');
});

test('templates follow the rules Meta rejects submissions for', () => {
  for (const { name, components } of templateDefinitions('https://shop.example')) {
    const [body, buttons] = components;
    const numbers = [...body.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
    assert.deepEqual(
      numbers,
      numbers.map((_, i) => i + 1),
      `${name}: variables in order`,
    );
    assert.equal(body.example.body_text[0].length, numbers.length, `${name}: one example per variable`);
    assert.doesNotMatch(body.text, /^\{\{|\}\}$|\}\}\s*\{\{/, `${name}: no variable at the start or end, or next to another`);
    assert.doesNotMatch(body.example.body_text[0].join(), /[#$%]/, name);
    assert.match(name, /^[a-z_]+$/);
    assert.equal(buttons.buttons[0].url, 'https://shop.example/s/{{1}}');
    assert.ok(buttons.buttons[0].text.length <= 25);
  }
});

describe('npm run setup-whatsapp', () => {
  function setup({ env = {}, templates = [], number = { status: 'CONNECTED' }, token = {} } = {}) {
    const graph = fakeGraph();
    const lines = [];
    const config = loadConfig({ APP_SECRET: 'x'.repeat(20), PUBLIC_URL: 'https://shop.example', ...WHATSAPP_ENV, ...env });
    graph.routes = {
      'GET debug_token': () => ({
        data: { is_valid: true, expires_at: 0, scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'], ...token },
      }),
      'GET 1065': () => ({ display_phone_number: '+1 555 078 3881', verified_name: 'My Shop', ...number }),
      'POST 1065/register': () => ((number.status = 'CONNECTED'), { success: true }),
      'GET 1022/message_templates': () => ({ data: templates }),
      'POST 1022/message_templates': (t) => (
        templates.push({ ...t, id: `t${templates.length}`, status: 'PENDING' }), { ...templates.at(-1) }
      ),
      'POST 777/subscriptions': () => ({ success: true }),
      'POST 1022/subscribed_apps': () => ({ success: true }),
    };
    const run = async (options = {}) => {
      lines.length = 0;
      graph.calls.length = 0;
      const client = createWhatsAppClient(config.whatsapp, { fetchImpl: graph.fetch });
      return setUpWhatsApp({ client, config, print: (line) => lines.push(line), ...options });
    };
    return { run, graph, lines, templates, config, output: () => lines.join('\n') };
  }
  const posts = (graph) => graph.calls.filter((c) => c.method === 'POST').map((c) => c.path);

  test('submits the messages once, connects the webhook, and reports ready after approval', async () => {
    const s = setup();
    assert.equal(await s.run(), false);
    assert.equal(s.templates.length, 3);
    assert.match(s.output(), /supplier_price_request: Meta is reviewing it/);
    const subscription = s.graph.calls.find((c) => c.path === '777/subscriptions');
    assert.equal(subscription.token, '777|app-secret');
    assert.equal(subscription.data.callback_url, 'https://shop.example/webhooks/whatsapp');
    assert.equal(subscription.data.verify_token, s.config.whatsapp.verifyToken);

    for (const template of s.templates) template.status = 'APPROVED';
    assert.equal(await s.run(), true);
    assert.match(s.output(), /Ready\./);
    assert.deepEqual(posts(s.graph), ['777/subscriptions', '1022/subscribed_apps'], 'nothing is submitted twice');
  });

  test('a new server address updates the button in approved messages', async () => {
    const templates = templateDefinitions('https://old.example').map((t, i) => ({ ...t, id: `t${i}`, status: 'APPROVED' }));
    const s = setup({ templates });
    for (const { id } of templates) s.graph.routes[`POST ${id}`] = () => ({ success: true });
    assert.equal(await s.run(), false);
    const edit = s.graph.calls.find((c) => c.path === 't0');
    assert.equal(edit.data.components[1].buttons[0].url, 'https://shop.example/s/{{1}}');
  });

  test('explains what is wrong instead of failing later', async () => {
    let s = setup({ env: { WHATSAPP_APP_SECRET: '' } });
    assert.equal(await s.run(), false);
    assert.match(s.output(), /WHATSAPP_APP_SECRET/);
    assert.equal(s.graph.calls.length, 0);

    s = setup({ env: { PUBLIC_URL: 'http://localhost:3000' } });
    await s.run();
    assert.match(s.output(), /public https/);

    s = setup({ token: { scopes: ['whatsapp_business_messaging'], expires_at: 1798761600 } });
    await s.run();
    assert.match(s.output(), /lacks the permission whatsapp_business_management/);

    s = setup({ token: { expires_at: 1798761600 } });
    await s.run();
    assert.match(s.output(), /works until 2027-01-01/);

    s = setup({
      templates: [{ ...templateDefinitions('https://shop.example')[0], id: 't0', status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' }],
    });
    s.graph.routes['POST 777/subscriptions'] = () => [{ error: { code: 2200, message: '(#2200) Callback verification failed' } }, 400];
    await s.run();
    assert.match(s.output(), /REJECTED \(INVALID_FORMAT\)/);
    assert.match(s.output(), /Callback verification failed[\s\S]*server must be running/);
  });

  test('tells a wrong app secret apart from an expired access token', async () => {
    const s = setup();
    s.graph.routes['GET debug_token'] = () => [{ error: { code: 190, message: 'Error validating application.' } }, 400];
    s.graph.routes['GET 1065'] = () => [{ error: { code: 190, message: 'Session has expired' } }, 400];
    assert.equal(await s.run(), false);
    assert.match(s.output(), /does not accept WHATSAPP_APP_ID with WHATSAPP_APP_SECRET/);
    assert.match(s.output(), /access token no longer works.*Session has expired/);
  });

  test('registers the number with a PIN when asked', async () => {
    const s = setup({ number: { status: 'PENDING' } });
    await s.run();
    assert.match(s.output(), /--pin=123456/);
    assert.ok(!posts(s.graph).includes('1065/register'));
    await s.run({ pin: '135790' });
    assert.equal(s.graph.calls.find((c) => c.path === '1065/register').data.pin, '135790');
    assert.match(s.output(), /Sending from \+1 555 078 3881 \(My Shop\)/);
  });
});
