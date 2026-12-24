// Creates a demo account with three suppliers so you can try the platform on your own computer.
// Usage: npm run seed [-- --email=demo@example.com]
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { hashPassword } from '../src/passwords.js';
import { openPlatform } from './open.js';

const config = loadConfig();
const { accounts, tenants } = openPlatform(config);
const email = process.argv.find((arg) => arg.startsWith('--email='))?.slice('--email='.length) || 'demo@example.com';

if (accounts.byEmail(email)) {
  console.log(`${email} already has an account; nothing was changed.`);
  process.exit(0);
}
const password = randomBytes(9).toString('base64url');
const account = accounts.create({ storeName: 'Demo Store', email, passwordHash: await hashPassword(password), confirmed: true });
// Not a real store: simulate-order.js signs its orders with this secret, and nothing is sent to Shopify.
accounts.saveShopify(account.id, {
  shop: `demo-${account.key}.myshopify.com`,
  method: 'demo',
  credentials: { clientSecret: randomBytes(24).toString('hex') },
});
const { repo } = tenants.get(account.id);

const suppliers = [
  {
    supplier: { name: 'FastShip US', dispatch_method: 'manual', rating: 4.5, notes: 'US warehouse, quick but pricier' },
    offers: [
      { sku: 'MUG-BLK', supplier_sku: 'FS-MUG-01', cost: 6.5, shipping_cost: 4, shipping_days: 3, stock: 120, ships_to: 'US CA' },
      { sku: 'TEE-WHT-M', supplier_sku: 'FS-TEE-WM', cost: 9, shipping_cost: 4, shipping_days: 3, stock: 40, ships_to: 'US CA' },
    ],
  },
  {
    supplier: { name: 'Budget Global', dispatch_method: 'manual', rating: 3.5, notes: 'Cheapest, ships worldwide, slow' },
    offers: [
      { sku: 'MUG-BLK', supplier_sku: 'BG-7781', cost: 3.2, shipping_cost: 3, shipping_days: 14, stock: 1000, ships_to: '*' },
      { sku: 'TEE-WHT-M', supplier_sku: 'BG-1102', cost: 4.1, shipping_cost: 3, shipping_days: 14, stock: null, ships_to: '*' },
      { sku: 'CAP-RED', supplier_sku: 'BG-3301', cost: 2.9, shipping_cost: 3, shipping_days: 15, stock: 300, ships_to: '*' },
    ],
  },
  {
    supplier: { name: 'EuroDrop', dispatch_method: 'manual', rating: 4, notes: 'EU warehouse' },
    offers: [
      { sku: 'MUG-BLK', supplier_sku: 'ED-MUG-B', cost: 4.8, shipping_cost: 3.5, shipping_days: 5, stock: 60, ships_to: 'GB DE FR NL IE' },
      { sku: 'CAP-RED', supplier_sku: 'ED-CAP-R', cost: 3.9, shipping_cost: 3.5, shipping_days: 5, stock: 25, ships_to: 'GB DE FR NL IE' },
    ],
  },
];

for (const { supplier, offers } of suppliers) {
  const created = repo.createSupplier(supplier);
  for (const offer of offers) repo.upsertOffer(created.id, offer);
  console.log(`Added ${created.name} with ${offers.length} product(s).`);
}
tenants.close();
console.log(`
Log in at ${config.publicUrl}/login
  Email:    ${email}
  Password: ${password}

The demo suppliers use the "manual" method; switch them to WhatsApp or email on their page.`);
