import { ShopifyAuthError, clientCredentials, renewedTokens } from './auth.js';
import { createShopifyClient } from './client.js';

// Everything we need to do in a store: read orders, add tracking numbers, find products by SKU, set stock.
export const SCOPES = ['read_orders', 'write_merchant_managed_fulfillment_orders', 'read_products', 'write_inventory'];

export function missingScopes(granted) {
  // Permission to write includes permission to read.
  return SCOPES.filter((scope) => !granted.includes(scope) && !granted.includes(scope.replace(/^read_/, 'write_')));
}

/**
 * One account's Shopify store. The account can connect, disconnect and connect again while orders are
 * being worked on, so the stored connection is looked up for every request.
 */
export function createShopifyConnection({ accountId, accounts, config, logger, onLost, fetchImpl, sleep }) {
  let cached = null;

  function clientFor(connection) {
    const { shop, method, credentials } = connection;
    const id = JSON.stringify([shop, method, method === 'keys' && credentials]);
    if (cached?.id !== id) {
      const { clientId, clientSecret, apiVersion } = config.shopify;
      const auth =
        method === 'keys'
          ? clientCredentials({ shop, ...credentials, fetchImpl })
          : renewedTokens({
              shop,
              clientId,
              clientSecret,
              fetchImpl,
              load() {
                const current = accounts.shopify(accountId);
                if (!current?.connected) throw new ShopifyAuthError('The Shopify store is not connected.');
                return current.credentials;
              },
              save(next, usedRefreshToken) {
                const current = accounts.shopify(accountId);
                if (current?.credentials?.refreshToken === usedRefreshToken) accounts.updateShopifyCredentials(accountId, next);
              },
            });
      cached = { id, client: createShopifyClient({ shop, auth, apiVersion, fetchImpl, sleep }) };
    }
    return cached.client;
  }

  const current = () => {
    const connection = accounts.shopify(accountId);
    return connection?.connected && connection.method !== 'demo' ? connection : null;
  };

  // Runs one action in the store, and notices when the store has stopped accepting us (or accepts us again).
  async function use(action) {
    const connection = current();
    if (!connection) throw new ShopifyAuthError('No Shopify store is connected.');
    try {
      const result = await action(clientFor(connection));
      if (connection.problem === LOST) accounts.setShopifyProblem(accountId, null);
      return result;
    } catch (err) {
      if (err instanceof ShopifyAuthError && current() && accounts.setShopifyProblem(accountId, LOST)) {
        logger.warn(`Lost access to ${connection.shop}: ${err.message}`);
        await onLost(connection);
      }
      throw err;
    }
  }

  return {
    get configured() {
      return Boolean(current());
    },
    use,
    createFulfillment: (input) => use((client) => client.createFulfillment(input)),
    findInventoryItemIdBySku: (sku) => use((client) => client.findInventoryItemIdBySku(sku)),
    setAvailableQuantities: (locationId, quantities) => use((client) => client.setAvailableQuantities(locationId, quantities)),
    listLocations: () => use((client) => client.listLocations()),
  };
}

export const LOST = 'Shopify no longer lets us into your store. Please connect it again.';
