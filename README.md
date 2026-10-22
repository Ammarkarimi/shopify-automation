# Shopify Order Router

Run a Shopify store **without holding inventory**. You list products in Shopify; several suppliers
(3–4 or more) can supply each one. When a customer pays, this platform automatically picks the
best supplier for that order, sends them a purchase order, and pushes their tracking number back
to Shopify, which emails the customer.

```
 Customer pays in Shopify
          │  (webhook: orders/paid)
          ▼
 ┌──────────────────────┐   picks the best supplier by landed cost, delivery time,
 │   Order Router       │   reliability, stock and destination country
 └─────────┬────────────┘
           │  purchase order (email / API / manual)
           ▼
   Supplier A  B  C  D ── accepts ── ships ── tracking number
           │                                       │
           │ declines or doesn't answer            ▼
           └──► next best supplier       Shopify fulfillment + customer email
```

## What it does

- **Routes every paid order automatically.** For each order it compares every supplier that can
  ship it, using *delivered* cost (product + shipping), delivery days, and reliability. It keeps an
  order in one package unless splitting across suppliers really pays off, and it skips suppliers
  that are out of stock, don't ship to the customer's country, or are paused.
- **Sends the purchase order to the supplier** in whatever way suits them:
  - **Email**: a formatted order with a private link where the supplier clicks *Accept* and types the
    tracking number. Suppliers need no account or software.
  - **Webhook / API**: a signed JSON POST to the supplier's system; they report back via a REST API.
  - **Manual**: for suppliers like AliExpress/Alibaba where you place the order yourself. The
    dashboard shows exactly what to order and you paste the tracking number.
- **Falls back automatically.** If a supplier declines, can't be reached after a few tries, or
  doesn't accept within 48 hours (configurable), the order goes to the next best supplier and the
  first is told to cancel.
- **Closes the loop with Shopify.** When the supplier ships, the platform creates the Shopify
  fulfillment with the tracking number, and Shopify emails your customer. Split orders get one
  fulfillment per package. If Shopify is down, it retries.
- **Keeps Shopify stock honest.** Shopify inventory is set to the total stock across your suppliers
  every 30 minutes, so you stop selling when all of them run out.
- **Handles cancellations.** Cancel in Shopify and open supplier orders are cancelled too.
- **Learns who is reliable.** Each supplier's score starts from your 1–5 rating and shifts with real
  results: shipped vs. declined, failed or ignored.
- **Dashboard** for orders, profit per order, problems needing attention, suppliers and their price
  lists (bulk CSV import), and a per-product supplier comparison.

## Quick start (local demo, 2 minutes)

Requires Node.js 22.9 or newer.

```bash
npm install
cp .env.example .env
# In .env set: APP_SECRET=<any 32 random chars>, ADMIN_PASSWORD=<choose one>,
#              SHOPIFY_WEBHOOK_SECRET=local-test, PUBLIC_URL=http://localhost:3000
npm run seed            # 3 demo suppliers with overlapping products
npm start               # http://localhost:3000/admin  (user: admin)
npm run simulate-order -- MUG-BLK:2 CAP-RED --country=US    # in another terminal
npm run simulate-order -- MUG-BLK --country=DE
```

Open the dashboard to see which supplier each order went to and why. Then try the supplier link on
an order, or mark a supplier as declined to watch the order reroute.

## Going live with your store

### 1. Deploy the server

It needs a public HTTPS address and a persistent disk for its database (a single SQLite file).
Any small VPS or a host like Railway, Render or Fly.io works:

```bash
docker build -t order-router .
docker run -d -p 3000:3000 -v order-data:/data --env-file .env order-router
```

Back up the `/data` volume, since it holds your suppliers, orders and history.

### 2. Create a Shopify app for your store

Since January 2026, new store apps are created in the **Shopify Dev Dashboard** (reachable from
Shopify admin → *Settings → Apps → Develop apps*), signed in as the store owner's organization:

1. Create an app and give it these **Admin API scopes**:
   `read_orders`, `read_merchant_managed_fulfillment_orders`,
   `write_merchant_managed_fulfillment_orders`, `read_products`, `read_inventory`, `write_inventory`.
2. Under *Protected customer data*, request access to **name, email, address and phone**. Without it,
   order webhooks arrive without the shipping address the suppliers need.
3. Release the version and **install the app on your store**.
4. Copy the **Client ID** and **Client secret** into `.env` as `SHOPIFY_CLIENT_ID` /
   `SHOPIFY_CLIENT_SECRET`, and set `SHOPIFY_SHOP=your-store.myshopify.com`. The platform exchanges
   them for a short-lived access token and refreshes it automatically.

   *Older store with a legacy custom app?* Put its `shpat_…` token in `SHOPIFY_ADMIN_TOKEN` instead.

5. Set `PUBLIC_URL` to your server's https address, restart, then subscribe to order webhooks:

   ```bash
   npm run register-webhooks     # subscribes ORDERS_PAID and ORDERS_CANCELLED
   ```

6. For stock sync, set `SHOPIFY_LOCATION_ID`: the number at the end of the URL when you open your
   location in *Settings → Locations*.

### 3. Set up products in Shopify

- Give **every variant a SKU**, the key that links a Shopify product to supplier price lists.
- Turn on *Track quantity* so the stock sync can mark products sold out when no supplier has stock.
- Keep shipping rates and processing times in Shopify realistic for your slowest likely supplier.

### 4. Add your suppliers

In the dashboard → *Suppliers*: add each supplier, choose how they receive orders, then add their
price list. Use one row per SKU (cost, shipping per package, delivery days, stock, countries they
ship to), either through the form or by pasting CSV:

```csv
sku,supplier_sku,cost,shipping_cost,shipping_days,stock,ships_to
MUG-BLK,A-1001,4.20,3.50,8,250,"US CA"
TEE-WHT-M,T-778,6.10,3.00,12,,*
```

`stock` empty = unknown/unlimited. `ships_to` = `*` (everywhere) or two-letter country codes.

### 5. Email (recommended)

Set `SMTP_URL` (any provider: Gmail/Google Workspace app password, Postmark, SendGrid, Mailgun,
Amazon SES…) and `EMAIL_FROM`. This lets email suppliers receive orders and sends you alerts at
`ADMIN_EMAIL` when an order needs a human.

## How the supplier is chosen

For each order the router builds candidate plans:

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
| received | stored; waiting for payment (or about to be routed) |
| processing | every item is with a supplier |
| partially fulfilled | some packages shipped |
| fulfilled | everything shipped and tracking sent to Shopify |
| needs attention | at least one item has no supplier; see the order history |
| cancelled | cancelled in Shopify |

Purchase orders: `pending` (not delivered yet, being retried) → `sent` → `accepted` → `shipped`;
or `rejected` / `failed` / `expired` / `rerouted` (moved to another supplier) / `cancelled`.

## Supplier API

For suppliers with their own system. Auth header: `Authorization: Bearer <supplier API key>` (shown on
the supplier's dashboard page).

| Method | Path | Body |
| --- | --- | --- |
| GET | `/api/supplier/orders` | — open purchase orders (`?status=all` for history) |
| GET | `/api/supplier/orders/{id}` | — |
| POST | `/api/supplier/orders/{id}/status` | `{"status": "accepted" \| "rejected" \| "shipped", "tracking_number", "tracking_company", "tracking_url", "reason"}` |
| PUT | `/api/supplier/inventory` | `{"items": [{"sku": "...", "stock": 12, "cost": 4.5, "shipping_cost": 2, "shipping_days": 6, "active": true}]}` (fields you omit stay unchanged; `sku` may be your SKU or theirs) |

Webhook suppliers receive `POST` requests with header `X-Event: purchase_order.created` or
`purchase_order.cancelled` and `X-Signature-SHA256`, the hex HMAC-SHA256 of the raw body keyed with
their API key. Body: `{"event": "...", "data": {purchase order}}`, including `ship_to`, `items`
(with their own SKU), agreed costs and `status_api_url`.

## Operations

- `GET /health` for uptime checks.
- A background job runs every minute: it routes orders whose webhook processing was interrupted,
  retries failed supplier deliveries, retries Shopify fulfillments, expires unanswered purchase orders,
  and syncs stock.
- Duplicate Shopify webhook deliveries are ignored; webhooks are verified by HMAC signature.
- The dashboard uses HTTP basic auth (`ADMIN_USER` / `ADMIN_PASSWORD`). Always serve it over HTTPS.
- Run **one instance** of the server; the database is a local SQLite file.

## Development

```bash
npm test          # unit + end-to-end tests (in-memory database, fake Shopify and suppliers)
npm run lint      # formatting check
npm run format
npm run dev       # restart on file changes
```

```
src/
  routing.js          supplier selection (pure function)
  orders.js           order pipeline: route → dispatch → accept/decline → ship → Shopify
  shopify/            Admin GraphQL client, webhook verification and parsing
  dispatch/           email / webhook / manual purchase-order delivery
  inventory.js        supplier stock → Shopify inventory
  jobs.js             background retries and timeouts
  web/                admin dashboard, supplier portal, supplier API
  repo.js, db.js      SQLite storage and migrations
```
