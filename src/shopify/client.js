import { randomUUID } from 'node:crypto';
import { ShopifyAuthError, ShopifyError } from './auth.js';

const MAX_ATTEMPTS = 4;

/** Shopify's Admin API for one store. `auth` supplies access tokens (see auth.js). */
export function createShopifyClient({ shop, auth, apiVersion, fetchImpl = globalThis.fetch, sleep = defaultSleep }) {
  const endpoint = `https://${shop}/admin/api/${apiVersion}/graphql.json`;

  async function graphql(query, variables = {}) {
    for (let attempt = 1; ; attempt++) {
      let res;
      const token = await auth.token();
      try {
        res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        throw new ShopifyError(`Could not reach Shopify: ${err.message}`);
      }
      const body = await res.json().catch(() => ({}));
      if (res.status === 401) {
        if (auth.refused() && attempt < MAX_ATTEMPTS) continue; // expired early: ask for a fresh one
        throw new ShopifyAuthError('Shopify no longer accepts our access to this store (HTTP 401).');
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
    graphql,

    // Who we are connected to, and what we are allowed to do there.
    async identify() {
      const data = await graphql(`
        query Identify {
          shop {
            name
            myshopifyDomain
          }
          currentAppInstallation {
            accessScopes {
              handle
            }
          }
        }
      `);
      return {
        name: data.shop.name,
        shop: data.shop.myshopifyDomain,
        scopes: data.currentAppInstallation.accessScopes.map((scope) => scope.handle),
      };
    },

    async listLocations() {
      const data = await graphql(`
        query Locations {
          locations(first: 50) {
            nodes {
              id
              name
            }
          }
        }
      `);
      return data.locations.nodes;
    },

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

    async listWebhooks() {
      const data = await graphql(`
        query Webhooks {
          webhookSubscriptions(first: 100) {
            nodes {
              id
              topic
              uri
            }
          }
        }
      `);
      return data.webhookSubscriptions.nodes;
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

    async deleteWebhook(id) {
      const result = await graphql(
        `
          mutation Unsubscribe($id: ID!) {
            webhookSubscriptionDelete(id: $id) {
              deletedWebhookSubscriptionId
              userErrors {
                field
                message
              }
            }
          }
        `,
        { id },
      );
      assertNoUserErrors(result.webhookSubscriptionDelete, 'Unsubscribing');
    },
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
