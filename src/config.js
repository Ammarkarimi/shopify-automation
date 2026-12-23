import { createHmac } from 'node:crypto';

// All settings come from environment variables (see .env.example).

function num(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (Number.isNaN(n)) throw new Error(`Expected a number, got "${value}"`);
  return n;
}

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function oneOf(name, value, options) {
  if (value === undefined || value === '') return options[0];
  if (!options.includes(value)) throw new Error(`${name} must be one of: ${options.join(', ')} (got "${value}")`);
  return value;
}

export function loadConfig(env = process.env) {
  const port = num(env.PORT, 3000);
  return {
    port,
    publicUrl: (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    databasePath: env.DATABASE_PATH || './data/platform.db',
    // Signs supplier portal links. Must stay stable, or links already emailed stop working.
    appSecret: env.APP_SECRET || '',
    logLevel: env.LOG_LEVEL || 'info',

    shopify: {
      shop: env.SHOPIFY_SHOP || '', // your-store.myshopify.com
      // Dev Dashboard apps (all new apps since 2026): client ID + secret.
      clientId: env.SHOPIFY_CLIENT_ID || '',
      clientSecret: env.SHOPIFY_CLIENT_SECRET || '',
      // Older custom apps created in the Shopify admin: a fixed shpat_ token.
      accessToken: env.SHOPIFY_ADMIN_TOKEN || '',
      apiVersion: env.SHOPIFY_API_VERSION || '2026-10',
      // Webhooks subscribed through the API are signed with the app's client secret.
      webhookSecret: env.SHOPIFY_WEBHOOK_SECRET || env.SHOPIFY_CLIENT_SECRET || '',
      locationId: env.SHOPIFY_LOCATION_ID || '', // needed only for inventory sync
      notifyCustomer: bool(env.SHOPIFY_NOTIFY_CUSTOMER, true),
    },

    admin: {
      user: env.ADMIN_USER || 'admin',
      password: env.ADMIN_PASSWORD || '',
      email: env.ADMIN_EMAIL || '',
    },

    email: {
      smtpUrl: env.SMTP_URL || '',
      from: env.EMAIL_FROM || 'orders@example.com',
    },

    // Meta's WhatsApp Cloud API; see "WhatsApp" in the README for where each value comes from.
    whatsapp: {
      accessToken: env.WHATSAPP_ACCESS_TOKEN || '',
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
      businessAccountId: env.WHATSAPP_BUSINESS_ACCOUNT_ID || '',
      appId: env.WHATSAPP_APP_ID || '',
      appSecret: env.WHATSAPP_APP_SECRET || '', // verifies delivery reports and replies
      apiVersion: env.WHATSAPP_API_VERSION || 'v27.0',
      // Meta repeats this when it checks our webhook address. Nobody has to choose or copy it.
      verifyToken: createHmac('sha256', env.APP_SECRET || '')
        .update('whatsapp-webhook')
        .digest('hex')
        .slice(0, 40),
    },

    orders: {
      // Unpaid orders (e.g. cash on delivery) are held until Shopify marks them paid.
      processUnpaid: bool(env.PROCESS_UNPAID_ORDERS, false),
    },

    // How a supplier is picked for each order:
    //  quotes - ask every supplier for a price, compare, and let a person choose
    //  auto   - pick automatically from the price lists, without asking anyone
    supplierSelection: oneOf('SUPPLIER_SELECTION', env.SUPPLIER_SELECTION, ['quotes', 'auto']),

    quotes: {
      // After this long, stop waiting for suppliers that have not answered (0 = wait for everyone).
      deadlineHours: num(env.QUOTE_DEADLINE_HOURS, 24),
    },

    routing: {
      weights: {
        cost: num(env.ROUTING_WEIGHT_COST, 0.5),
        speed: num(env.ROUTING_WEIGHT_SPEED, 0.3),
        reliability: num(env.ROUTING_WEIGHT_RELIABILITY, 0.2),
      },
    },

    jobs: {
      enabled: bool(env.JOBS_ENABLED, true),
      intervalSeconds: num(env.JOBS_INTERVAL_SECONDS, 60),
      maxDispatchAttempts: num(env.MAX_DISPATCH_ATTEMPTS, 3),
      // A supplier that has not accepted a purchase order in this time loses it: you choose again (quotes) or the next best one gets it (auto).
      supplierAckTimeoutHours: num(env.SUPPLIER_ACK_TIMEOUT_HOURS, 48),
      inventorySyncMinutes: num(env.INVENTORY_SYNC_MINUTES, 30),
    },

    inventory: {
      // Quantity published to Shopify for offers whose stock the supplier did not report.
      unknownStockQuantity: num(env.UNKNOWN_STOCK_QUANTITY, 100),
    },
  };
}

// Names of the WhatsApp settings that are still empty.
export function missingWhatsAppSettings({ whatsapp }) {
  return [
    ['WHATSAPP_ACCESS_TOKEN', whatsapp.accessToken],
    ['WHATSAPP_PHONE_NUMBER_ID', whatsapp.phoneNumberId],
    ['WHATSAPP_BUSINESS_ACCOUNT_ID', whatsapp.businessAccountId],
    ['WHATSAPP_APP_ID', whatsapp.appId],
    ['WHATSAPP_APP_SECRET', whatsapp.appSecret],
  ].flatMap(([name, value]) => (value ? [] : [name]));
}

export function configProblems(config, { usesWhatsApp = false } = {}) {
  const problems = [];
  if (!config.appSecret || config.appSecret.length < 16) {
    problems.push('APP_SECRET must be set to a random string of at least 16 characters.');
  }
  if (!config.admin.password) problems.push('ADMIN_PASSWORD is not set; the admin dashboard is disabled.');
  const { shopify } = config;
  if (!shopify.webhookSecret)
    problems.push('SHOPIFY_CLIENT_SECRET (or SHOPIFY_WEBHOOK_SECRET) is not set; Shopify webhooks will be rejected.');
  if (!shopify.shop || !(shopify.accessToken || (shopify.clientId && shopify.clientSecret))) {
    problems.push('Shopify API access is not set up (SHOPIFY_SHOP + SHOPIFY_CLIENT_ID/SECRET); tracking numbers will not reach Shopify.');
  }
  if (!config.email.smtpUrl) problems.push('SMTP_URL is not set; email suppliers and admin alerts cannot be emailed.');
  const missing = missingWhatsAppSettings(config);
  if (missing.length && (usesWhatsApp || missing.length < 5)) {
    problems.push(`WhatsApp is not connected; suppliers on WhatsApp cannot be reached. Not set: ${missing.join(', ')}.`);
  }
  return problems;
}
