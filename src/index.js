import { createApp } from './app.js';
import { configProblems, loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createDispatcher, createMailer } from './dispatch/index.js';
import { startJobs } from './jobs.js';
import { createLogger } from './logger.js';
import { createOrderService } from './orders.js';
import { createRepo } from './repo.js';
import { createShopifyClient } from './shopify/client.js';
import { createWhatsAppChannel } from './whatsapp/channel.js';
import { createWhatsAppClient } from './whatsapp/client.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);

if (!config.appSecret || config.appSecret.length < 16) {
  logger.error('APP_SECRET must be set to a random string of at least 16 characters (see .env.example).');
  process.exit(1);
}
for (const problem of configProblems(config)) logger.warn(problem);

const repo = createRepo(openDatabase(config.databasePath));
const shopify = createShopifyClient(config.shopify);
const mailer = createMailer(config.email.smtpUrl);
const whatsapp = createWhatsAppChannel({ client: createWhatsAppClient(config.whatsapp), repo });
const dispatcher = createDispatcher({ mailer, from: config.email.from, whatsapp });
const service = createOrderService({ repo, shopify, dispatcher, mailer, config, logger });
const app = createApp({ repo, service, shopify, config, logger });

const server = app.listen(config.port, (err) => {
  if (err) {
    logger.error(`Could not start on port ${config.port}: ${err.message}`);
    process.exit(1);
  }
  logger.info(`Order router listening on port ${config.port} (dashboard: ${config.publicUrl}/admin)`);
});
const jobs = config.jobs.enabled ? startJobs({ service, repo, shopify, config, logger }) : null;

function shutdown() {
  jobs?.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
