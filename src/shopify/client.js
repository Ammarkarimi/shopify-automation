import { randomUUID } from 'node:crypto';

const MAX_ATTEMPTS = 4;

export class ShopifyError extends Error {}

export function normalizeShopDomain(shop) {
  const domain = String(shop || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!domain) return '';
  return domain.includes('.') ? domain : `${domain}.myshopify.com`;
}

/**
 * Authenticates with either a fixed Admin API token (older custom apps) or, for apps created in
 * Shopify's Dev Dashboard, the app's client ID + secret, exchanged for a 24-hour token that is
 * refreshed automatically (client credentials grant).
 */
export function createShopifyClient({
  shop,
  accessToken,
  clientId,
  clientSecret,
  apiVersion,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
}) {
  const domain = normalizeShopDomain(shop);
  const configured = Boolean(domain && (accessToken || (clientId && clientSecret)));
  const endpoint = `https://${domain}/admin/api/${apiVersion}/graphql.json`;
  let cachedToken = null;

  async function token() {
    if (accessToken) return accessToken;
    if (cachedToken && cachedToken.expiresAt - 60_000 > Date.now()) return cachedToken.value;
    const res = await fetchImpl(`https://${domain}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      throw new ShopifyError(
        `Could not get a Shopify access token (HTTP ${res.status}: ${body.error_description || body.error || 'no token'}). ` +
          'Check the client ID/secret and that the app is installed on this store.',
      );
    }
    cachedToken = { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
    return cachedToken.value;
  }

  async function graphql(query, variables = {}) {
    if (!configured)
      throw new ShopifyError('Shopify is not configured (SHOPIFY_SHOP plus SHOPIFY_CLIENT_ID/SECRET or SHOPIFY_ADMIN_TOKEN).');
    for (let attempt = 1; ; attempt++) {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await token() },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 401 && cachedToken && attempt < MAX_ATTEMPTS) {
        cachedToken = null; // revoked or expired early: fetch a fresh one
        continue;
      }
      const throttled = res.status === 429 || body.errors?.some?.((e) => e.extensions?.code === 'THROTTLED');
      if ((throttled || res.status >= 500) && attempt < MAX_ATTEMPTS) {
        await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      if (!res.ok) throw new ShopifyError(`Shopify API returned HTTP ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
      if (body.errors) throw new ShopifyError(`Shopify API error: ${JSON.stringify(body.errors)}`);
      return body.data;
    }
  }

  function assertNoUserErrors(result, action) {
    if (result?.userErrors?.length) {
      throw new ShopifyError(`${action} failed: ${result.userErrors.map((e) => e.message).join('; ')}`);
    }
  }

  return {
    configured,
    graphql,

    /**
     * Mark the given line items fulfilled with the supplier's tracking number.
     * Shopify emails the customer the tracking link when notifyCustomer is true.
     * @param {{shopifyOrderId:string, lines:{shopifyLineItemId:string, quantity:number}[], tracking:{company?:string, number?:string, url?:string}, notifyCustomer:boolean}} input
     */
    async createFulfillment({ shopifyOrderId, lines, tracking, notifyCustomer }) {
      const data = await graphql(
        `
          query FulfillmentOrders($id: ID!) {
            order(id: $id) {
              fulfillmentOrders(first: 20) {
                nodes {
                  id
                  status
                  lineItems(first: 100) {
                    nodes {
                      id
                      remainingQuantity
                      lineItem {
                        id
                      }
                    }
                  }
                }
              }
            }
          }
        `,
        { id: `gid://shopify/Order/${shopifyOrderId}` },
      );
      if (!data.order) throw new ShopifyError(`Order ${shopifyOrderId} not found in Shopify.`);

      const wanted = new Map(lines.map((line) => [`gid://shopify/LineItem/${line.shopifyLineItemId}`, line.quantity]));
      const byFulfillmentOrder = [];
      for (const fo of data.order.fulfillmentOrders.nodes) {
        if (!['OPEN', 'IN_PROGRESS'].includes(fo.status)) continue;
        const foLines = [];
        for (const foLine of fo.lineItems.nodes) {
          const remainingWanted = wanted.get(foLine.lineItem.id) || 0;
          const quantity = Math.min(remainingWanted, foLine.remainingQuantity);
          if (quantity > 0) {
            foLines.push({ id: foLine.id, quantity });
            wanted.set(foLine.lineItem.id, remainingWanted - quantity);
          }
        }
        if (foLines.length) byFulfillmentOrder.push({ fulfillmentOrderId: fo.id, fulfillmentOrderLineItems: foLines });
      }
      // Nothing left to fulfil: someone already fulfilled these items in Shopify.
      if (byFulfillmentOrder.length === 0) return { fulfillmentId: null, alreadyFulfilled: true };

      const trackingInfo = {};
      if (tracking.company) trackingInfo.company = tracking.company;
      if (tracking.number) trackingInfo.number = tracking.number;
      if (tracking.url) trackingInfo.url = tracking.url;

      const result = await graphql(
        `
          mutation FulfillmentCreate($fulfillment: FulfillmentInput!) {
            fulfillmentCreate(fulfillment: $fulfillment) {
              fulfillment {
                id
                status
              }
              userErrors {
                field
                message
              }
            }
          }
        `,
        { fulfillment: { lineItemsByFulfillmentOrder: byFulfillmentOrder, trackingInfo, notifyCustomer } },
      );
      assertNoUserErrors(result.fulfillmentCreate, 'fulfillmentCreate');
      return { fulfillmentId: result.fulfillmentCreate.fulfillment.id, alreadyFulfilled: false };
    },

    async findInventoryItemIdBySku(sku) {
      const data = await graphql(
        `
          query VariantBySku($query: String!) {
            productVariants(first: 2, query: $query) {
              nodes {
                sku
                inventoryItem {
                  id
                }
              }
            }
          }
        `,
        { query: `sku:${JSON.stringify(sku)}` },
      );
      const match = data.productVariants.nodes.find((variant) => variant.sku === sku);
      return match?.inventoryItem?.id ?? null;
    },

    async setAvailableQuantities(locationId, quantities) {
      const result = await graphql(
        `
          mutation SetQuantities($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
            inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
              userErrors {
                code
                field
                message
              }
            }
          }
        `,
        {
          input: {
            name: 'available',
            reason: 'correction',
            quantities: quantities.map(({ inventoryItemId, quantity }) => ({
              inventoryItemId,
              locationId: locationId.startsWith('gid://') ? locationId : `gid://shopify/Location/${locationId}`,
              quantity,
              changeFromQuantity: null, // supplier stock is the source of truth; overwrite
            })),
          },
          idempotencyKey: randomUUID(),
        },
      );
      assertNoUserErrors(result.inventorySetQuantities, 'inventorySetQuantities');
    },

    async registerWebhook(topic, uri) {
      const result = await graphql(
        `
          mutation Subscribe($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
            webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
              webhookSubscription {
                id
                topic
                uri
              }
              userErrors {
                field
                message
              }
            }
          }
        `,
        { topic, webhookSubscription: { uri } },
      );
      assertNoUserErrors(result.webhookSubscriptionCreate, `Subscribing to ${topic}`);
      return result.webhookSubscriptionCreate.webhookSubscription;
    },
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
