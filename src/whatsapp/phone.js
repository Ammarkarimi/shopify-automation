/**
 * "+92 (0)300 123-4567" -> "+923001234567".
 * Numbers without a country code are refused: guessing one would message a stranger.
 */
export function normalizePhone(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const compact = raw
    .replace(/\(0\)/g, '')
    .replace(/[\s().\-/\u200e\u202a\u202c]/g, '')
    .replace(/^00/, '+');
  if (!/^\+[1-9]\d{7,14}$/.test(compact)) {
    throw new Error(`"${raw}" is not a full WhatsApp number. Start with the country code, like +92 300 1234567.`);
  }
  return compact;
}

// Opens a chat with this number in your own WhatsApp, with the message already typed.
export const chatLink = (phone, text) => `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
