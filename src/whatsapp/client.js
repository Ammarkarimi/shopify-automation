import { createHmac, timingSafeEqual } from 'node:crypto';
import { LANGUAGE } from './templates.js';

export class WhatsAppError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// What to do about the errors that are likely to happen. Everything else shows Meta's own text.
const RUN_SETUP = 'Run "npm run setup-whatsapp" to see what is wrong.';
const TOKEN = 'The WhatsApp access token no longer works. Create a new one and put it in WHATSAPP_ACCESS_TOKEN.';
const ADVICE = {
  0: TOKEN,
  190: TOKEN,
  368: 'Meta has restricted this WhatsApp account. Check WhatsApp Manager.',
  131026: 'This number cannot receive the message. Check that it is right and has WhatsApp.',
  131030: "This is WhatsApp's test number, which only reaches numbers you added on Meta's API Setup page.",
  131031: 'Meta has restricted this WhatsApp account. Check WhatsApp Manager.',
  131042: 'WhatsApp could not charge you. Check the payment method in WhatsApp Manager.',
  132001: `The message is not approved by Meta yet. ${RUN_SETUP}`,
  132015: `Meta has paused this message. ${RUN_SETUP}`,
  132016: `Meta has disabled this message. ${RUN_SETUP}`,
  133010: `Your WhatsApp number is not registered yet. ${RUN_SETUP}`,
};

// Meta describes errors the same way in API answers and in delivery reports.
export function describeError({ code, message, title, error_data: data } = {}) {
  const detail = [data?.details || message || title || 'unknown error', code !== undefined && `code ${code}`].filter(Boolean).join(', ');
  return ADVICE[code] ? `${ADVICE[code]} (${detail})` : `WhatsApp error: ${detail}`;
}

// Only the supplier's number is up to the store owner. Everything else is between the platform and Meta,
// so the store owner is told that much and the details go to the server log.
const THEIR_NUMBER = 131026;
export const OUR_PROBLEM = 'WhatsApp is not working on our side at the moment. This is not something you can fix.';
export const publicText = (code, text) => (code !== THEIR_NUMBER && ADVICE[code] ? OUR_PROBLEM : text);

export function verifyWhatsAppSignature(rawBody, header, appSecret) {
  if (!appSecret || !header || !Buffer.isBuffer(rawBody)) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`);
  const received = Buffer.from(String(header));
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Meta's WhatsApp Cloud API. `config` is config.whatsapp. */
export function createWhatsAppClient(config, { fetchImpl = globalThis.fetch } = {}) {
  const { accessToken, phoneNumberId, businessAccountId, appId, appSecret, apiVersion } = config;
  const appToken = `${appId}|${appSecret}`;

  async function call(method, path, { body, token = accessToken } = {}) {
    let res;
    try {
      res = await fetchImpl(`https://graph.facebook.com/${apiVersion}/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new WhatsAppError(`Could not reach WhatsApp: ${err.message}`);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.error) {
      const error = data?.error || { message: `HTTP ${res.status}` };
      // Error 190 means "bad token", but the app's own token is just its id and secret.
      const badApp = token === appToken && ADVICE[error.code] === TOKEN;
      throw new WhatsAppError(
        badApp ? `Meta does not accept WHATSAPP_APP_ID with WHATSAPP_APP_SECRET. (${error.message})` : describeError(error),
        error.code,
      );
    }
    return data;
  }

  return {
    configured: Boolean(accessToken && phoneNumberId),

    /**
     * Send an approved message. An answer only means WhatsApp accepted it; whether it arrives is
     * reported later through the webhook, which carries `reference` back to us.
     */
    async sendTemplate({ to, template, values, code, reference }) {
      const data = await call('POST', `${phoneNumberId}/messages`, {
        body: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'template',
          biz_opaque_callback_data: reference,
          template: {
            name: template,
            language: { code: LANGUAGE },
            components: [
              { type: 'body', parameters: values.map((text) => ({ type: 'text', text })) },
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
            ],
          },
        },
      });
      const id = data?.messages?.[0]?.id;
      if (!id) throw new WhatsAppError('WhatsApp did not confirm the message.');
      return { id, waId: data.contacts?.[0]?.wa_id || null, userId: data.contacts?.[0]?.user_id || null };
    },

    // Free text is only allowed within 24 hours after the person wrote to us.
    sendText: ({ to, text }) =>
      call('POST', `${phoneNumberId}/messages`, { body: { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } } }),

    // ---- one-time setup (see setup.js) ----------------------------------------

    async tokenInfo() {
      const { data } = await call('GET', `debug_token?input_token=${encodeURIComponent(accessToken)}`, { token: appToken });
      return data;
    },
    phoneNumber: () => call('GET', `${phoneNumberId}?fields=display_phone_number,verified_name,status`),
    registerPhoneNumber: (pin) => call('POST', `${phoneNumberId}/register`, { body: { messaging_product: 'whatsapp', pin } }),
    async listTemplates() {
      const { data } = await call(
        'GET',
        `${businessAccountId}/message_templates?fields=id,name,language,status,category,components,rejected_reason&limit=250`,
      );
      return data;
    },
    createTemplate: (definition) => call('POST', `${businessAccountId}/message_templates`, { body: definition }),
    editTemplate: (id, components) => call('POST', id, { body: { components } }),
    async subscribeWebhook(callbackUrl, verifyToken) {
      await call('POST', `${appId}/subscriptions`, {
        token: appToken,
        body: { object: 'whatsapp_business_account', callback_url: callbackUrl, verify_token: verifyToken, fields: 'messages' },
      });
      await call('POST', `${businessAccountId}/subscribed_apps`);
    },
  };
}
