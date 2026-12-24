// Sends a made-up, correctly signed "orders/paid" message to the running server, as Shopify would.
// Only for the demo account that "npm run seed" creates, so no real store gets made-up orders.
// Usage: npm run simulate-order -- [SKU[:QTY] ...] [--country=US] [--email=demo@example.com]
import { loadConfig } from '../src/config.js';
import { signShopifyWebhook } from '../src/shopify/webhooks.js';
import { openPlatform } from './open.js';

const config = loadConfig();
const { accounts } = openPlatform(config);
const args = process.argv.slice(2);
const email = args.find((a) => a.startsWith('--email='))?.slice('--email='.length) || 'demo@example.com';
const account = accounts.byEmail(email);
const connection = account && accounts.shopify(account.id);
if (connection?.method !== 'demo') {
  console.error(`${email} is not a demo account. Run "npm run seed" first.`);
  process.exit(1);
}
const country = (args.find((a) => a.startsWith('--country=')) || '--country=US').split('=')[1].toUpperCase();
const skus = args.filter((a) => !a.startsWith('--'));
const lines = (skus.length ? skus : ['MUG-BLK:2', 'CAP-RED']).map((entry, i) => {
  const [sku, qty = '1'] = entry.split(':');
  return { id: Date.now() * 10 + i, sku, title: `Demo ${sku}`, quantity: Number(qty), price: '19.99', requires_shipping: true };
});
const id = Date.now();
const payload = {
  id,
  name: `#SIM${String(id).slice(-5)}`,
  email: 'customer@example.com',
  currency: 'USD',
  financial_status: 'paid',
  total_price: (lines.reduce((sum, l) => sum + l.quantity * 19.99, 0) + 4.99).toFixed(2),
  shipping_address: {
    first_name: 'Test',
    last_name: 'Customer',
    address1: '1 Example Street',
    city: 'Springfield',
    zip: '12345',
    country: country === 'US' ? 'United States' : country,
    country_code: country,
    phone: '+1 555 0100',
  },
  line_items: lines,
};
const body = JSON.stringify(payload);
const res = await fetch(`http://localhost:${config.port}/webhooks/shopify/${account.key}`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Shopify-Topic': 'orders/paid',
    'X-Shopify-Shop-Domain': connection.shop,
    'X-Shopify-Webhook-Id': `sim-${id}`,
    'X-Shopify-Hmac-Sha256': signShopifyWebhook(body, connection.credentials.clientSecret),
  },
  body,
});
console.log(`Sent order ${payload.name} to ${country}: HTTP ${res.status}. Open ${config.publicUrl}/admin/orders`);
