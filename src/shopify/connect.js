import { ShopTakenError } from '../accounts.js';
import { ShopifyAuthError, ShopifyError, clientCredentials, exchangeCode, normalizeShopDomain } from './auth.js';
import { createShopifyClient } from './client.js';
import { SCOPES, missingScopes } from './connection.js';

// A problem the store owner can solve; the message tells them how.
export class ConnectError extends Error {}

export const webhookAddress = (config, account) => `${config.publicUrl}/webhooks/shopify/${account.key}`;

/** Connects accounts to their Shopify stores, and disconnects them. */
export function createConnector({ accounts, tenants, config, logger, fetchImpl = globalThis.fetch, sleep }) {
  const { apiVersion } = config.shopify;

  async function check(shop, client, { ownApp }) {
    let store;
    try {
      store = await client.identify();
    } catch (err) {
      if (err instanceof ShopifyAuthError) {
        throw new ConnectError(
          ownApp
            ? `Shopify did not accept these keys for ${shop}. Check that you copied the client ID and secret completely, and that you installed the app on this store.`
            : 'Shopify did not accept the connection. Please try again.',
        );
      }
      logger.error(`Checking ${shop} failed: ${err.message}`);
      throw new ConnectError('Shopify did not answer as expected. Please try again in a few minutes.');
    }
    const missing = missingScopes(store.scopes);
    if (missing.length) {
      throw new ConnectError(
        ownApp
          ? `Your Shopify app lacks these permissions: ${missing.join(', ')}. Add them to the app, release a new version, approve the change in your store, then try again.`
          : 'Some permissions were not approved in Shopify. Please try again and approve all of them.',
      );
    }
    return store;
  }

  async function save(account, details) {
    const before = accounts.shopify(account.id);
    if (before?.connected && before.shop !== details.shop) {
      throw new ConnectError(`This account is connected to ${before.shop}. Disconnect that store first.`);
    }
    try {
      accounts.saveShopify(account.id, details);
    } catch (err) {
      if (!(err instanceof ShopTakenError)) throw err;
      throw new ConnectError(`${details.shop} is already connected to another account. Disconnect it there first.`);
    }
    await connector.subscribe(accounts.get(account.id));
  }

  const connector = {
    scopes: SCOPES,

    async withKeys(account, { shop: given, clientId, clientSecret }) {
      const shop = normalizeShopDomain(given);
      if (!shop) throw new ConnectError('Enter the address of your store, like my-store.myshopify.com.');
      if (!clientId || !clientSecret) throw new ConnectError('Enter both the client ID and the client secret.');
      const auth = clientCredentials({ shop, clientId, clientSecret, fetchImpl });
      const store = await check(shop, createShopifyClient({ shop, auth, apiVersion, fetchImpl, sleep }), { ownApp: true });
      await save(account, { shop: store.shop, method: 'keys', credentials: { clientId, clientSecret } });
    },

    async withCode(account, { shop, code }) {
      const { clientId, clientSecret } = config.shopify;
      let tokens;
      try {
        tokens = await exchangeCode({ shop, clientId, clientSecret, code, fetchImpl });
      } catch (err) {
        if (!(err instanceof ShopifyError)) throw err;
        logger.error(`Connecting ${shop} failed: ${err.message}`);
        throw new ConnectError('Shopify did not finish the connection. Please try again.');
      }
      const auth = { token: async () => tokens.accessToken, refused: () => false };
      const store = await check(shop, createShopifyClient({ shop, auth, apiVersion, fetchImpl, sleep }), { ownApp: false });
      await save(account, { shop: store.shop, method: 'oauth', credentials: tokens });
    },

    /** Asks Shopify to send us the orders. Safe to repeat; it only changes what differs. Returns whether it worked. */
    async subscribe(account) {
      const address = webhookAddress(config, account);
      const { shopify, config: settings } = tenants.get(account.id);
      const wanted = ['APP_UNINSTALLED', 'ORDERS_CANCELLED', 'ORDERS_PAID', ...(settings.orders.processUnpaid ? ['ORDERS_CREATE'] : [])];
      try {
        await shopify.use(async (client) => {
          const ours = (await client.listWebhooks()).filter((hook) => hook.uri.endsWith(`/webhooks/shopify/${account.key}`));
          const right = (hook) => hook.uri === address && wanted.includes(hook.topic);
          for (const topic of wanted) {
            if (!ours.some((hook) => right(hook) && hook.topic === topic)) await client.registerWebhook(topic, address);
          }
          for (const hook of ours.filter((h) => !right(h))) await client.deleteWebhook(hook.id);
        });
        accounts.setShopifyProblem(account.id, null);
        return true;
      } catch (err) {
        const { shop, method } = accounts.shopify(account.id);
        logger.error(`Subscribing to the orders of ${shop} failed: ${err.message}`);
        if (err instanceof ShopifyAuthError) return false; // already recorded
        accounts.setShopifyProblem(account.id, problemText(err, method));
        return false;
      }
    },

    async disconnect(account) {
      const { shopify } = tenants.get(account.id);
      if (shopify.configured) {
        try {
          await shopify.use(async (client) => {
            for (const hook of await client.listWebhooks()) {
              if (hook.uri.endsWith(`/webhooks/shopify/${account.key}`)) await client.deleteWebhook(hook.id);
            }
          });
        } catch (err) {
          // Orders it still sends are refused, because the connection is gone.
          logger.warn(`Could not unsubscribe account ${account.id} from its store: ${err.message}`);
        }
      }
      accounts.disconnectShopify(account.id);
    },
  };
  return connector;

  function problemText({ message }, method) {
    if (method === 'keys' && /protected customer data|not approved|access denied/i.test(message)) {
      return 'Shopify does not send us your orders yet, because your app has no access to customer data. In your app, request access to protected customer data with name, email, address and phone. Then press “Check again”.';
    }
    return 'Your store is connected, but Shopify did not agree to send us your orders. Press “Check again”. If that does not help, the problem is on our side.';
  }
}
