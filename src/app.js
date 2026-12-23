import express from 'express';
import { verifyShopifyWebhook } from './shopify/webhooks.js';
import { adminRouter } from './web/admin.js';
import { supplierApiRouter, supplierPortalRouter } from './web/supplier.js';
import { verifyWhatsAppSignature } from './whatsapp/client.js';
import { createWhatsAppInbox } from './whatsapp/inbox.js';
import { pageForCode } from './whatsapp/templates.js';

const ORDER_TOPICS = new Set(['orders/create', 'orders/paid', 'orders/updated']);

export function createApp(deps) {
  const { repo, service, config, logger } = deps;
  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/', (req, res) => res.redirect('/admin'));

  // Shopify needs the exact raw body to verify the signature, so parse JSON ourselves.
  app.post('/webhooks/shopify', express.raw({ type: '*/*', limit: '5mb' }), (req, res) => {
    if (!verifyShopifyWebhook(req.body, req.get('X-Shopify-Hmac-Sha256'), config.shopify.webhookSecret)) {
      logger.warn('Rejected a Shopify webhook with an invalid signature.');
      return res.status(401).send('invalid signature');
    }
    const topic = req.get('X-Shopify-Topic');
    const webhookId = req.get('X-Shopify-Webhook-Id');
    if (webhookId && !repo.recordWebhook(webhookId, topic)) return res.status(200).send('duplicate');

    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).send('invalid JSON');
    }

    try {
      if (ORDER_TOPICS.has(topic)) {
        const { order } = service.ingestShopifyOrder(payload);
        // Answer Shopify within its 5 second limit; routing and supplier calls continue in the background.
        // If the process dies first, the background job picks the order up again.
        if (order.status === 'received') {
          service.processOrder(order.id).catch((err) => logger.error(`Routing order ${order.id} failed: ${err.stack}`));
        }
      } else if (topic === 'orders/cancelled') {
        service.cancelShopifyOrder(payload).catch((err) => logger.error(`Cancelling order ${payload.id} failed: ${err.stack}`));
      } else {
        logger.debug(`Ignoring Shopify webhook topic ${topic}`);
      }
    } catch (err) {
      // Let Shopify retry this delivery.
      if (webhookId) repo.forgetWebhook(webhookId);
      throw err;
    }
    res.status(200).send('ok');
  });

  // Meta checks the address once, when the webhook is set up.
  app.get('/webhooks/whatsapp', (req, res) => {
    if (req.query['hub.mode'] !== 'subscribe' || req.query['hub.verify_token'] !== config.whatsapp.verifyToken) return res.sendStatus(403);
    res.type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
  });

  const receiveWhatsApp = createWhatsAppInbox(deps);
  app.post('/webhooks/whatsapp', express.raw({ type: '*/*', limit: '5mb' }), (req, res) => {
    if (!verifyWhatsAppSignature(req.body, req.get('X-Hub-Signature-256'), config.whatsapp.appSecret)) {
      logger.warn('Rejected a WhatsApp webhook with an invalid signature. Check WHATSAPP_APP_SECRET.');
      return res.status(401).send('invalid signature');
    }
    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).send('invalid JSON');
    }
    // Everything is stored by now; emails and new attempts continue in the background.
    for (const work of receiveWhatsApp(payload)) {
      work.catch((err) => logger.error(`Handling a WhatsApp update failed: ${err.stack}`));
    }
    res.status(200).send('ok');
  });

  // Where the buttons in our WhatsApp messages point.
  app.get('/s/:code', (req, res) => {
    const page = pageForCode(req.params.code);
    if (!page) return res.status(404).send('Not found');
    res.redirect(302, page);
  });

  app.use('/api/supplier', express.json({ limit: '2mb' }), supplierApiRouter(deps));
  app.use('/supplier', express.urlencoded({ extended: false }), supplierPortalRouter(deps));
  app.use('/admin', express.urlencoded({ extended: false, limit: '2mb' }), adminRouter(deps));

  app.use((req, res) => res.status(404).send('Not found'));
  app.use((err, req, res, next) => {
    logger.error(`${req.method} ${req.path} failed: ${err.stack || err.message}`);
    if (res.headersSent) return next(err);
    const status = err.status || err.statusCode || 500;
    if (req.path.startsWith('/api/')) return res.status(status).json({ error: status === 500 ? 'internal error' : err.message });
    res.status(status).send(status === 500 ? 'Something went wrong. Check the server logs.' : err.message);
  });

  return app;
}
