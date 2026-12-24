import { hkdfSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from './db.js';
import { DispatchError, createDispatcher } from './dispatch/index.js';
import { createOrderService } from './orders.js';
import { createRepo } from './repo.js';
import { createShopifyConnection } from './shopify/connection.js';
import { createWhatsAppChannel } from './whatsapp/channel.js';

/**
 * Each account ("tenant") has its own database and its own order service, so one store can never see
 * or change anything of another. They are opened when first needed and stay open.
 */
export function createTenants({ accounts, config, mailer, whatsapp, logger, dataDir = config.dataDir, fetchImpl, sleep, post }) {
  const opened = new Map();

  function open(id) {
    const account = () => accounts.get(id);
    const { key } = account();
    const log = Object.fromEntries(
      ['debug', 'info', 'warn', 'error'].map((level) => [level, (message) => logger[level](`[store ${key}] ${message}`)]),
    );
    const files = dataDir === ':memory:' ? null : join(dataDir, 'stores', `${key}.db`);
    const db = openDatabase(files ?? ':memory:');
    const repo = createRepo(db);

    // The account's own choices win over the server's defaults. They are read each time, so changes apply at once.
    const storeUrl = `${config.publicUrl}/store/${key}`;
    const own = {
      ...config,
      appSecret: Buffer.from(hkdfSync('sha256', config.appSecret, key, 'supplier-links', 32)).toString('hex'),
      storeUrl,
      get storeName() {
        return account().store_name;
      },
      // Never write to an address its owner has not confirmed.
      get alertEmail() {
        const { email, email_confirmed_at: confirmed } = account();
        return confirmed ? email : null;
      },
      orders: {
        get processUnpaid() {
          return account().settings.processUnpaid ?? config.orders.processUnpaid;
        },
      },
      quotes: {
        get deadlineHours() {
          return account().settings.deadlineHours ?? config.quotes.deadlineHours;
        },
      },
      shopify: {
        notifyCustomer: config.shopify.notifyCustomer,
        get locationId() {
          return account().settings.locationId ?? '';
        },
      },
    };

    const shopify = createShopifyConnection({
      accountId: id,
      accounts,
      config,
      logger: log,
      fetchImpl,
      sleep,
      async onLost({ shop }) {
        if (!mailer || !own.alertEmail) return;
        await mailer
          .sendMail({
            to: own.alertEmail,
            subject: `[${own.storeName}] Connect your Shopify store again`,
            text: `Shopify no longer lets us into ${shop}. Tracking numbers cannot be added until you connect it again:\n\n${config.publicUrl}/admin/shopify\n`,
          })
          .catch((err) => log.error(`Could not email about the lost Shopify connection: ${err.message}`));
      },
    });

    const storeMailer = mailer && {
      sendMail: (mail) => mailer.sendMail({ fromName: own.storeName, ...(own.alertEmail && { replyTo: own.alertEmail }), ...mail }),
    };
    const dispatcher = limited(
      id,
      createDispatcher({
        mailer: storeMailer,
        post,
        whatsapp: createWhatsAppChannel({
          client: whatsapp,
          repo,
          storeKey: key,
          logger: log,
          onSent: (sent) => accounts.rememberWhatsApp(id, sent),
        }),
      }),
    );

    const service = createOrderService({ repo, shopify, dispatcher, mailer, config: own, logger: log });
    return { id, key, db, files, repo, service, shopify, dispatcher, config: own, logger: log };
  }

  function limited(id, dispatcher) {
    const count = (send) => (supplier, message, reason) => {
      if (supplier.dispatch_method !== 'manual' && config.messagesPerDay && accounts.countMessage(id) > config.messagesPerDay) {
        throw new DispatchError(`You have reached today's limit of ${config.messagesPerDay} messages. It starts again at midnight UTC.`);
      }
      return send(supplier, message, reason);
    };
    return Object.fromEntries(Object.entries(dispatcher).map(([name, send]) => [name, async (...args) => count(send)(...args)]));
  }

  return {
    get(id) {
      if (!opened.has(id)) opened.set(id, open(id));
      return opened.get(id);
    },

    // Deletes the account with everything in it.
    remove(id) {
      const { db, files } = this.get(id);
      opened.delete(id);
      db.close();
      if (files) for (const suffix of ['', '-wal', '-shm']) rmSync(`${files}${suffix}`, { force: true });
      accounts.remove(id);
    },

    close() {
      for (const { db } of opened.values()) db.close();
      opened.clear();
    },
  };
}
