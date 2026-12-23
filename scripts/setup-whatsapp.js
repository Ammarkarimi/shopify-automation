// Connects your WhatsApp number: npm run setup-whatsapp [-- --pin=123456]
import { loadConfig } from '../src/config.js';
import { createWhatsAppClient } from '../src/whatsapp/client.js';
import { setUpWhatsApp } from '../src/whatsapp/setup.js';

const pin = process.argv.find((arg) => arg.startsWith('--pin='))?.slice('--pin='.length);
if (pin !== undefined && !/^\d{6}$/.test(pin)) {
  console.error('The PIN must be 6 digits. Keep it: Meta asks for it if you ever move this number.');
  process.exit(1);
}
const config = loadConfig();
const ready = await setUpWhatsApp({ client: createWhatsAppClient(config.whatsapp), config, print: console.log, pin });
process.exitCode = ready ? 0 : 1;
