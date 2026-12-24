import { join } from 'node:path';
import { ACCOUNT_MIGRATIONS, createAccounts } from './accounts.js';
import { createApp } from './app.js';
import { configProblems, loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createMailer } from './dispatch/index.js';
import { startJobs } from './jobs.js';
import { createLogger } from './logger.js';
import { createTenants } from './tenants.js';
import { createWhatsAppClient } from './whatsapp/client.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);

if (config.appSecret.length < 16) {
  logger.error('APP_SECRET must be set to a random string of at least 16 characters (see .env.example).');
  process.exit(1);
}
for (const problem of configProblems(config)) logger.warn(problem);

const accounts = createAccounts(openDatabase(join(config.dataDir, 'accounts.db'), ACCOUNT_MIGRATIONS), { secret: config.appSecret });
const mailer = createMailer(config.email);
const whatsapp = createWhatsAppClient(config.whatsapp);
const tenants = createTenants({ accounts, config, mailer, whatsapp, logger });
const app = createApp({ accounts, tenants, mailer, whatsapp, config, logger });

const server = app.listen(config.port, (err) => {
  if (err) {
    logger.error(`Could not start on port ${config.port}: ${err.message}`);
    process.exit(1);
  }
  logger.info(`Order Router listening on port ${config.port} (${config.publicUrl})`);
});
const jobs = config.jobs.enabled ? startJobs({ accounts, tenants, config, logger }) : null;

function shutdown() {
  jobs?.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
