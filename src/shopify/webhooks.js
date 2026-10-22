import { createHmac, timingSafeEqual } from 'node:crypto';

// Shopify signs the raw request body with the app's client secret (HMAC-SHA256, base64).
export function verifyShopifyWebhook(rawBody, hmacHeader, secret) {
  if (!secret || !hmacHeader || !rawBody) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const received = Buffer.from(String(hmacHeader), 'base64');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function signShopifyWebhook(rawBody, secret) {
  return createHmac('sha256', secret).update(rawBody).digest('base64');
}

// Convert a Shopify order webhook payload into our order + line item records.
export function parseShopifyOrder(payload) {
  const address = payload.shipping_address || null;
  const items = (payload.line_items || [])
    .filter((line) => line.requires_shipping !== false)
    .map((line) => ({
      shopify_line_item_id: String(line.id),
      sku: line.sku ? String(line.sku).trim() : null,
      title: line.title || line.name || '',
      variant_title: line.variant_title || null,
      quantity: Number(line.fulfillable_quantity ?? line.quantity) || 0,
      price: Number(line.price) || 0,
    }))
    .filter((line) => line.quantity > 0);
  return {
    order: {
      shopify_order_id: String(payload.id),
      name: payload.name || `#${payload.order_number ?? payload.id}`,
      email: payload.email || payload.contact_email || null,
      currency: payload.currency || null,
      total_price: Number(payload.total_price) || 0,
      financial_status: payload.financial_status || null,
      country_code: address?.country_code || null,
      shipping_address: address ? JSON.stringify(address) : null,
      note: payload.note || null,
    },
    items,
  };
}
