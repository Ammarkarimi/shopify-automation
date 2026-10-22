// Subscribes your Shopify store to the order webhooks this platform needs.
import { loadConfig } from '../src/config.js';
import { createShopifyClient } from '../src/shopify/client.js';

const config = loadConfig();
const shopify = createShopifyClient(config.shopify);
if (!shopify.configured) {
  console.error('Set SHOPIFY_SHOP and SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (or SHOPIFY_ADMIN_TOKEN) first.');
  process.exit(1);
}
if (!config.publicUrl.startsWith('https://')) {
  console.error(`PUBLIC_URL must be the public https:// address of this server (got ${config.publicUrl}).`);
  process.exit(1);
}

const uri = `${config.publicUrl}/webhooks/shopify`;
for (const topic of ['ORDERS_PAID', 'ORDERS_CANCELLED']) {
  try {
    const sub = await shopify.registerWebhook(topic, uri);
    console.log(`Subscribed ${sub.topic} -> ${sub.uri}`);
  } catch (err) {
    console.error(`${topic}: ${err.message}`);
    process.exitCode = 1;
  }
}
