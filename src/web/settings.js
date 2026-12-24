import { Router } from 'express';
import { MIN_PASSWORD, checkPassword, hashPassword, passwordProblem } from '../passwords.js';
import { ShopifyError, authorizeUrl, normalizeShopDomain } from '../shopify/auth.js';
import { ConnectError } from '../shopify/connect.js';
import { SCOPES } from '../shopify/connection.js';
import { changePassword, cleanEmail, cleanStoreName } from './account.js';
import { badge, html } from './html.js';
import { createLimiter } from './security.js';

const STATE_MINUTES = 15;
export const callbackAddress = (config) => `${config.publicUrl}/shopify/callback`;

/** The Settings and Shopify pages of one account. `render` and `back` come from the dashboard. */
export function settingsRouter({ tenant, platform, render, back }) {
  const { accounts, tenants, connector, mails, mailer, sessions, config, logger } = platform;
  const { id, shopify, config: own } = tenant;
  const router = Router();
  const passwords = createLimiter({ max: 10, minutes: 15 });
  const mailsSent = createLimiter({ max: 5, minutes: 60 });
  const oneClick = Boolean(config.shopify.clientId && config.shopify.clientSecret);

  const confirmed = (account) => Boolean(account.email_confirmed_at || !mailer);

  // Returns what is wrong with a password typed to confirm a change, or nothing.
  async function wrongPassword(account, password) {
    if (passwords.blocked(id)) return 'Too many attempts. Please wait 15 minutes and try again.';
    passwords.count(id);
    if (!(await checkPassword(password, account.password_hash))) return 'That is not your current password.';
    passwords.clear(id);
    return null;
  }

  // ---- connecting Shopify ----------------------------------------------------

  function connectPage(req, res, { error, values = {}, status = 200 } = {}) {
    const account = accounts.get(id);
    const connection = accounts.shopify(id);
    const connected = connection?.connected;
    const shop = values.shop ?? normalizeShopDomain(req.query.shop);
    const shopField = html`<label
      >Your store's address<input name="shop" value="${shop}" placeholder="my-store.myshopify.com" size="32" required autocapitalize="none"
    /></label>`;

    const current = html`<div class="card">
        <p>
          <strong>${connection?.shop}</strong>
          ${connection?.problem ? badge('needs_attention') : html`<span class="badge ok">connected</span>`}
        </p>
        ${connection?.problem
          ? html`<p>${connection.problem}</p>`
          : html`<p>New paid orders from this store show up here on their own, and tracking numbers go back to it.</p>`}
        <div class="row">
          ${connection?.problem ? html`<form method="post" action="/admin/shopify/check"><button>Check again</button></form>` : ''}
          <form method="post" action="/admin/shopify/disconnect"><button class="danger">Disconnect this store</button></form>
        </div>
      </div>
      ${connection?.problem ? html`<h2>Connect it again</h2>` : ''}`;

    const byClick = html`<div class="card">
      <h2 style="margin-top:0">Connect with one click</h2>
      <p>Shopify opens and asks you to approve. Then you come back here.</p>
      <form method="post" action="/admin/shopify/approve" class="row">${shopField}<button>Connect my store</button></form>
    </div>`;

    const byKeys = html`<form method="post" action="/admin/shopify/keys" class="steps">
      <ol>
        <li>
          Open <a href="https://dev.shopify.com/dashboard" target="_blank" rel="noopener">Shopify's Dev Dashboard</a> and log in as the
          owner of your store. Create an app there. You can call it “Order Router”.
        </li>
        <li>Give the app these scopes: <code class="copy">${SCOPES.join(',')}</code></li>
        <li>
          In the app, find <strong>Protected customer data access</strong> and request it with name, email, address and phone. Suppliers
          need the delivery address.
        </li>
        <li>Release the app and install it on your store.</li>
        <li>In the app's settings, copy the client ID and client secret into this form.</li>
      </ol>
      <div class="row">
        ${shopField}
        <label>Client ID<input name="client_id" value="${values.clientId || ''}" size="36" required autocomplete="off" /></label>
        <label>Client secret<input name="client_secret" type="password" size="36" required autocomplete="off" /></label>
        <button>Connect my store</button>
      </div>
      <p class="muted">We store the secret encrypted and only use it to talk to your store.</p>
    </form>`;

    res.status(status);
    render(req, res, {
      title: 'Shopify',
      active: '/admin/settings',
      error,
      body: html`<h1>${connected ? 'Your Shopify store' : 'Connect your Shopify store'}</h1>
        ${connected ? current : ''}
        ${connected && !connection.problem
          ? ''
          : !confirmed(account)
            ? html`<div class="card">
                <p>
                  First confirm your email address, so that we can reach you about your orders. We sent a link to
                  <strong>${account.email}</strong>.
                </p>
                <form method="post" action="/admin/settings/confirm-email"><button>Send the link again</button></form>
                <p class="muted">Wrong address? Change it in <a href="/admin/settings">Settings</a>.</p>
              </div>`
            : html`${!connected && connection?.problem ? html`<div class="flash error">${connection.problem}</div>` : ''}
              ${oneClick
                ? html`${byClick}
                    <details class="card">
                      <summary>Connect with your own Shopify app instead</summary>
                      ${byKeys}
                    </details>`
                : html`<div class="card">${byKeys}</div>`}`}`,
    });
  }

  router.get('/shopify', (req, res) => connectPage(req, res));

  // Connecting needs a confirmed address: from then on suppliers get messages in this store's name.
  const whenConfirmed = (action) => async (req, res) => {
    if (!confirmed(accounts.get(id))) return back(res, '/admin/shopify', { err: 'Confirm your email address first.' });
    return action(req, res);
  };

  router.post(
    '/shopify/approve',
    whenConfirmed((req, res) => {
      const shop = normalizeShopDomain(req.body.shop);
      if (!oneClick) return back(res, '/admin/shopify');
      if (!shop) {
        return connectPage(req, res, {
          status: 400,
          error: 'Enter the address of your store, like my-store.myshopify.com. You find it in your Shopify admin under Settings, Domains.',
          values: { shop: String(req.body.shop || '') },
        });
      }
      const state = accounts.issueToken(id, 'shopify', STATE_MINUTES, shop);
      res.redirect(
        303,
        authorizeUrl({ shop, clientId: config.shopify.clientId, scopes: SCOPES, redirectUri: callbackAddress(config), state }),
      );
    }),
  );

  const connectedMessage = () => {
    const { shop, problem } = accounts.shopify(id);
    return problem ? { err: problem } : { msg: `${shop} is connected. New orders will show up here on their own.` };
  };

  router.post(
    '/shopify/keys',
    whenConfirmed(async (req, res) => {
      const clean = (value) => String(value || '').trim();
      const values = { shop: clean(req.body.shop), clientId: clean(req.body.client_id) };
      try {
        await connector.withKeys(accounts.get(id), { ...values, clientSecret: clean(req.body.client_secret) });
        back(res, '/admin/shopify', connectedMessage());
      } catch (err) {
        if (!(err instanceof ConnectError)) throw err;
        connectPage(req, res, { status: 400, error: err.message, values });
      }
    }),
  );

  router.post('/shopify/check', async (req, res) => {
    await connector.subscribe(accounts.get(id));
    back(res, '/admin/shopify', connectedMessage());
  });

  router.post('/shopify/disconnect', async (req, res) => {
    await connector.disconnect(accounts.get(id));
    back(res, '/admin/shopify', { msg: 'Your store is disconnected. You can now also remove the app in your Shopify admin.' });
  });

  // ---- settings ----------------------------------------------------------------

  async function stockLocations() {
    if (!shopify.configured) return null;
    try {
      return await shopify.listLocations();
    } catch (err) {
      if (!(err instanceof ShopifyError)) throw err;
      logger.warn(`Could not read stock locations: ${err.message}`);
      return null;
    }
  }

  router.get('/settings', async (req, res) => {
    const account = accounts.get(id);
    const connection = accounts.shopify(id);
    const locations = await stockLocations();
    const { locationId = '', locationName } = account.settings;
    const options = locations ?? (locationId ? [{ id: locationId, name: locationName }] : []);
    render(req, res, {
      title: 'Settings',
      active: '/admin/settings',
      body: html`<h1>Settings</h1>

        <h2>Shopify</h2>
        <div class="card">
          ${connection?.connected
            ? html`<p>
                <strong>${connection.shop}</strong>
                ${connection.problem ? badge('needs_attention') : html`<span class="badge ok">connected</span>`}
              </p>`
            : html`<p>No store is connected yet.</p>`}
          <a class="button" href="/admin/shopify">${connection?.connected ? 'Manage the connection' : 'Connect your Shopify store'}</a>
        </div>

        <h2>Your store and orders</h2>
        <form method="post" action="/admin/settings" class="card stack">
          <label
            >Store name<input name="store_name" value="${account.store_name}" maxlength="60" required /><small
              >Your suppliers see this name.</small
            ></label
          >
          <label
            >Wait for prices<input
              name="deadline_hours"
              type="number"
              min="0"
              max="336"
              value="${own.quotes.deadlineHours}"
              required
            /><small>Hours. After that you choose from the prices you have. 0 means wait for everyone.</small></label
          >
          <label class="check"
            ><input type="checkbox" name="process_unpaid" value="1" ${own.orders.processUnpaid ? html` checked` : ''} />
            <span>Also handle orders that are not paid yet, for example cash on delivery</span></label
          >
          <label
            >Update stock in Shopify<select name="location_id">
              <option value="">No, leave my stock alone</option>
              ${options.map(
                (location) =>
                  html`<option value="${location.id}" ${location.id === locationId ? html` selected` : ''}>
                    Yes, at ${location.name}
                  </option>`,
              )}</select
            ><small
              >${locations
                ? 'Only if your suppliers tell you their stock. It sets each product to the total of all suppliers.'
                : 'Connect your store to choose a location.'}</small
            ></label
          >
          <div><button>Save</button></div>
        </form>

        <h2>Email address</h2>
        <form method="post" action="/admin/settings/email" class="card stack">
          <p>
            ${account.email}
            ${!mailer
              ? ''
              : account.email_confirmed_at
                ? html`<span class="badge ok">confirmed</span>`
                : html`<span class="badge warn">not confirmed</span>`}
          </p>
          <label>New email address<input name="email" type="email" required autocomplete="email" /></label>
          <label>Your password<input name="password" type="password" required autocomplete="current-password" /></label>
          <div><button class="secondary">Change email address</button></div>
        </form>

        <h2>Password</h2>
        <form method="post" action="/admin/settings/password" class="card stack">
          <label>Current password<input name="password" type="password" required autocomplete="current-password" /></label>
          <label
            >New password<input
              name="new_password"
              type="password"
              required
              minlength="${MIN_PASSWORD}"
              autocomplete="new-password"
            /><small>At least ${MIN_PASSWORD} characters.</small></label
          >
          <div><button class="secondary">Change password</button></div>
        </form>

        <h2>Delete account</h2>
        <details class="card">
          <summary>Delete this account and all its data</summary>
          <form method="post" action="/admin/settings/delete" class="stack">
            <p>
              This disconnects your Shopify store and deletes your suppliers, orders and history here. It cannot be undone. Suppliers' links
              stop working, so finish open orders first. Nothing changes in Shopify.
            </p>
            <label>Your password<input name="password" type="password" required autocomplete="current-password" /></label>
            <div><button class="danger">Delete my account</button></div>
          </form>
        </details>`,
    });
  });

  router.post('/settings', async (req, res) => {
    const storeName = cleanStoreName(req.body.store_name);
    const hours = Number(req.body.deadline_hours);
    if (!storeName) return back(res, '/admin/settings', { err: 'Enter the name of your store.' });
    if (req.body.deadline_hours === '' || !Number.isInteger(hours) || hours < 0 || hours > 336) {
      return back(res, '/admin/settings', { err: 'Enter between 0 and 336 hours to wait for prices.' });
    }
    const before = accounts.get(id);
    const settings = { deadlineHours: hours, processUnpaid: Boolean(req.body.process_unpaid) };
    const locationId = String(req.body.location_id || '');
    if (!locationId) Object.assign(settings, { locationId: '', locationName: '' });
    else if (locationId !== before.settings.locationId) {
      const location = (await stockLocations())?.find((l) => l.id === locationId);
      if (!location) return back(res, '/admin/settings', { err: 'That stock location was not found in your store. Nothing was saved.' });
      Object.assign(settings, { locationId, locationName: location.name });
    }
    const unpaidBefore = own.orders.processUnpaid;
    accounts.rename(id, storeName);
    accounts.saveSettings(id, settings);
    // Unpaid orders come with a message of their own from Shopify.
    if (settings.processUnpaid !== unpaidBefore && shopify.configured && !(await connector.subscribe(accounts.get(id)))) {
      return back(res, '/admin/shopify', connectedMessage());
    }
    back(res, '/admin/settings', { msg: 'Saved.' });
  });

  router.post('/settings/confirm-email', async (req, res) => {
    const account = accounts.get(id);
    if (confirmed(account)) return back(res, '/admin/shopify');
    if (mailsSent.blocked(id))
      return back(res, '/admin/shopify', { err: 'We sent several emails already. Please look in your spam folder.' });
    mailsSent.count(id);
    const sent = await mails.confirm(account);
    back(
      res,
      '/admin/shopify',
      sent ? { msg: `We sent a new link to ${account.email}.` } : { err: 'We could not send the email. Please try again later.' },
    );
  });

  router.post('/settings/email', async (req, res) => {
    const account = accounts.get(id);
    const email = cleanEmail(req.body.email);
    const fail = (err) => back(res, '/admin/settings', { err });
    if (!email) return fail('Enter a valid email address.');
    const wrong = await wrongPassword(account, req.body.password);
    if (wrong) return fail(wrong);
    if (accounts.byEmail(email) && accounts.byEmail(email).id !== id) return fail('This email address already has an account.');
    if (!mailer) {
      accounts.setEmail(id, email, { confirmed: false });
      return back(res, '/admin/settings', { msg: 'Your email address is changed.' });
    }
    if (mailsSent.blocked(id)) return fail('We sent several emails already. Please try again in an hour.');
    mailsSent.count(id);
    if (!(await mails.confirm(account, email))) return fail('We could not send an email to that address.');
    back(res, '/admin/settings', { msg: `We sent a link to ${email}. Your address changes when you open it.` });
  });

  router.post('/settings/password', async (req, res) => {
    const account = accounts.get(id);
    const wrong = await wrongPassword(account, req.body.password);
    const weak = wrong || passwordProblem(req.body.new_password, { email: account.email, storeName: account.store_name });
    if (weak) return back(res, '/admin/settings', { err: weak });
    changePassword(accounts, account, await hashPassword(req.body.new_password));
    sessions.start(res, id); // everyone else is logged out
    if (mailer) await mails.passwordChanged(account);
    back(res, '/admin/settings', { msg: 'Your password is changed. Other devices are logged out.' });
  });

  router.post('/settings/delete', async (req, res) => {
    const account = accounts.get(id);
    const wrong = await wrongPassword(account, req.body.password);
    if (wrong) return back(res, '/admin/settings', { err: wrong });
    await connector.disconnect(account);
    sessions.end(req, res);
    tenants.remove(id);
    logger.info(`Account ${account.key} was deleted by its owner.`);
    res.redirect(303, '/?deleted=1');
  });

  return router;
}
