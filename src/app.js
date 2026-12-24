import { fileURLToPath } from 'node:url';
import express from 'express';
import { createConnector } from './shopify/connect.js';
import { accountRouter, createAccountMails } from './web/account.js';
import { adminRouter } from './web/admin.js';
import { landingPage } from './web/pages/landing.js';
import { privacyPage } from './web/pages/privacy.js';
import { createSessions, neverCache, sameOriginPosts, securityHeaders } from './web/security.js';
import { shopifyRouter } from './web/shopify.js';
import { supplierApiRouter, supplierPortalRouter } from './web/supplier.js';
import { verifyWhatsAppSignature } from './whatsapp/client.js';
import { createWhatsAppInbox } from './whatsapp/inbox.js';
import { pageForCode } from './whatsapp/templates.js';

const ASSETS = fileURLToPath(new URL('./web/assets', import.meta.url));

/** The website: public pages, accounts, each store's dashboard and supplier pages, and what Shopify and WhatsApp call. */
export function createApp({ accounts, tenants, mailer, whatsapp, config, logger, fetchImpl, sleep }) {
  const sessions = createSessions({ accounts, config });
  const mails = createAccountMails({ accounts, mailer, config, logger });
  const connector = createConnector({ accounts, tenants, config, logger, fetchImpl, sleep });
  const platform = { accounts, tenants, connector, mails, mailer, whatsapp, sessions, config, logger };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(securityHeaders(config));

  app.get('/health', (req, res) => res.json({ ok: true }));
  // The rest is checked for changes on every visit, so an update never mixes old styles with new pages.
  app.use('/assets/fonts', express.static(`${ASSETS}/fonts`, { maxAge: '1y', immutable: true }));
  app.use('/assets', express.static(ASSETS));

  // ---- what Shopify and WhatsApp call --------------------------------------------

  app.use('/shopify', sessions.load);
  app.use(shopifyRouter(platform));

  // Meta checks the address once, when the webhook is set up.
  app.get('/webhooks/whatsapp', (req, res) => {
    if (req.query['hub.mode'] !== 'subscribe' || req.query['hub.verify_token'] !== config.whatsapp.verifyToken) return res.sendStatus(403);
    res.type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
  });

  const receiveWhatsApp = createWhatsAppInbox({ accounts, tenants, client: whatsapp, config, logger });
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

  // ---- suppliers -----------------------------------------------------------------

  // Where the buttons in our WhatsApp messages point.
  app.get('/s/:code', (req, res) => {
    const page = pageForCode(req.params.code);
    if (!page) return res.status(404).send('Not found');
    res.redirect(302, page);
  });

  // Each store has its own set of pages, made once.
  const pagesOf = new WeakMap();
  function pages(id) {
    const tenant = tenants.get(id);
    if (!pagesOf.has(tenant)) {
      pagesOf.set(tenant, { admin: adminRouter(tenant, platform), portal: supplierPortalRouter(tenant), api: supplierApiRouter(tenant) });
    }
    return pagesOf.get(tenant);
  }
  const ofStore = (name) => (req, res, next) => {
    const account = accounts.byKey(req.params.key);
    if (!account) return next();
    pages(account.id)[name](req, res, next);
  };
  app.use('/store/:key/api/supplier', neverCache, express.json({ limit: '2mb' }), ofStore('api'));
  app.use('/store/:key/supplier', neverCache, express.urlencoded({ extended: false }), ofStore('portal'));

  // ---- people with an account --------------------------------------------------------

  app.use(sessions.load);
  app.get('/', (req, res) => res.send(landingPage({ signedIn: Boolean(req.account), deleted: Boolean(req.query.deleted) })));
  app.get('/privacy', (req, res) => res.send(privacyPage({ signedIn: Boolean(req.account), config })));

  app.use(sameOriginPosts, express.urlencoded({ extended: false, limit: '2mb' }));
  app.use('/admin', neverCache, (req, res, next) => {
    if (!req.account) {
      const next = req.method === 'GET' ? `?next=${encodeURIComponent(req.originalUrl)}` : '';
      return res.redirect(303, `/login${next}`);
    }
    pages(req.account.id).admin(req, res, next);
  });
  app.use(accountRouter(platform));

  app.use((req, res) => res.status(404).send('Not found'));
  app.use((err, req, res, next) => {
    logger.error(`${req.method} ${req.path} failed: ${err.stack || err.message}`);
    if (res.headersSent) return next(err);
    const status = err.status || err.statusCode || 500;
    if (req.path.includes('/api/')) return res.status(status).json({ error: status === 500 ? 'internal error' : err.message });
    res.status(status).send(status === 500 ? 'Something went wrong on our side. Please try again in a moment.' : err.message);
  });

  return app;
}
