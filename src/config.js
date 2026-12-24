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
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  return {
    port,
    publicUrl,
    // Holds accounts.db and one database per account.
    dataDir: env.DATA_DIR || './data',
    // Signs supplier links and encrypts Shopify keys. Must stay the same, or both stop working.
    appSecret: env.APP_SECRET || '',
    logLevel: env.LOG_LEVEL || 'info',
    // How many proxies (such as the hosting company's HTTPS server) stand in front of this one.
    trustProxy: num(env.TRUST_PROXY, publicUrl.startsWith('https:') ? 1 : 0),
    // Shown on the privacy page.
    supportEmail: env.SUPPORT_EMAIL || '',
    // So that one account cannot run up the WhatsApp bill or get the email address blocked.
    messagesPerDay: num(env.MESSAGES_PER_DAY, 300),

    shopify: {
      // Our own Shopify app, which lets people connect their store with one click. Without it they connect with their own keys.
      clientId: env.SHOPIFY_CLIENT_ID || '',
      clientSecret: env.SHOPIFY_CLIENT_SECRET || '',
      apiVersion: env.SHOPIFY_API_VERSION || '2026-10',
      notifyCustomer: bool(env.SHOPIFY_NOTIFY_CUSTOMER, true),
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
      // Unpaid orders (e.g. cash on delivery) are held until Shopify marks them paid. Each account can change this.
      processUnpaid: bool(env.PROCESS_UNPAID_ORDERS, false),
    },

    // How a supplier is picked for each order:
    //  quotes - ask every supplier for a price, compare, and let a person choose
    //  auto   - pick automatically from the price lists, without asking anyone
    supplierSelection: oneOf('SUPPLIER_SELECTION', env.SUPPLIER_SELECTION, ['quotes', 'auto']),

    quotes: {
      // After this long, stop waiting for suppliers that have not answered (0 = wait for everyone). Each account can change this.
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

// For the server log at start-up. People with an account see their own steps on the dashboard instead.
export function configProblems(config) {
  const problems = [];
  if (!config.publicUrl.startsWith('https:')) {
    problems.push(`PUBLIC_URL is ${config.publicUrl}. Shopify and WhatsApp can only reach a public https:// address.`);
  }
  if (!config.shopify.clientId || !config.shopify.clientSecret) {
    problems.push('SHOPIFY_CLIENT_ID/SECRET are not set; stores can only be connected with their own keys, not with one click.');
  }
  if (!config.email.smtpUrl) {
    problems.push('SMTP_URL is not set; no email is sent: no address confirmation, password reset, alerts or price requests by email.');
  }
  const missing = missingWhatsAppSettings(config);
  if (missing.length) problems.push(`WhatsApp is not connected; suppliers on WhatsApp cannot be reached. Not set: ${missing.join(', ')}.`);
  return problems;
}
