// Adds three demo suppliers with overlapping products so you can try the platform locally.
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createRepo } from '../src/repo.js';

const config = loadConfig();
const repo = createRepo(openDatabase(config.databasePath));

if (repo.listSuppliers().length > 0) {
  console.log('Suppliers already exist; not seeding.');
  process.exit(0);
}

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
console.log('Done. Demo suppliers use the "manual" method; switch them to WhatsApp or email on their dashboard page.');
