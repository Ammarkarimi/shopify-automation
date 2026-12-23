// Decides which supplier ships which items of an order.
//
// Every supplier that can ship the whole order is a candidate plan, plus one
// "mixed" plan that takes the best supplier for each item separately. Plans are
// compared on total landed cost (items + one shipping charge per supplier
// package), delivery time (slowest package) and reliability (weakest supplier).
// Splitting therefore only wins when it beats the extra shipping charges.

export const DEFAULT_WEIGHTS = { cost: 0.5, speed: 0.3, reliability: 0.2 };

export function shipsTo(offer, countryCode) {
  const zones = String(offer.ships_to || '*')
    .split(/[\s,|]+/)
    .map((zone) => zone.trim().toUpperCase())
    .filter(Boolean);
  if (zones.length === 0 || zones.includes('*')) return true;
  if (!countryCode) return false;
  return zones.includes(String(countryCode).toUpperCase());
}

/**
 * @param {object} input
 * @param {{id:number, sku:string|null, quantity:number}[]} input.items
 * @param {object[]} input.offers       supplier_products rows for the items' SKUs
 * @param {Map<number, {id:number, name:string, active:number, reliability:number}>} input.suppliers
 * @param {string} [input.countryCode]  destination, ISO 3166-1 alpha-2
 * @param {Map<number, Set<number>>} [input.excluded]  item id -> supplier ids not to use
 * @param {{cost:number, speed:number, reliability:number}} [input.weights]
 */
export function planRouting({ items, offers, suppliers, countryCode, excluded = new Map(), weights = DEFAULT_WEIGHTS }) {
  const eligible = new Map();
  const unroutable = [];

  for (const item of items) {
    const blocked = excluded.get(item.id) || new Set();
    const candidates = offers.filter((offer) => {
      const supplier = suppliers.get(offer.supplier_id);
      return (
        item.sku &&
        offer.sku === item.sku &&
        offer.active &&
        offer.cost !== null &&
        supplier?.active &&
        !blocked.has(offer.supplier_id) &&
        (offer.stock === null || offer.stock === undefined || offer.stock >= item.quantity) &&
        shipsTo(offer, countryCode)
      );
    });
    if (candidates.length === 0) unroutable.push({ item, reason: unroutableReason(item, offers, suppliers, blocked, countryCode) });
    else eligible.set(item.id, candidates);
  }

  const routable = items.filter((item) => eligible.has(item.id));
  if (routable.length === 0) return { groups: [], unroutable, considered: 0, summary: 'No supplier can ship any item.' };

  const plans = [];

  // One plan per supplier that covers every routable item.
  const supplierIds = new Set([...eligible.values()].flat().map((offer) => offer.supplier_id));
  for (const supplierId of supplierIds) {
    const picks = routable.map((item) => ({ item, offer: eligible.get(item.id).find((o) => o.supplier_id === supplierId) }));
    if (picks.every((pick) => pick.offer)) plans.push(buildPlan(picks, suppliers));
  }

  // The mixed plan: best offer for each item on its own.
  const mixedPicks = routable.map((item) => {
    const candidates = eligible.get(item.id);
    const metrics = candidates.map((offer) => ({
      offer,
      cost: offer.cost * item.quantity + offer.shipping_cost,
      days: offer.shipping_days,
      reliability: suppliers.get(offer.supplier_id).reliability,
    }));
    const best = rank(metrics, weights)[0];
    return { item, offer: best.offer };
  });
  const mixed = buildPlan(mixedPicks, suppliers);
  if (!plans.some((plan) => samePlan(plan, mixed))) plans.push(mixed);

  const [best] = rank(plans, weights);
  return {
    groups: best.groups,
    unroutable,
    considered: plans.length,
    score: best.score,
    summary: describe(best, plans.length, suppliers),
  };
}

function buildPlan(picks, suppliers) {
  const bySupplier = new Map();
  for (const { item, offer } of picks) {
    if (!bySupplier.has(offer.supplier_id)) bySupplier.set(offer.supplier_id, []);
    bySupplier.get(offer.supplier_id).push({ item, offer });
  }
  const groups = [...bySupplier.entries()].map(([supplierId, lines]) => ({
    supplierId,
    lines: lines.map(({ item, offer }) => ({
      orderItemId: item.id,
      sku: item.sku,
      supplierSku: offer.supplier_sku || offer.sku,
      quantity: item.quantity,
      unitCost: offer.cost,
    })),
    itemsCost: round(lines.reduce((sum, { item, offer }) => sum + offer.cost * item.quantity, 0)),
    // One package per supplier: charge the highest shipping fee among its lines once.
    shippingCost: round(Math.max(...lines.map(({ offer }) => offer.shipping_cost))),
    shippingDays: Math.max(...lines.map(({ offer }) => offer.shipping_days)),
  }));
  return {
    groups,
    cost: round(groups.reduce((sum, g) => sum + g.itemsCost + g.shippingCost, 0)),
    days: Math.max(...groups.map((g) => g.shippingDays)),
    reliability: Math.min(...groups.map((g) => suppliers.get(g.supplierId).reliability)),
  };
}

// Score options relative to each other (best on a dimension = 1) and sort best first.
function rank(options, weights) {
  const minCost = Math.min(...options.map((o) => o.cost));
  const minDays = Math.min(...options.map((o) => o.days));
  const total = weights.cost + weights.speed + weights.reliability || 1;
  for (const option of options) {
    const costScore = option.cost > 0 ? minCost / option.cost : 1;
    const speedScore = Math.max(minDays, 1) / Math.max(option.days, 1);
    option.score = (weights.cost * costScore + weights.speed * speedScore + weights.reliability * option.reliability) / total;
  }
  return [...options].sort(
    (a, b) =>
      b.score - a.score ||
      (a.groups?.length ?? 1) - (b.groups?.length ?? 1) ||
      a.cost - b.cost ||
      (a.offer?.supplier_id ?? 0) - (b.offer?.supplier_id ?? 0),
  );
}

function samePlan(a, b) {
  const key = (plan) =>
    plan.groups
      .flatMap((g) => g.lines.map((line) => `${line.orderItemId}:${g.supplierId}`))
      .sort()
      .join(',');
  return key(a) === key(b);
}

function unroutableReason(item, offers, suppliers, blocked, countryCode) {
  if (!item.sku) return 'line item has no SKU';
  const forSku = offers.filter((o) => o.sku === item.sku);
  if (forSku.length === 0) return `no supplier lists SKU ${item.sku}`;
  // Narrow down step by step so the reason names the last filter that removed everyone.
  const active = forSku.filter((o) => o.active && suppliers.get(o.supplier_id)?.active);
  if (active.length === 0) return 'all suppliers for this SKU are paused';
  const priced = active.filter((o) => o.cost !== null);
  if (priced.length === 0) return `no supplier has a cost for SKU ${item.sku} in their price list`;
  const delivering = priced.filter((o) => shipsTo(o, countryCode));
  if (delivering.length === 0) return `no supplier ships to ${countryCode || 'an unknown country'}`;
  const willing = delivering.filter((o) => !blocked.has(o.supplier_id));
  if (willing.length === 0) return 'every supplier that ships there already rejected or failed it';
  return `not enough stock for quantity ${item.quantity}`;
}

function describe(plan, considered, suppliers) {
  const names = plan.groups.map((g) => suppliers.get(g.supplierId).name).join(' + ');
  return `Chose ${names} out of ${considered} option(s): cost ${plan.cost.toFixed(2)}, ${plan.days} day(s), reliability ${(plan.reliability * 100).toFixed(0)}%.`;
}

function round(value) {
  return Math.round(value * 100) / 100;
}
