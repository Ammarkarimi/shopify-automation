import { syncInventoryToShopify } from './inventory.js';

// Background loop that keeps orders moving when something did not happen in real time:
// a missed webhook, a supplier endpoint that was down, a Shopify outage, a silent supplier.
export function startJobs({ service, repo, shopify, config, logger }) {
  let running = false;
  let lastInventorySync = 0;

  async function step(name, fn) {
    try {
      await fn();
    } catch (err) {
      logger.error(`Job "${name}" failed: ${err.stack || err.message}`);
    }
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      await step('route waiting orders', () => service.processWaitingOrders());
      await step('retry price requests', () => service.retryQuoteRequests());
      await step('close quote deadlines', () => service.closeQuoteDeadlines());
      await step('retry purchase orders', () => service.retryDispatches());
      await step('retry Shopify fulfillments', () => service.retryFulfillmentSync());
      await step('expire unanswered purchase orders', () => service.expireUnansweredSupplierOrders());
      const syncEvery = config.jobs.inventorySyncMinutes * 60_000;
      if (syncEvery > 0 && Date.now() - lastInventorySync >= syncEvery) {
        lastInventorySync = Date.now();
        await step('inventory sync', () => syncInventoryToShopify({ repo, shopify, config, logger }));
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(tick, config.jobs.intervalSeconds * 1000);
  timer.unref();
  setTimeout(tick, 5_000).unref();
  return { tick, stop: () => clearInterval(timer) };
}
