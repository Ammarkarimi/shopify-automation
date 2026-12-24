import { BRAND } from '../../brand.js';
import { html } from '../html.js';
import { sitePage } from './site.js';

// Describes what the software does. Change this page when that changes.
export function privacyPage({ signedIn, config }) {
  return sitePage({
    title: `Privacy · ${BRAND}`,
    description: `Which data ${BRAND} keeps, who gets it, and how to delete it.`,
    signedIn,
    body: html`<main class="prose">
      <h1>Privacy</h1>
      <p class="lead">Which data ${BRAND} keeps, who gets it, and how to delete it.</p>

      <h2>Your account</h2>
      <p>
        We keep your store name, email address and settings. Your password is stored only as a scrambled code that cannot be turned back.
      </p>
      <p>We use your email address to log you in and to tell you about your orders. We do not send advertising.</p>

      <h2>Your Shopify store</h2>
      <p>
        If you connect a store, Shopify sends us its orders: the products, prices, the customer’s name, delivery address, phone number and
        email address, and any note. We use them only to get the orders shipped. The keys to your store are stored encrypted.
      </p>

      <h2>Your suppliers</h2>
      <p>We keep what you enter about them, the prices they give, and the messages exchanged with them through ${BRAND}.</p>

      <h2>Who gets this data</h2>
      <ul>
        <li>Suppliers you list for a product get the products and the delivery address when they are asked for a price.</li>
        <li>The supplier you choose also gets the customer’s name, phone number and note.</li>
        <li>WhatsApp, or our email provider, delivers these messages.</li>
        <li>Shopify gets the tracking number, and product quantities if you turn on stock updates.</li>
      </ul>
      <p>Nobody else. Your store’s data is kept apart from other stores, and other accounts cannot see it.</p>

      <h2>Cookies</h2>
      <p>One cookie keeps you logged in. We use no tracking, no analytics and no outside fonts or scripts.</p>

      <h2>Deleting data</h2>
      <p>
        You can delete your account in Settings. That removes your suppliers, orders and history from our database right away. If you
        connected your store with one click and remove the app from it, we delete your customers’ details when Shopify tells us to, which is
        two days later. The same happens when Shopify passes on a customer’s request to be forgotten.
      </p>

      ${config.supportEmail
        ? html`<h2>Questions</h2>
            <p>Write to <a href="mailto:${config.supportEmail}">${config.supportEmail}</a>.</p>`
        : ''}
    </main>`,
  });
}
