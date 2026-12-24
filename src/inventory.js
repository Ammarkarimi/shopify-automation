// Publishes "how many can we sell" to Shopify: the sum of stock across every active
// supplier for each SKU. When all suppliers run out, Shopify stops selling the product.

export function availableBySku(offers, { unknownStockQuantity }) {
  const totals = new Map();
  for (const offer of offers) {
    if (!totals.has(offer.sku)) totals.set(offer.sku, 0);
    if (!offer.active || !offer.supplier_active) continue;
    const stock = offer.stock === null || offer.stock === undefined ? unknownStockQuantity : Math.max(offer.stock, 0);
    totals.set(offer.sku, totals.get(offer.sku) + stock);
  }
  return totals;
}

export async function syncInventoryToShopify({ repo, shopify, config, logger }) {
  const { locationId } = config.shopify;
  if (!shopify.configured || !locationId) {
    return { skipped: 'Connect your Shopify store and choose a location for stock updates in Settings first.' };
  }
  const totals = availableBySku(repo.listAllOffers(), config.inventory);
  const changes = [];
  const missing = [];
  for (const [sku, quantity] of totals) {
    const known = repo.getInventorySync(sku);
    if (known?.inventory_item_id && known.last_quantity === quantity) continue;
    const inventoryItemId = known?.inventory_item_id || (await shopify.findInventoryItemIdBySku(sku));
    if (!inventoryItemId) {
      missing.push(sku);
      continue;
    }
    changes.push({ sku, inventoryItemId, quantity });
  }

  // Shopify accepts up to 250 quantities per call.
  for (let i = 0; i < changes.length; i += 250) {
    const batch = changes.slice(i, i + 250);
    await shopify.setAvailableQuantities(locationId, batch);
    for (const change of batch) {
      repo.saveInventorySync(change.sku, { inventory_item_id: change.inventoryItemId, last_quantity: change.quantity });
    }
  }
  if (missing.length) logger.warn(`Inventory sync: no Shopify variant has SKU ${missing.join(', ')}`);
  if (changes.length) logger.info(`Inventory sync: updated ${changes.length} SKU(s) in Shopify.`);
  return { updated: changes.length, missing };
}
