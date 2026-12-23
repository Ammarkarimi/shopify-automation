import { missingWhatsAppSettings } from '../config.js';
import { LANGUAGE, templateDefinitions } from './templates.js';

const CALLBACK_FAILED = 2200; // Meta called our webhook address and did not get the expected answer.
const SCOPES = ['whatsapp_business_messaging', 'whatsapp_business_management'];

// What suppliers see. Meta may add fields of its own to what we submitted, so compare only this.
const wording = (components = []) => {
  const find = (type) => components.find((c) => c.type?.toUpperCase() === type);
  const button = find('BUTTONS')?.buttons?.[0];
  return JSON.stringify([find('BODY')?.text, button?.text, button?.url]);
};

/**
 * Connects the platform to WhatsApp: checks the settings, submits our messages for approval and
 * subscribes to delivery reports and replies. Safe to run again at any time; it only changes what differs.
 * @returns {Promise<boolean>} whether everything is ready to send
 */
export async function setUpWhatsApp({ client, config, print, pin }) {
  let ready = true;
  const ok = (text) => print(`  OK    ${text}`);
  const wait = (text) => {
    ready = false;
    print(`  WAIT  ${text}`);
  };
  const fix = (text) => {
    ready = false;
    print(`  FIX   ${text}`);
  };
  const step = async (fn) => {
    try {
      await fn();
    } catch (err) {
      fix(err.message);
    }
  };

  print('Settings');
  const missing = missingWhatsAppSettings(config);
  if (missing.length) {
    fix(`Not set in .env: ${missing.join(', ')}`);
    return false;
  }
  if (!config.publicUrl.startsWith('https://')) {
    fix(`PUBLIC_URL must be the public https:// address of this server (it is ${config.publicUrl}).`);
    return false;
  }
  await step(async () => {
    const token = await client.tokenInfo();
    if (!token.is_valid) return fix(`The access token is not valid: ${token.error?.message || 'create a new one'}`);
    const lacking = SCOPES.filter((scope) => !token.scopes?.includes(scope));
    if (lacking.length) return fix(`The access token lacks the permission ${lacking.join(' and ')}. Create a new one with it.`);
    const until = token.expires_at ? new Date(token.expires_at * 1000).toISOString().slice(0, 10) : null;
    ok(until ? `Access token works until ${until}. Replace it before then, or messages stop.` : 'Access token works and does not expire.');
  });

  print('WhatsApp number');
  await step(async () => {
    let number = await client.phoneNumber();
    if (number.status !== 'CONNECTED' && pin) {
      await client.registerPhoneNumber(pin);
      number = await client.phoneNumber();
    }
    const name = `${number.display_phone_number} (${number.verified_name})`;
    if (number.status === 'CONNECTED') ok(`Sending from ${name}.`);
    else {
      fix(`${name} is ${number.status || 'not connected'}. Register it by choosing a 6-digit PIN: npm run setup-whatsapp -- --pin=123456`);
    }
  });

  print('Messages approved by Meta');
  await step(async () => {
    const existing = (await client.listTemplates()).filter((t) => t.language === LANGUAGE);
    for (const definition of templateDefinitions(config.publicUrl)) {
      await step(async () => {
        const { name } = definition;
        let template = existing.find((t) => t.name === name);
        if (!template) {
          template = await client.createTemplate(definition);
        } else if (wording(template.components) !== wording(definition.components)) {
          if (template.status === 'PENDING') return wait(`${name}: an older version is still being reviewed. Run this again later.`);
          await client.editTemplate(template.id, definition.components);
          template = { ...template, status: 'PENDING' };
        }
        if (template.status === 'APPROVED') ok(name);
        else if (template.status === 'PENDING')
          wait(`${name}: Meta is reviewing it. This can take up to 24 hours; run this again to check.`);
        else
          fix(
            `${name} is ${template.status}${template.rejected_reason ? ` (${template.rejected_reason})` : ''}. See WhatsApp Manager > Message templates.`,
          );
        if (template.category && template.category !== 'UTILITY') {
          print(
            `        Meta files ${name} under ${template.category}, which costs more than UTILITY. You can ask for a review in WhatsApp Manager.`,
          );
        }
      });
    }
  });

  print('Delivery reports and replies');
  await step(async () => {
    const url = `${config.publicUrl}/webhooks/whatsapp`;
    try {
      await client.subscribeWebhook(url, config.whatsapp.verifyToken);
    } catch (err) {
      if (err.code !== CALLBACK_FAILED) throw err;
      throw new Error(`${err.message}\n        The server must be running and reachable at ${url} while you run this.`);
    }
    ok(`Meta reports to ${url}. If nothing arrives there, check that your Meta app is published.`);
  });

  print('');
  print(ready ? 'Ready. Suppliers set to "WhatsApp" now get their messages automatically.' : 'Not ready yet. See WAIT and FIX above.');
  return ready;
}
