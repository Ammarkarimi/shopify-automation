// The stores' databases, for scripts that run next to the server.
import { join } from 'node:path';
import { ACCOUNT_MIGRATIONS, createAccounts } from '../src/accounts.js';
import { openDatabase } from '../src/db.js';
import { createTenants } from '../src/tenants.js';
import { createWhatsAppClient } from '../src/whatsapp/client.js';

export function openPlatform(config) {
  if (config.appSecret.length < 16) {
    console.error('Set APP_SECRET in .env first: any random string of at least 16 characters.');
    process.exit(1);
  }
  const accounts = createAccounts(openDatabase(join(config.dataDir, 'accounts.db'), ACCOUNT_MIGRATIONS), { secret: config.appSecret });
  const tenants = createTenants({ accounts, config, mailer: null, whatsapp: createWhatsAppClient(config.whatsapp), logger: console });
  return { accounts, tenants };
}
