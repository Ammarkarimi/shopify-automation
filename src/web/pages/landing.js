import { BRAND } from '../../brand.js';
import { html, raw } from '../html.js';
import { sitePage } from './site.js';

// The example order used all over the page. "You keep" is worked out, never typed in.
const PAID = 34.8;
const OFFERS = [
  { name: 'HomeGoods Direct', price: 10.7, days: 6, tag: 'best price' },
  { name: 'Budget Global', price: 10.9, days: 12 },
  { name: 'Wang Trading', price: 11.5, days: 9 },
  { name: 'FastShip US', price: 11.8, days: 3, tag: 'usual supplier' },
];
const usd = (value) => `$${value.toFixed(2)}`;
const result = ({ price, days }) => ({
  who: `It arrives in about ${days} days.`,
  keep: usd(PAID - price),
});

const board = html`<form class="board" id="board" data-paid="${PAID}">
  <div class="board-head">
    <div>
      <strong>Order #1048</strong>
      <span>2 × Ceramic mug, black. To Austin, Texas</span>
    </div>
    <span class="paid">Paid ${usd(PAID)}</span>
  </div>
  <fieldset>
    <legend>An example. Which supplier would you choose?</legend>
    ${OFFERS.map(
      (offer, i) =>
        html`<label class="offer" style="--i:${i}">
          <input type="radio" name="offer" value="${i}" data-price="${offer.price}" data-days="${offer.days}" ${i ? '' : html`checked`} />
          <span class="who">${offer.name} ${offer.tag ? html`<em class="${i ? '' : 'good'}">${offer.tag}</em>` : ''}</span>
          <span class="days">${offer.days} days</span>
          <strong>${usd(offer.price)}</strong>
        </label>`,
    )}
  </fieldset>
  <div class="outcome" aria-live="polite">
    <p id="who">${result(OFFERS[0]).who}</p>
    <p>You keep <strong id="keep">${result(OFFERS[0]).keep}</strong></p>
  </div>
</form>`;

// An open cardboard box with the two mugs of the order. Light comes from the top left.
export const parcel = raw(`<svg class="parcel" viewBox="0 0 640 560" role="img" aria-label="An open parcel with two black mugs inside">
  <path d="M70 200 330 105 560 190 300 300z" fill="#8f5f2e"/>
  <path d="M70 200 330 105 330 190 100 285z" fill="#a8733c"/>
  <path d="M330 105 560 190 535 275 330 190z" fill="#b98146"/>
  <path d="M70 200 330 105 285 40 28 128z" fill="#e6b57c"/>
  <path d="M330 105 560 190 616 118 382 38z" fill="#f2cb99"/>
  <g>
    <path d="M356 118c44-16 74 4 66 38s-40 52-66 46l4-22c18 2 34-8 38-24s-12-26-36-18z" fill="#262c47"/>
    <path d="M232 92v190h132V92z" fill="#171b30"/><path d="M232 92v190h30V92z" fill="#2d3454"/><path d="M270 92v190h9V92z" fill="#59628c"/>
    <ellipse cx="298" cy="92" rx="66" ry="21" fill="#3b4369"/><ellipse cx="298" cy="94" rx="55" ry="15" fill="#0b0e1c"/>
  </g>
  <g>
    <path d="M480 176c40-14 66 4 58 34s-34 46-58 42l4-20c16 0 28-8 32-20s-12-24-34-16z" fill="#262c47"/>
    <path d="M362 156v190h122V156z" fill="#171b30"/><path d="M362 156v190h27V156z" fill="#2d3454"/><path d="M397 156v190h8V156z" fill="#59628c"/>
    <ellipse cx="423" cy="156" rx="61" ry="20" fill="#3b4369"/><ellipse cx="423" cy="158" rx="50" ry="14" fill="#0b0e1c"/>
  </g>
  <path d="M70 200 300 300 300 540 88 425z" fill="#dda768"/>
  <path d="M300 300 560 190 542 420 300 540z" fill="#c18a4c"/>
  <path d="M70 200 300 300 300 372 74 262z" fill="#c4914f"/>
  <path d="M300 300 560 190 556 246 300 372z" fill="#a87339"/>
  <path d="M70 200 300 300 262 372 14 262z" fill="#f0c792"/>
  <path d="M300 300 560 190 622 246 352 368z" fill="#e3b074"/>
  <path d="M70 200 300 300 298 304 68 204z" fill="#fae0bb"/>
  <g transform="matrix(.92 -.42 0 1 452 408)" fill="none" stroke="#7c5021" stroke-width="7"><path d="M14 40V6M2 18 14 5l12 13M48 40V6M36 18 48 5l12 13M0 50h62"/></g>
</svg>`);

const steps = [
  {
    title: 'A customer orders',
    text: 'They buy on your Shopify store, as usual. The order shows up here on its own.',
    art: html`<div class="slip"><b>Order #1048</b><span>2 × Ceramic mug</span><span>Austin, Texas</span></div>`,
  },
  {
    title: 'Suppliers are asked',
    text: 'Everyone who sells that product gets a message with the product, quantity and address.',
    art: html`<div class="asks"><span>WhatsApp</span><span>WhatsApp</span><span>Email</span><span>WhatsApp</span></div>`,
  },
  {
    title: 'You choose',
    text: 'Prices come in side by side. The best price and your usual supplier are marked.',
    art: html`<div class="tags"><span>$11.80</span><span class="best">$10.70</span><span>$11.50</span></div>`,
  },
  {
    title: 'They ship it',
    text: 'The supplier sends it to your customer. Shopify emails the customer the tracking number.',
    art: html`<div class="slip"><b>On the way</b><span>UPS 1Z999AA1…6784</span><i class="road"></i></div>`,
  },
];

const phone = html`<div class="phone" role="img" aria-label="A price request on a supplier's phone, with a button to enter the price">
  <div class="chat-head">Mug &amp; Co.</div>
  <div class="chat">
    <div class="bubble">
      <p>Hello HomeGoods Direct,</p>
      <p>Mug &amp; Co. has a new order and needs your price. The reference is #1048-Q24.</p>
      <p>Products: 2 x HG-MUG-B Ceramic mug (Black)</p>
      <p>Deliver to: 742 Evergreen Terrace, Austin, Texas, 78701, United States</p>
      <p>This is only a price request, so please do not ship anything yet.</p>
      <span class="tap">Enter your price</span>
    </div>
  </div>
</div>`;

const answer = html`<div class="answer" aria-hidden="true">
  <b>What is your best price?</b>
  <span>Price per mug <i>3.60</i></span>
  <span>Shipping <i>3.50</i></span>
  <span>Days to deliver <i>6</i></span>
  <em>Send price</em>
</div>`;

const troubles = [
  ['A supplier doesn’t answer', 'After 24 hours you choose from the prices you have.'],
  ['The supplier you chose says no', 'You get an email and pick the next one. Their prices are still there.'],
  ['The customer cancels', 'If it hasn’t shipped yet, the supplier is told not to send it.'],
  ['A message can’t be delivered', 'It is tried again. If it still fails, you see which supplier and why.'],
];

const questions = [
  [
    'Is it really free?',
    'Yes. An account costs nothing and we don’t ask for a card. You still pay your suppliers for the products and Shopify for your store, as you do now.',
  ],
  ['Do I need to hold any stock?', 'No. Your suppliers keep the products and ship them directly to your customers.'],
  [
    'What do my suppliers need?',
    'A phone or an email address. They open a link, type in their price and later the tracking number. They don’t create an account.',
  ],
  ['Does it choose a supplier for me?', 'No. It shows you every price, and nothing is ordered until you pick one.'],
  [
    'What can suppliers see about my customers?',
    'When they are asked for a price, only the products and the delivery address. The customer’s name and phone number go only to the supplier you choose.',
  ],
  [
    'What does it do in my Shopify store?',
    'It reads new orders and adds the tracking number when a supplier ships. If you turn on stock updates, it also updates product quantities. You can disconnect it at any time.',
  ],
];

export function landingPage({ signedIn, deleted }) {
  const start = signedIn
    ? html`<a class="btn big" href="/admin">Open your dashboard</a>`
    : html`<a class="btn big" href="/signup">Create free account</a>`;
  return sitePage({
    title: `${BRAND}: supplier prices for every Shopify order`,
    description:
      'When a customer orders on your Shopify store, every supplier is asked for a price on WhatsApp or email. You choose one, and they ship to your customer.',
    signedIn,
    script: 'landing.js',
    body: html`<main>
      ${deleted ? html`<p class="wide message" role="status">Your account and its data are deleted.</p>` : ''}
      <section class="hero">
        <div class="wide">
          <div class="pitch">
            <h1>Every supplier’s price, on every order</h1>
            <p class="lead">
              Sell on Shopify without holding stock. When a customer orders, ${BRAND} asks all your suppliers for a price. You pick one, and
              they ship straight to your customer.
            </p>
            <p class="actions">${start}<a class="plain" href="#how">See how it works</a></p>
            <p class="small">Free. No card needed.</p>
          </div>
          <div class="stage">${parcel}${board}</div>
        </div>
      </section>

      <section id="how" class="wide how">
        <h2>How an order gets to your customer</h2>
        <ol>
          ${steps.map(
            ({ title, text, art }) =>
              html`<li>
                <div class="art" aria-hidden="true">${art}</div>
                <h3>${title}</h3>
                <p>${text}</p>
              </li>`,
          )}
        </ol>
      </section>

      <section id="suppliers" class="kraft">
        <div class="wide">
          <div class="phones">${phone}${answer}</div>
          <div>
            <h2>Your suppliers only need their phone</h2>
            <p class="lead">
              They get a WhatsApp message or an email, tap the button and type in a price. There is nothing to install and no account to
              create.
            </p>
            <p>Prefer to chat? If a supplier simply writes back, their answer appears on the order and you enter the price yourself.</p>
          </div>
        </div>
      </section>

      <section class="wide money">
        <h2>See what you earn before you order</h2>
        <div class="bar" role="img" aria-label="Of $34.80 paid, the supplier gets $10.70 and you keep $24.10">
          <div style="flex:10.7"><b>$10.70</b><span>supplier, with shipping</span></div>
          <div style="flex:24.1"><b>$24.10</b><span>you keep, before payment fees and ads</span></div>
        </div>
        <p class="lead">
          Every order shows what the customer paid, what the supplier charges and what is left for you. It also keeps a full history: who
          was asked, what they offered, and what you paid last time.
        </p>
      </section>

      <section class="trouble">
        <div class="wide">
          <h2>When something goes wrong, you hear about it</h2>
          <dl>
            ${troubles.map(
              ([what, then]) =>
                html`<div>
                  <dt>${what}</dt>
                  <dd>${then}</dd>
                </div>`,
            )}
          </dl>
        </div>
      </section>

      <section id="questions" class="wide questions">
        <h2>Questions</h2>
        <div>
          ${questions.map(
            ([question, text]) =>
              html`<details>
                <summary>${question}</summary>
                <p>${text}</p>
              </details>`,
          )}
        </div>
      </section>

      <section class="last">
        <div class="wide">
          <h2>Set it up before your next order</h2>
          <p class="lead">Create an account, connect your Shopify store and add your suppliers.</p>
          <p>${start}</p>
        </div>
      </section>
    </main>`,
  });
}
