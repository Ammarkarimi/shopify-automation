import { syncInventoryToShopify } from './inventory.js';

const AT_ONCE = 10;
const DAY = 24 * 3_600_000;

// Background loop that keeps every store's orders moving when something did not happen in real time:
// a missed webhook, a supplier endpoint that was down, a Shopify outage, a silent supplier.
export function startJobs({ accounts, tenants, config, logger }) {
  const running = new Set();
  const lastSync = new Map();
  const lastCheck = new Map();
  let lastTidy = 0;

  async function step(name, fn) {
    try {
      await fn();
    } catch (err) {
      logger.error(`Job "${name}" failed: ${err.stack || err.message}`);
    }
  }

  const due = (last, id, every) => {
    if (every <= 0 || Date.now() - (last.get(id) ?? 0) < every) return false;
    last.set(id, Date.now());
    return true;
  };

  async function runStore({ id, key, repo, service, shopify, config: own, logger: log }) {
    const job = (name, fn) => step(`${name} (store ${key})`, fn);
    await job('route waiting orders', () => service.processWaitingOrders());
    await job('retry price requests', () => service.retryQuoteRequests());
    await job('close quote deadlines', () => service.closeQuoteDeadlines());
    await job('retry purchase orders', () => service.retryDispatches());
    await job('retry Shopify fulfillments', () => service.retryFulfillmentSync());
    await job('expire unanswered purchase orders', () => service.expireUnansweredSupplierOrders());
    if (due(lastSync, id, config.jobs.inventorySyncMinutes * 60_000)) {
      await job('inventory sync', () => syncInventoryToShopify({ repo, shopify, config: own, logger: log }));
    }
    // Our access ends when it goes unused for 90 days, and this notices early when a store has removed us.
    if (shopify.configured && due(lastCheck, id, DAY)) {
      await job('check the Shopify connection', () => shopify.use((client) => client.identify()));
    }
  }

  async function tick() {
    if (Date.now() - lastTidy > 3_600_000) {
      lastTidy = Date.now();
      await step('tidy up', () => accounts.tidy());
    }
    // One slow store must not hold up the others, now or in the next round.
    const waiting = accounts.idsWithStore().filter((id) => !running.has(id));
    const worker = async () => {
      for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
        if (running.has(id) || !accounts.get(id)) continue;
        running.add(id);
        try {
          await step(`store ${id}`, () => runStore(tenants.get(id)));
        } finally {
          running.delete(id);
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
  }

  const run = () => tick().catch((err) => logger.error(`Background jobs failed: ${err.stack}`));
  const timer = setInterval(run, config.jobs.intervalSeconds * 1000);
  timer.unref();
  setTimeout(run, 5_000).unref();
  return { tick, stop: () => clearInterval(timer) };
}
