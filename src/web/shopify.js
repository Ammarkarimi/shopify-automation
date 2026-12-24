import express, { Router } from 'express';
import { normalizeShopDomain, verifyShopifyQuery } from '../shopify/auth.js';
import { ConnectError } from '../shopify/connect.js';
import { verifyShopifyWebhook } from '../shopify/webhooks.js';

const ORDER_TOPICS = new Set(['orders/create', 'orders/paid', 'orders/updated']);

/** Everything Shopify itself calls: order messages, privacy requests, and the way back after approving our app. */
export function shopifyRouter({ accounts, tenants, connector, mailer, config, logger }) {
  const router = Router();
  // Shopify signs the exact bytes it sends, so parse the JSON ourselves.
  const rawBody = express.raw({ type: '*/*', limit: '5mb' });
  const parse = (req) => {
    try {
      return JSON.parse(req.body.toString('utf8'));
    } catch {
      return null;
    }
  };

  // ---- one store's orders ----------------------------------------------------

  router.post('/webhooks/shopify/:key', rawBody, (req, res) => {
    const account = accounts.byKey(req.params.key);
    const connection = account && accounts.shopify(account.id);
    if (!connection?.connected) return res.status(404).send('no store is connected here');
    const secret = connection.method === 'oauth' ? config.shopify.clientSecret : connection.credentials.clientSecret;
    const shop = req.get('X-Shopify-Shop-Domain');
    if (!verifyShopifyWebhook(req.body, req.get('X-Shopify-Hmac-Sha256'), secret) || (shop && shop !== connection.shop)) {
      logger.warn(`Rejected a Shopify webhook for store ${account.key}: invalid signature or another shop.`);
      return res.status(401).send('invalid signature');
    }
    const { repo, service, logger: log } = tenants.get(account.id);
    const topic = req.get('X-Shopify-Topic');
    const webhookId = req.get('X-Shopify-Webhook-Id');
    if (webhookId && !repo.recordWebhook(webhookId, topic)) return res.status(200).send('duplicate');

    const payload = parse(req);
    if (!payload) return res.status(400).send('invalid JSON');

    try {
      if (ORDER_TOPICS.has(topic)) {
        const { order } = service.ingestShopifyOrder(payload);
        // Answer Shopify within its 5 second limit; routing and supplier calls continue in the background.
        // If the process dies first, the background job picks the order up again.
        if (order.status === 'received') {
          service.processOrder(order.id).catch((err) => log.error(`Routing order ${order.id} failed: ${err.stack}`));
        }
      } else if (topic === 'orders/cancelled') {
        service.cancelShopifyOrder(payload).catch((err) => log.error(`Cancelling order ${payload.id} failed: ${err.stack}`));
      } else if (topic === 'app/uninstalled') {
        // Delivered late, after the store was connected again? Then it no longer counts.
        const at = Date.parse(req.get('X-Shopify-Triggered-At') || '') || Date.now();
        if (at >= Date.parse(`${connection.updated_at.replace(' ', 'T')}Z`)) uninstalled(account, connection);
      } else {
        log.debug(`Ignoring Shopify webhook topic ${topic}`);
      }
    } catch (err) {
      // Let Shopify retry this delivery.
      if (webhookId) repo.forgetWebhook(webhookId);
      throw err;
    }
    res.status(200).send('ok');
  });

  function uninstalled(account, { shop }) {
    accounts.disconnectShopify(account.id, `The app was removed from ${shop}, so new orders no longer arrive here.`);
    tell(
      account,
      'Your Shopify store is disconnected',
      `The app was removed from ${shop}, so new orders no longer arrive.\n\nIf you did not mean to do that, connect the store again: ${config.publicUrl}/admin/shopify\n`,
    );
  }

  function tell(account, subject, text) {
    const { alertEmail, storeName } = tenants.get(account.id).config;
    if (!mailer || !alertEmail) return logger.warn(`Could not email store ${account.key}: ${subject}`);
    mailer
      .sendMail({ to: alertEmail, subject: `[${storeName}] ${subject}`, text })
      .catch((err) => logger.error(`Could not email store ${account.key}: ${err.message}`));
  }

  // ---- privacy requests (Shopify requires these of our own app) --------------------

  router.post('/webhooks/shopify', rawBody, (req, res) => {
    if (!verifyShopifyWebhook(req.body, req.get('X-Shopify-Hmac-Sha256'), config.shopify.clientSecret)) {
      return res.status(401).send('invalid signature');
    }
    const payload = parse(req);
    if (!payload) return res.status(400).send('invalid JSON');
    const topic = req.get('X-Shopify-Topic');
    const shop = normalizeShopDomain(payload.shop_domain);
    for (const account of shop ? accounts.accountsForShop(shop) : []) {
      const { repo } = tenants.get(account.id);
      if (topic === 'customers/redact') {
        repo.redactOrders(payload.orders_to_redact || []);
      } else if (topic === 'shop/redact' && !account.connected) {
        // Sent two days after our app was removed. If the store is back by now, its data is in use again.
        repo.redactOrders();
        accounts.forgetShopify(account.id);
      } else if (topic === 'customers/data_request') {
        const orders = (payload.orders_requested || []).map((id) => repo.getOrderByShopifyId(id)).filter(Boolean);
        tell(
          account,
          'A customer asked for their data',
          `A customer of ${shop} asked which data is stored about them. This is what we hold. Please pass it on to them:\n\n${
            orders
              .map((o) => `Order ${o.name}\nEmail: ${o.email || '-'}\nAddress: ${o.shipping_address || '-'}\nNote: ${o.note || '-'}`)
              .join('\n\n') || 'Nothing.'
          }\n\nCustomer: ${payload.customer?.email || payload.customer?.id || 'unknown'}\n`,
        );
      }
    }
    res.status(200).send('ok');
  });

  // ---- connecting with one click -----------------------------------------------

  // Where Shopify sends people who open our app from their Shopify admin.
  router.get('/shopify/install', (req, res) => {
    const shop = normalizeShopDomain(req.query.shop);
    res.redirect(shop ? `/admin/shopify?shop=${shop}` : '/admin/shopify');
  });

  // Back from Shopify's approval page.
  router.get('/shopify/callback', async (req, res) => {
    const fail = (message) => res.redirect(303, `/admin/shopify?err=${encodeURIComponent(message)}`);
    if (!verifyShopifyQuery(req.query, config.shopify.clientSecret)) {
      return fail(
        req.query.error ? 'You did not approve the connection in Shopify.' : 'Shopify did not confirm the connection. Please try again.',
      );
    }
    const shop = normalizeShopDomain(req.query.shop);
    // The state proves that this account started the connection, for this very store, a moment ago.
    const state = accounts.takeToken(req.query.state, 'shopify');
    if (!req.account || state?.account_id !== req.account.id || state.data !== shop || !req.query.code) {
      return fail('The connection took too long or was started somewhere else. Please try again.');
    }
    try {
      await connector.withCode(req.account, { shop, code: req.query.code });
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
      return fail(err.message);
    }
    const { problem } = accounts.shopify(req.account.id);
    if (problem) return fail(problem);
    res.redirect(303, `/admin?msg=${encodeURIComponent(`${shop} is connected. New orders will show up here on their own.`)}`);
  });

  return router;
}
