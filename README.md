# Shopify Order Router

Run a Shopify store **without holding inventory**. You list products in Shopify; several suppliers
(3–4 or more) can supply each one. When a customer pays, this platform asks every supplier of that
product for a price, shows you the **best price** next to the **supplier you usually buy from**, and
sends the order to the one **you choose**. Their tracking number goes back to Shopify, which emails
the customer.

Anyone can sign up for a free account on the website, connect their own Shopify store and start using it.
Every store has its own suppliers, orders and database, and no account can see another's.

```
 Customer pays in Shopify
          │
          ▼
 Every supplier of that product gets a message: product, quantity, delivery address
          │
          ▼
 Suppliers answer with their price, shipping cost and delivery time
          │
          ▼
 You compare: best price · usual supplier · everyone else  ──►  you choose one
          │
          ▼
 The chosen supplier gets the order and ships it to the customer
          │
          ▼
 Tracking number ──► Shopify ──► customer
```

## What it does

- **Watches Shopify for paid orders** and finds every supplier who lists the product and ships to
  the customer's country.
- **Asks all of them for a price at once**, in whatever way suits each supplier:
  - **WhatsApp**: sent automatically from your business number, with a button to a page where they enter
    their price. You see whether each message was delivered and read, and anything they write back
    appears next to the order. See [WhatsApp](#4-whatsapp).
  - **Email**: a message with a private link to a page where they type their price. Suppliers need no
    account or software.
  - **Webhook / API**: a signed JSON POST to the supplier's system, which answers through a REST API.
  - **Manual**: you contact them yourself. The order page has a ready-made message, which opens in your
    own WhatsApp with one click, and a form where you enter the price they give you.
- **Puts the prices side by side.** *Best price* is the lowest total including shipping. *Usual
  supplier* is whoever you bought these products from most often. You also see delivery time and what
  you paid each supplier last time.
- **Lets you choose.** Nothing is ordered until you click *Choose*. You can choose before everyone has
  answered, and an order with several products can be split between suppliers.
- **Sends the order to the chosen supplier** with the customer's full address, and takes their
  tracking number.
- **Closes the loop with Shopify.** When the supplier ships, the platform creates the Shopify
  fulfillment with the tracking number, and Shopify emails your customer. If Shopify is down, it retries.
- **Tells you when it needs you.** You get an email when prices are ready to compare, when nobody can
  supply an order, or when the chosen supplier declines or doesn't accept within 48 hours. In that
  last case you choose again from the remaining prices.
- **Protects your customer's details.** A price request contains the delivery address but not the
  customer's name, phone or email. Only the supplier you choose gets the name and phone.
- **Handles cancellations.** Cancel in Shopify and open price requests and supplier orders close too.
- **Keeps Shopify stock honest**, if your suppliers report stock: Shopify inventory is set to the total
  across your suppliers.

Prefer no clicking at all? Set `SUPPLIER_SELECTION=auto` and the platform picks a supplier by itself
from price lists you enter up front. See [Automatic mode](#automatic-mode).

## Accounts

| Landing page | Sign up |
| --- | --- |
| ![Landing page](docs/screenshots/13-landing-page.png) | ![Sign up](docs/screenshots/14-sign-up.png) |

| First steps | Connect a store |
| --- | --- |
| ![First steps](docs/screenshots/15-first-steps.png) | ![Connect Shopify](docs/screenshots/16-connect-shopify.png) |

1. **Sign up** with a store name, an email address and a password, then confirm the address.
2. **Connect Shopify**, either with one click (needs [your own Shopify app](#3-one-click-connection-to-shopify))
   or with the keys of an app the store owner creates themselves.
3. **Add suppliers** and the products each of them can ship.

*Settings* has the store name, how long to wait for prices, cash on delivery, stock updates, email address,
password, and deleting the account.

## See it in action

A walkthrough with four demo suppliers. All names and addresses are made up. (These pictures are from before
the dashboard got the look above; the steps are the same.)

### 1. A customer orders, and every supplier is asked for a price

Sarah in Austin buys 2 mugs. All four suppliers who list that mug are asked straight away. Suppliers on
WhatsApp get this (the text is exactly what is sent; the chat around it is drawn for illustration):

<img src="docs/screenshots/01-price-request-whatsapp.png" width="360" alt="Price request on WhatsApp">

Suppliers on email get the same as [an email](docs/screenshots/04-price-request-email.png).

### 2. Suppliers answer with their price

The button opens a page where they enter their price, shipping and delivery time. No account needed.

<img src="docs/screenshots/02-supplier-enters-price.png" width="360" alt="Supplier enters a price on their phone">

### 3. Prices come in on the order page

![Waiting for the remaining prices](docs/screenshots/03-waiting-for-prices.png)

Wang Trading didn't tap the button but simply wrote back. Their answer shows under their name, and you
get it by email. Click *Enter price* to add it to the comparison. The platform never reads prices out of
chat messages by itself, because a misread price would cost you money.

### 4. You compare and choose

When everyone has answered, or after 24 hours, you get an email with the result:

![Email: choose a supplier](docs/screenshots/05-choose-email.png)

On the order page, the best price and your usual supplier are at the top, with everyone else below:

![Best price and usual supplier side by side](docs/screenshots/06-compare-and-choose.png)

### 5. The chosen supplier gets the order

Only now does a supplier see who the customer is.

<img src="docs/screenshots/08-order-whatsapp.png" width="360" alt="The order on WhatsApp">

The others see on their page that the order went to someone else.

![What the other suppliers see](docs/screenshots/09-other-supplier-sees.png)

### 6. They ship it, and the customer gets tracking

<img src="docs/screenshots/10-supplier-adds-tracking.png" width="360" alt="Supplier adds tracking on their phone">

The tracking number goes to Shopify, which emails Sarah. The order page keeps the whole story.

![Finished order](docs/screenshots/11-shipped.png)

### Orders with several products

Suppliers can quote for only some of the products. *Best price* always compares complete offers;
*lowest* marks the cheapest price per product. Untick a product to buy it from someone else.

![Several products](docs/screenshots/12-several-products.png)

### The dashboard

![Dashboard](docs/screenshots/07-dashboard.png)

## Quick start (local demo, 2 minutes)

Requires Node.js 22.9 or newer.

```bash
npm install
cp .env.example .env
# In .env set: APP_SECRET=<any 32 random chars>, PUBLIC_URL=http://localhost:3000
npm run seed            # a demo account with 3 suppliers; prints its password
npm start               # http://localhost:3000
npm run simulate-order -- MUG-BLK:2 CAP-RED --country=US    # in another terminal
npm run simulate-order -- MUG-BLK --country=DE
```

Open the order on the dashboard. The demo suppliers are "manual", so under each one click *Enter price*
(or open the link in *Message* to see the page a supplier gets), then choose one.

## Going live

Steps 1 to 4 are for whoever runs the platform. Steps 5 and 6 are for each store owner.

### 1. Deploy the server

It needs a public HTTPS address and a persistent disk for its databases (SQLite files).
Any small VPS or a host like Railway, Render or Fly.io works:

```bash
docker build -t order-router .
docker run -d --name order-router -p 3000:3000 -v order-data:/data --env-file .env order-router
```

Set `PUBLIC_URL` to the https address and `APP_SECRET` to a long random string. **Never change
`APP_SECRET` later**: it encrypts the stores' Shopify keys and signs the suppliers' links.

Back up the `/data` volume, since it holds all accounts, suppliers, orders and history.

### 2. Email

Set `SMTP_URL` (any provider: Google Workspace, Postmark, SendGrid, Mailgun, Amazon SES…) and `EMAIL_FROM`.
Without it nobody can confirm their address or reset a forgotten password, suppliers can't be reached by
email, and store owners get no alerts when prices are ready or an order has a problem. All stores send from
this one address, under their own store name; answers go to the store owner.

### 3. One-click connection to Shopify

**Without this step** store owners connect with their own keys: *Connect your Shopify store* walks them
through creating an app in the Shopify Dev Dashboard. That works right away and needs no review.

For the *Connect with one click* button you need one Shopify app of your own:

1. In the Shopify Dev Dashboard, create an app with these settings:

   | Setting | Value |
   | --- | --- |
   | App URL | `https://your-address/shopify/install` |
   | Redirect URL | `https://your-address/shopify/callback` |
   | Scopes | `read_orders,write_merchant_managed_fulfillment_orders,read_products,write_inventory` |
   | Compliance webhooks (all three) | `https://your-address/webhooks/shopify` |

2. Choose **public distribution**, and request access to **protected customer data** with name, email,
   address and phone. Orders arrive without a delivery address otherwise.
3. Put the client ID and secret into `.env` as `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`, and restart.
4. Try it with a development store, then submit the app for review. Until Shopify has
   [approved it](https://shopify.dev/docs/apps/launch/distribution/select-distribution-method), other
   people's stores can't use the button.

### 4. WhatsApp

Messages are sent through Meta's official WhatsApp Business API. (Tools that remote-control a normal
WhatsApp account break WhatsApp's rules and can get your number banned, so this platform doesn't use them.) **All stores send from this one number**, and
you pay Meta for all of them. `MESSAGES_PER_DAY` limits each store. Every message names the store it is from.

**Before you start, you need**

- **A phone number for your business** that isn't in use in the WhatsApp or WhatsApp Business app. It must
  be able to receive an SMS or call once. If it is in the app now, delete that WhatsApp account first.
  A separate number is easiest: this one can't be used in the app any more, and replies to it arrive on
  your dashboard and by email instead.
- **A payment method.** Meta charges a small amount per delivered message, depending on the supplier's
  country: see [WhatsApp pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing).
  Replies you receive are free.
- **Your suppliers' agreement** to get orders on WhatsApp. Asking them once is enough;
  [Meta requires it](https://developers.facebook.com/documentation/business-messaging/whatsapp/getting-opt-in).

**Set it up**

1. On [developers.facebook.com/apps](https://developers.facebook.com/apps), create an app with the use case
   *Connect with customers through WhatsApp*, and connect your business portfolio.
2. On the app's *WhatsApp → API Setup* page, add your phone number and a payment method. Copy the **Phone
   number ID** and the **WhatsApp Business Account ID** into `.env`.
   *Just trying it out?* Use the free test number on that page. It only reaches numbers you list there.
3. On *App settings → Basic*, copy the **App ID** and **App secret** into `.env`.
4. In [Business settings](https://business.facebook.com/settings) → *Users → System users*, add a system
   user. Give it full control of the app and of the WhatsApp account, then generate a token with the
   permissions `whatsapp_business_messaging`, `whatsapp_business_management` and `business_management`.
   Choose *never* expires, or note the date: messages stop when it expires. Copy it into `.env` as
   `WHATSAPP_ACCESS_TOKEN`.
5. Restart the server, and with it running:

   ```bash
   npm run setup-whatsapp        # in Docker: docker exec order-router npm run setup-whatsapp
   ```

   This checks everything, sends the three message texts (price request, order, cancellation) to Meta for
   approval, and subscribes to delivery reports and replies. If your number still has to be registered,
   it tells you how.
6. Meta reviews the texts, which can take up to 24 hours. Run the command again until it says **Ready**.
7. Publish the app in the Meta dashboard (it asks for an icon and a link to your privacy policy).

Then set each supplier to *WhatsApp* and enter their number with its country code, like `+92 300 1234567`.

**Good to know**

- If a message can't be delivered it is sent again a few times. After that the supplier shows as *not
  reached* on the order page, with the reason.
- To answer a supplier, open the order, then *Message → Open in WhatsApp*. That uses your own WhatsApp.
- Voice messages, photos and files show up as "[voice message]", "[photo]" and so on. They can't be opened
  here, so ask the supplier to write the price or use the button.
- Changed `PUBLIC_URL`? Run the command again. The buttons contain the address, so Meta reviews them again.
- The message texts are in `src/whatsapp/templates.js`. After changing one, run the command again.

**Until this is set up**, set suppliers to *Manual* and enter their WhatsApp number. *Send on WhatsApp* on the
order page then opens your own WhatsApp with the message already written, and you press send.

### 5. Set up products in Shopify

- Give **every variant a SKU**, the key that links a Shopify product to the suppliers who have it.
- Turn on *Track quantity* so the stock sync can mark products sold out when no supplier has stock.
- Keep shipping rates and processing times in Shopify realistic for your slowest likely supplier.

### 6. Add your suppliers

In the dashboard → *Suppliers*: add each supplier, choose how they receive messages, then add the
products they can supply. Only the SKU is required, since they quote a price for each order. Use the
form or paste CSV:

```csv
sku,supplier_sku,cost,shipping_cost,shipping_days,stock,ships_to
MUG-BLK,A-1001,4.20,3.50,8,250,"US CA"
TEE-WHT-M,T-778,6.10,3.00,12,,*
```

`supplier_sku` = the supplier's own product code. `stock` empty = unknown/unlimited. `ships_to` = `*`
(everywhere) or two-letter country codes. `cost`, `shipping_cost` and `shipping_days` are only used in
[automatic mode](#automatic-mode).

## How prices are compared

- **Best price**: the lowest total (price × quantity + shipping) among suppliers who quoted for *every*
  product that still needs a supplier. If two are equal, the faster one.
- **Usual supplier**: whoever you bought these products from in the most orders; if equal, the most
  recent. Purchases count from the moment an order is sent through this platform, so this starts
  empty and fills in as you use it.
- Suppliers are asked for prices in the currency of the Shopify order.
- After 24 hours (change it in *Settings*) silent suppliers no longer hold up the order. A late answer
  is still accepted until you have chosen.
- Suppliers can correct their price until you choose.

## Automatic mode

With `SUPPLIER_SELECTION=auto` (for the whole platform) nobody is asked for a price. The platform picks a supplier from the
costs, shipping charges and delivery days in your price lists, sends the order, and moves it to the next
best supplier if the first one declines or doesn't respond. Products without a cost are skipped.

For each order it builds candidate plans:

- one plan per supplier that can ship **every** item, and
- one **mixed** plan taking the best supplier for each item separately.

Each plan is scored on:

| Factor | Measured as | Default weight |
| --- | --- | --- |
| Cost | items + one shipping charge **per package** | 0.5 |
| Speed | the slowest package's delivery days | 0.3 |
| Reliability | the weakest supplier's score | 0.2 |

Because every extra package adds its shipping charge, splitting only wins when it is genuinely cheaper
or faster. A supplier is only eligible if it is active, lists the SKU, ships to the customer's
country, has enough stock, and hasn't already declined or failed this order. Tune the weights in
`.env` (e.g. raise `ROUTING_WEIGHT_SPEED` if you sell on fast delivery). Every decision is written to
the order's history with the reason.

Items no supplier can take (no SKU, nobody stocks it, nobody ships there) mark the order
**needs attention** and email you. From the order page you can route it again or assign it to any
supplier by hand.

## Order and purchase-order states

| Order | Meaning |
| --- | --- |
| received | stored; waiting for payment (or about to be processed) |
| awaiting quotes | suppliers were asked; not everyone has answered yet |
| choose supplier | prices are in; waiting for you |
| processing | every item is with a supplier |
| partially fulfilled | some packages shipped |
| fulfilled | everything shipped and tracking sent to Shopify |
| needs attention | nobody can supply at least one item; see the order history |
| cancelled | cancelled in Shopify |

Purchase orders: `pending` (not delivered yet, being retried) → `sent` → `accepted` → `shipped`;
or `rejected` / `failed` / `expired` / `rerouted` (taken back by you) / `cancelled`.

## Supplier API

For suppliers with their own system. Auth header: `Authorization: Bearer <supplier API key>` (shown on
the supplier's dashboard page, together with the full addresses).

| Method | Path | Body |
| --- | --- | --- |
| GET | `/store/{store}/api/supplier/quotes` | — price requests you can still answer |
| GET | `/store/{store}/api/supplier/quotes/{id}` | — |
| POST | `/store/{store}/api/supplier/quotes/{id}` | `{"items": [{"sku": "...", "unit_price": 3.6}], "shipping_cost": 3.5, "delivery_days": 6, "note": "..."}` or `{"declined": true, "reason": "..."}` (leave out items you can't supply; `sku` may be your SKU or theirs) |
| GET | `/store/{store}/api/supplier/orders` | — open purchase orders (`?status=all` for history) |
| GET | `/store/{store}/api/supplier/orders/{id}` | — |
| POST | `/store/{store}/api/supplier/orders/{id}/status` | `{"status": "accepted" \| "rejected" \| "shipped", "tracking_number", "tracking_company", "tracking_url", "reason"}` |
| PUT | `/store/{store}/api/supplier/inventory` | `{"items": [{"sku": "...", "stock": 12, "cost": 4.5, "shipping_cost": 2, "shipping_days": 6, "active": true}]}` (fields you omit stay unchanged; `sku` may be your SKU or theirs) |

Webhook suppliers receive `POST` requests at a public `https://` address, with header `X-Event: quote_request.created`,
`purchase_order.created` or `purchase_order.cancelled`, and `X-Signature-SHA256`, the hex HMAC-SHA256 of the raw body keyed with
their API key. Body: `{"event": "...", "data": {...}}`. A price request has `items` (with their own SKU
and quantity), `deliver_to`, `currency`, `reply_by` and `quote_api_url`; a purchase order has `ship_to`,
`items`, agreed costs and `status_api_url`.

## Operations

- `GET /health` for uptime checks.
- A background job runs every minute: it picks up orders whose webhook processing was interrupted,
  retries messages that could not be delivered, closes price requests past their deadline, retries
  Shopify fulfillments, expires unanswered purchase orders, and syncs stock.
- Duplicate webhook deliveries from Shopify and WhatsApp are ignored; both are verified by HMAC signature.
- Logins last 30 days. Passwords are stored as scrypt hashes, and too many wrong ones lock the address for a while.
- `accounts.db` holds the accounts and connections; `stores/<key>.db` holds one store each.
- Shopify's privacy requests (customer data, customer deletion, store deletion) are answered automatically.
- `src/web/pages/privacy.js` describes what the software does with data. Have it checked by someone who knows
  the law where you do business, and add terms of service.
- Run **one instance** of the server; the databases are local SQLite files.

## Development

```bash
npm test          # unit + end-to-end tests (in-memory database, fake Shopify, WhatsApp and suppliers)
npm run lint      # formatting check
npm run format
npm run dev       # restart on file changes
```

```
src/
  brand.js            the platform's name, in one place
  accounts.js         accounts, logins, Shopify connections (shared database)
  tenants.js          one store: its own database, settings and order service
  orders.js           order pipeline: ask for prices → choose → dispatch → accept/decline → ship → Shopify
  quotes.js           price requests, answers and the comparison
  routing.js          automatic supplier selection (SUPPLIER_SELECTION=auto)
  shopify/            connecting stores, Admin GraphQL client, webhook verification and parsing
  dispatch/           delivery of price requests and orders by each supplier's method
  whatsapp/           WhatsApp API client, message texts, delivery reports and replies, setup
  inventory.js        supplier stock → Shopify inventory
  jobs.js             background retries and timeouts, for every store
  web/                landing page, sign-up, dashboard, settings, supplier pages, supplier API
  repo.js, db.js      SQLite storage and migrations of one store
```
