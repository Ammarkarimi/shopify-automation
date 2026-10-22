import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planRouting, shipsTo } from '../src/routing.js';

const suppliers = new Map([
  [1, { id: 1, name: 'Cheap', active: 1, reliability: 0.8 }],
  [2, { id: 2, name: 'Fast', active: 1, reliability: 0.8 }],
  [3, { id: 3, name: 'Other', active: 1, reliability: 0.8 }],
]);

const offer = (supplier_id, sku, cost, extra = {}) => ({
  id: supplier_id * 100 + sku.length,
  supplier_id,
  sku,
  supplier_sku: `${supplier_id}-${sku}`,
  cost,
  shipping_cost: 0,
  shipping_days: 7,
  stock: null,
  ships_to: '*',
  active: 1,
  ...extra,
});

const item = (id, sku, quantity = 1) => ({ id, sku, quantity, title: sku });

test('picks the cheapest supplier when everything else is equal', () => {
  const plan = planRouting({ items: [item(1, 'A')], offers: [offer(1, 'A', 5), offer(2, 'A', 8)], suppliers, countryCode: 'US' });
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].supplierId, 1);
  assert.equal(plan.groups[0].lines[0].supplierSku, '1-A');
});

test('counts shipping cost, not just product cost', () => {
  const plan = planRouting({
    items: [item(1, 'A')],
    offers: [offer(1, 'A', 5, { shipping_cost: 10 }), offer(2, 'A', 8, { shipping_cost: 1 })],
    suppliers,
    countryCode: 'US',
  });
  assert.equal(plan.groups[0].supplierId, 2);
});

test('a much faster supplier can win over a slightly cheaper one', () => {
  const plan = planRouting({
    items: [item(1, 'A')],
    offers: [offer(1, 'A', 10, { shipping_days: 20 }), offer(2, 'A', 10.5, { shipping_days: 3 })],
    suppliers,
    countryCode: 'US',
  });
  assert.equal(plan.groups[0].supplierId, 2);
});

test('keeps an order in one package unless splitting really saves money', () => {
  // Splitting saves 1 on products but costs an extra 5 shipping charge.
  const offers = [offer(1, 'A', 5, { shipping_cost: 5 }), offer(1, 'B', 6, { shipping_cost: 5 }), offer(2, 'B', 5, { shipping_cost: 5 })];
  const plan = planRouting({ items: [item(1, 'A'), item(2, 'B')], offers, suppliers, countryCode: 'US' });
  assert.deepEqual(
    plan.groups.map((g) => g.supplierId),
    [1],
  );
  assert.equal(plan.groups[0].shippingCost, 5);
  assert.equal(plan.groups[0].itemsCost, 11);
});

test('splits across suppliers when no single one carries everything', () => {
  const plan = planRouting({
    items: [item(1, 'A'), item(2, 'B')],
    offers: [offer(1, 'A', 5), offer(2, 'B', 5)],
    suppliers,
    countryCode: 'US',
  });
  assert.deepEqual(plan.groups.map((g) => g.supplierId).sort(), [1, 2]);
  assert.equal(plan.unroutable.length, 0);
});

test('respects stock, destination country, paused suppliers and exclusions', () => {
  const offers = [
    offer(1, 'A', 1, { stock: 1 }), // not enough stock for 2
    offer(2, 'A', 2, { ships_to: 'GB DE' }), // does not ship to US
    offer(3, 'A', 3),
  ];
  assert.equal(planRouting({ items: [item(1, 'A', 2)], offers, suppliers, countryCode: 'US' }).groups[0].supplierId, 3);
  assert.equal(planRouting({ items: [item(1, 'A', 2)], offers, suppliers, countryCode: 'DE' }).groups[0].supplierId, 2);

  const paused = new Map(suppliers);
  paused.set(3, { ...suppliers.get(3), active: 0 });
  const none = planRouting({ items: [item(1, 'A', 2)], offers, suppliers: paused, countryCode: 'US' });
  assert.equal(none.groups.length, 0);
  assert.match(none.unroutable[0].reason, /not enough stock for quantity 2/);

  const excluded = new Map([[1, new Set([3])]]);
  const blocked = planRouting({ items: [item(1, 'A', 2)], offers, suppliers, countryCode: 'US', excluded });
  assert.equal(blocked.groups.length, 0);
});

test('reports why an item cannot be routed', () => {
  const plan = planRouting({
    items: [item(1, null), item(2, 'MISSING'), item(3, 'A')],
    offers: [offer(1, 'A', 5)],
    suppliers,
    countryCode: 'US',
  });
  assert.deepEqual(
    plan.unroutable.map((u) => u.reason),
    ['line item has no SKU', 'no supplier lists SKU MISSING'],
  );
  assert.equal(plan.groups[0].lines[0].orderItemId, 3);
});

test('more reliable supplier wins a tie on price and speed', () => {
  const ranked = new Map(suppliers);
  ranked.set(2, { ...suppliers.get(2), reliability: 0.99 });
  const plan = planRouting({ items: [item(1, 'A')], offers: [offer(1, 'A', 5), offer(2, 'A', 5)], suppliers: ranked, countryCode: 'US' });
  assert.equal(plan.groups[0].supplierId, 2);
});

test('shipsTo understands * and country lists', () => {
  assert.equal(shipsTo({ ships_to: '*' }, 'US'), true);
  assert.equal(shipsTo({ ships_to: 'US, ca' }, 'CA'), true);
  assert.equal(shipsTo({ ships_to: 'US CA' }, 'GB'), false);
  assert.equal(shipsTo({ ships_to: 'US' }, null), false);
});
