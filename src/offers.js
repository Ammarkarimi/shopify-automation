// Parsing and validation of supplier price-list rows (from the dashboard form or CSV).

export const OFFER_COLUMNS = ['sku', 'supplier_sku', 'cost', 'shipping_cost', 'shipping_days', 'stock', 'ships_to'];

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

// Returns a clean offer or throws with a message fit for the dashboard.
export function validateOffer(input) {
  const text = (value) => (value === undefined || value === null ? '' : String(value).trim());
  const sku = text(input.sku);
  if (!sku) throw new Error('SKU is required.');
  const number = (key, { required = false, integer = false, fallback = null } = {}) => {
    const raw = text(input[key]);
    if (raw === '') {
      if (required) throw new Error(`${key} is required for SKU ${sku}.`);
      return fallback;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a non-negative number for SKU ${sku}.`);
    return integer ? Math.floor(value) : value;
  };
  const shipsTo = text(input.ships_to).toUpperCase() || '*';
  if (!/^(\*|[A-Z]{2}([\s,|]+[A-Z]{2})*)$/.test(shipsTo)) {
    throw new Error(`ships_to for SKU ${sku} must be * or two-letter country codes like "US CA GB".`);
  }
  return {
    sku,
    supplier_sku: text(input.supplier_sku) || null,
    cost: number('cost', { required: true }),
    shipping_cost: number('shipping_cost', { fallback: 0 }),
    shipping_days: number('shipping_days', { integer: true, fallback: 7 }),
    stock: number('stock', { integer: true, fallback: null }),
    ships_to: shipsTo.split(/[\s,|]+/).join(' '),
  };
}

// CSV with columns in OFFER_COLUMNS order; a header row is optional and may reorder them.
export function parseOfferCsv(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  let columns = OFFER_COLUMNS;
  if (rows[0][0]?.trim().toLowerCase() === 'sku' || rows[0].some((cell) => cell.trim().toLowerCase() === 'cost')) {
    columns = rows.shift().map((cell) => cell.trim().toLowerCase());
  }
  return rows.map((row, index) => {
    const record = Object.fromEntries(columns.map((column, i) => [column, row[i]]));
    try {
      return validateOffer(record);
    } catch (err) {
      throw new Error(`Row ${index + 1}: ${err.message}`);
    }
  });
}
