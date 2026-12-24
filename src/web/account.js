import { Router } from 'express';
import { BRAND } from '../brand.js';
import { MIN_PASSWORD, checkPassword, hashPassword, passwordProblem } from '../passwords.js';
import { html } from './html.js';
import { parcel } from './pages/landing.js';
import { sitePage } from './pages/site.js';
import { createLimiter, neverCache, safeNext } from './security.js';

const CONFIRM_MINUTES = 3 * 1440;
const RESET_MINUTES = 60;
const SLOW_DOWN = 'Too many attempts. Please wait 15 minutes and try again.';

// Checked against when nobody has the email address, so that takes as long as a wrong password.
const nobody = hashPassword('nobody has this password');

export const cleanEmail = (value) => {
  const email = String(value || '').trim();
  return email.length <= 254 && /^[^\s@<>",;:\\()[\]]+@[^\s@<>",;:\\()[\]]+\.[^\s@.<>",;:\\()[\]]+$/.test(email) ? email : null;
};
// Also ends up in email headers and in WhatsApp messages.
export const cleanStoreName = (value) =>
  String(value || '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim()
    .slice(0, 60);

/** The emails that prove an address belongs to someone. */
export function createAccountMails({ accounts, mailer, config, logger }) {
  async function send(mail) {
    try {
      await mailer.sendMail(mail);
      return true;
    } catch (err) {
      logger.error(`Could not send an account email: ${err.message}`);
      return false;
    }
  }
  return {
    confirm(account, email = account.email) {
      accounts.dropTokens(account.id, 'confirm');
      const link = `${config.publicUrl}/confirm?token=${accounts.issueToken(account.id, 'confirm', CONFIRM_MINUTES, email)}`;
      return send({
        to: email,
        subject: `Confirm your email address for ${BRAND}`,
        text: `Hello,\n\nPlease confirm that this is your email address:\n\n${link}\n\nThe link works for 3 days. If you did not create an account at ${BRAND}, you can ignore this email.\n`,
      });
    },
    reset(account) {
      accounts.dropTokens(account.id, 'reset');
      const link = `${config.publicUrl}/reset?token=${accounts.issueToken(account.id, 'reset', RESET_MINUTES)}`;
      return send({
        to: account.email,
        subject: `Choose a new password for ${BRAND}`,
        text: `Hello,\n\nChoose a new password here:\n\n${link}\n\nThe link works for one hour. If you did not ask for this, you can ignore this email. Your password stays the same.\n`,
      });
    },
    passwordChanged: (account) =>
      send({
        to: account.email,
        subject: `Your ${BRAND} password was changed`,
        text: `Hello,\n\nThe password of your ${BRAND} account was just changed. If this was not you, choose a new one right away:\n\n${config.publicUrl}/forgot\n`,
      }),
  };
}

const field = ({ label, name, type = 'text', value = '', hint, ...attributes }) =>
  html`<label class="field"
    ><span>${label}</span
    ><input
      name="${name}"
      type="${type}"
      value="${value}"
      ${Object.entries(attributes).map(([key, setting]) => html` ${key}="${setting}"`)}
      required
    />${hint ? html`<small>${hint}</small>` : ''}</label
  >`;
const newPassword = (label = 'Password') =>
  field({
    label,
    name: 'password',
    type: 'password',
    autocomplete: 'new-password',
    minlength: MIN_PASSWORD,
    maxlength: 200,
    hint: `At least ${MIN_PASSWORD} characters.`,
  });

function formPage({ title, intro, error, notice, form, after, signedIn }) {
  return sitePage({
    title: `${title} · ${BRAND}`,
    signedIn,
    minimal: true,
    script: 'account.js',
    body: html`<main class="account">
      <div class="account-form">
        <h1>${title}</h1>
        ${intro ? html`<p class="lead">${intro}</p>` : ''} ${error ? html`<p class="message bad" role="alert">${error}</p>` : ''}
        ${notice ? html`<p class="message" role="status">${notice}</p>` : ''} ${form ?? ''}
        ${after ? html`<p class="after">${after}</p>` : ''}
      </div>
      <div class="account-side">${parcel}</div>
    </main>`,
  });
}

/** Sign-up, log-in, log-out, email confirmation and password reset. */
export function accountRouter({ accounts, tenants, mails, mailer, sessions, config }) {
  const router = Router();
  const byAddress = createLimiter({ max: 30, minutes: 15 });
  const byLogin = createLimiter({ max: 10, minutes: 15 });
  const signups = createLimiter({ max: 10, minutes: 60 });
  const resets = createLimiter({ max: 3, minutes: 60 });
  router.use(neverCache);

  // ---- sign up ---------------------------------------------------------------

  const signupPage = ({ error, storeName = '', email = '' } = {}) =>
    formPage({
      title: 'Create your free account',
      intro: 'Next you connect your Shopify store and add your suppliers.',
      error,
      form: html`<form method="post" action="/signup">
        ${field({
          label: 'Store name',
          name: 'store_name',
          value: storeName,
          autocomplete: 'organization',
          maxlength: 60,
          hint: 'Your suppliers see this name.',
        })}
        ${field({ label: 'Email', name: 'email', type: 'email', value: email, autocomplete: 'email', maxlength: 254 })} ${newPassword()}
        <button class="btn big">Create free account</button>
      </form>`,
      after: html`Already have an account? <a href="/login">Log in</a>. How we handle your data: <a href="/privacy">Privacy</a>.`,
    });

  router.get('/signup', (req, res) => {
    if (req.account) return res.redirect('/admin');
    res.send(signupPage());
  });

  router.post('/signup', async (req, res) => {
    const storeName = cleanStoreName(req.body.store_name);
    const email = cleanEmail(req.body.email);
    const password = String(req.body.password || '');
    const again = (status, error) => res.status(status).send(signupPage({ error, storeName, email: req.body.email }));
    if (!storeName) return again(400, 'Enter the name of your store.');
    if (!email) return again(400, 'Enter a valid email address.');
    const weak = passwordProblem(password, { email, storeName });
    if (weak) return again(400, weak);
    if (signups.blocked(req.ip)) return again(429, 'Too many new accounts from your connection. Please try again in an hour.');
    signups.count(req.ip);
    const account = accounts.create({ storeName, email, passwordHash: await hashPassword(password) });
    if (!account)
      return again(
        409,
        html`This email address already has an account. <a href="/login">Log in</a> or <a href="/forgot">choose a new password</a>.`,
      );
    if (mailer) await mails.confirm(account);
    sessions.end(req, res);
    sessions.start(res, account.id);
    res.redirect(303, '/admin');
  });

  // ---- log in and out ----------------------------------------------------------

  const loginPage = ({ error, notice, email = '', next = '/admin' } = {}) =>
    formPage({
      title: 'Log in',
      error,
      notice,
      form: html`<form method="post" action="/login">
        <input type="hidden" name="next" value="${next}" />
        ${field({ label: 'Email', name: 'email', type: 'email', value: email, autocomplete: 'username' })}
        ${field({ label: 'Password', name: 'password', type: 'password', autocomplete: 'current-password' })}
        <button class="btn big">Log in</button>
      </form>`,
      after: html`<a href="/forgot">Forgot your password?</a> New here? <a href="/signup">Create a free account</a>.`,
    });

  router.get('/login', (req, res) => {
    const next = safeNext(req.query.next);
    if (req.account) return res.redirect(next);
    res.send(loginPage({ next, notice: req.query.bye && 'You are logged out.' }));
  });

  router.post('/login', async (req, res) => {
    const email = String(req.body.email || '').trim();
    const next = safeNext(req.body.next);
    const login = `${req.ip} ${email.toLowerCase()}`;
    const again = (status, error) => res.status(status).send(loginPage({ error, email, next }));
    if (byAddress.blocked(req.ip) || byLogin.blocked(login)) return again(429, SLOW_DOWN);
    byAddress.count(req.ip);
    byLogin.count(login);
    const account = accounts.byEmail(email);
    const right = await checkPassword(req.body.password, account?.password_hash ?? (await nobody));
    if (!account || !right) return again(401, 'This email address and password do not match.');
    byLogin.clear(login);
    sessions.end(req, res);
    sessions.start(res, account.id);
    res.redirect(303, next);
  });

  router.post('/logout', (req, res) => {
    sessions.end(req, res);
    res.redirect(303, '/login?bye=1');
  });

  // ---- confirm an email address ----------------------------------------------

  // Mail programs open links to check them, so opening the link does not confirm anything yet.
  const usedUp = (what) =>
    formPage({
      title: 'This link no longer works',
      intro: `It was already used, or it is too old. ${what}`,
      after: html`<a href="/login">Log in</a>`,
    });

  router.get('/confirm', (req, res) => {
    const found = accounts.peekToken(req.query.token, 'confirm');
    if (!found) return res.status(404).send(usedUp('Log in to see whether your address is confirmed, or to get a new link.'));
    res.send(
      formPage({
        title: 'Confirm your email address',
        intro: html`This is where your order alerts go: <strong>${found.data}</strong>`,
        form: html`<form method="post" action="/confirm">
          <input type="hidden" name="token" value="${req.query.token}" /><button class="btn big">Confirm</button>
        </form>`,
      }),
    );
  });

  router.post('/confirm', (req, res) => {
    const found = accounts.takeToken(req.body.token, 'confirm');
    if (!found) return res.status(404).send(usedUp('Log in to see whether your address is confirmed, or to get a new link.'));
    if (!accounts.setEmail(found.account_id, found.data, { confirmed: true })) {
      return res.status(409).send(formPage({ title: 'This address is taken', intro: `${found.data} already belongs to another account.` }));
    }
    if (req.account?.id === found.account_id) return res.redirect(303, '/admin?msg=Your+email+address+is+confirmed.');
    res.send(loginPage({ notice: 'Your email address is confirmed. You can log in now.', email: found.data }));
  });

  // ---- forgotten password --------------------------------------------------------

  const forgotPage = (options = {}) =>
    formPage({
      title: 'Choose a new password',
      intro: 'Enter your email address and we will send you a link.',
      ...options,
      form: html`<form method="post" action="/forgot">
        ${field({ label: 'Email', name: 'email', type: 'email', autocomplete: 'username' })}<button class="btn big">Send the link</button>
      </form>`,
      after: html`<a href="/login">Back to log in</a>`,
    });

  router.get('/forgot', (req, res) => res.send(forgotPage()));

  router.post('/forgot', (req, res) => {
    if (!mailer) return res.status(503).send(forgotPage({ error: 'We cannot send email at the moment. Please try again later.' }));
    const email = String(req.body.email || '').trim();
    if (byAddress.blocked(req.ip)) return res.status(429).send(forgotPage({ error: SLOW_DOWN }));
    byAddress.count(req.ip);
    const account = accounts.byEmail(email);
    if (account && !resets.blocked(account.id)) {
      resets.count(account.id);
      mails.reset(account); // not awaited: how long this takes would tell whether the account exists
    }
    res.send(
      formPage({
        title: 'Check your email',
        intro: `If ${email || 'this address'} has an account, a link is on its way. It works for one hour.`,
        after: html`Nothing there? Look in your spam folder, or <a href="/forgot">try another address</a>.`,
      }),
    );
  });

  const resetPage = (token, error) =>
    formPage({
      title: 'Choose a new password',
      error,
      form: html`<form method="post" action="/reset">
        <input type="hidden" name="token" value="${token}" />${newPassword('New password')}<button class="btn big">Save and log in</button>
      </form>`,
    });
  const expired = () => usedUp('Ask for a new one under “Forgot your password?”.');

  router.get('/reset', (req, res) => {
    if (!accounts.peekToken(req.query.token, 'reset')) return res.status(404).send(expired());
    res.send(resetPage(req.query.token));
  });

  router.post('/reset', async (req, res) => {
    const { token } = req.body;
    const found = accounts.peekToken(token, 'reset');
    if (!found) return res.status(404).send(expired());
    const account = accounts.get(found.account_id);
    const weak = passwordProblem(req.body.password, { email: account.email, storeName: account.store_name });
    if (weak) return res.status(400).send(resetPage(token, weak));
    const passwordHash = await hashPassword(req.body.password);
    if (!accounts.takeToken(token, 'reset')) return res.status(404).send(expired());
    changePassword(accounts, account, passwordHash);
    accounts.setEmail(account.id, account.email, { confirmed: true }); // the link reached them there
    sessions.start(res, account.id);
    res.redirect(303, '/admin?msg=Your+new+password+is+saved.');
  });

  return router;
}

// Logs out everyone, and cancels links that could still change the account.
export function changePassword(accounts, account, passwordHash) {
  accounts.setPassword(account.id, passwordHash);
  accounts.endAllSessions(account.id);
  accounts.dropTokens(account.id, 'confirm');
  accounts.dropTokens(account.id, 'reset');
}
