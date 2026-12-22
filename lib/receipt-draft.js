const calculateTaxAmount = require('./calculate-tax-amount');

const MAX_ITEMS = 100;
const MAX_CENTS = 100000000;
const ITEM_TAX_TOLERANCE_CENTS = 500;
const GENDERS = ['women', 'men'];
const LOCATIONS = ['usa', 'ukraine', 'alla', 'traveling', 'box'];

const field = (accepts, description, allowNull = false) => ({ accepts, description, allowNull });
const text = (limit) => (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= limit &&
  value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const lineId = (value) => typeof value === 'string' && /^L[1-9][0-9]{0,2}$/.test(value);
const integer = (min, max) => (value) => Number.isInteger(value) && value >= min && value <= max;
const oneOf = (...values) => field((value) => values.includes(value), values.join(' or '));
const money = field(integer(0, MAX_CENTS), 'a nonnegative integer amount in cents');
const known = (value) => value !== null && value !== undefined;

function isPurchaseDate(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const receiptFields = {
  store: field(text(200), 'store name'),
  purchaseDate: field(isPurchaseDate, 'purchase date in YYYY-MM-DD format'),
  transactionNumber: field(text(100), 'transaction number as text', true),
  currency: oneOf('USD'),
  subtotalCents: money,
  taxCents: money,
  totalCents: money,
  taxRateBps: field(integer(0, 10000), 'a tax rate in basis points (800 means 8%)'),
  taxTreatment: oneOf('single-rate', 'mixed'),
};
const lineFields = {
  id: field(lineId, 'line ID such as L1'),
  sku: field(text(100), 'SKU as text', true),
  quantity: field(integer(1, MAX_ITEMS), 'item quantity from 1 to 100'),
  netCents: money,
};
const itemFields = {
  receiptLineId: field(lineId, 'receipt line ID such as L1'),
  tagNumber: field(text(100), 'inventory tag number as text'),
  brand: field(text(120), 'brand'),
  type: field(text(120), 'item type'),
  size: field(text(120), 'size'),
  colors: field(text(120), 'colors'),
  gender: oneOf(...GENDERS),
  location: oneOf(...LOCATIONS),
  purchasePriceCents: money,
  photoFilename: field(
    (value) => text(255)(value) && !/[/\\:]/.test(value) && /\.(jpe?g|png)$/i.test(value),
    'JPEG or PNG filename without a directory',
    true
  ),
};

// A draft may contain nulls for unreadable data. Report them for review, but never coerce invalid data or infer values here.
function reviewReceiptDraft(draft, { photoFilenames = [] } = {}) {
  const issues = [];
  const add = (path, message, kind = 'review') => issues.push({ path, kind, message });
  const invalid = (path, message) => add(path, message, 'invalid');
  const fieldPath = (base, key) => base ? `${base}.${key}` : key;

  function readRecord(value, path, fields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      invalid(path || '$', 'Expected an object.');
      return {};
    }
    for (const key of Object.keys(value)) {
      if (!Object.prototype.hasOwnProperty.call(fields, key)) invalid(fieldPath(path, key), 'Unexpected field.');
    }
    const result = {};
    for (const [key, rule] of Object.entries(fields)) {
      const fieldValue = Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
      const at = fieldPath(path, key);
      if (!rule) {
        result[key] = fieldValue;
      } else if (fieldValue === null) {
        if (!rule.allowNull) add(at, `Confirm ${rule.description}.`);
      } else if (!rule.accepts(fieldValue)) {
        invalid(at, `Expected ${rule.description}${rule.allowNull ? ' or null' : ''}.`);
      } else {
        result[key] = fieldValue;
      }
    }
    return result;
  }

  function readList(value, path, min) {
    if (!Array.isArray(value) || value.length < min || value.length > MAX_ITEMS) {
      invalid(path, `Expected a list of ${min} to ${MAX_ITEMS} entries.`);
      return null;
    }
    return value;
  }

  const source = readRecord(draft, '', { version: null, receipt: null, lines: null, items: null, reviewNotes: null });
  if (source.version !== 1) invalid('version', 'Expected draft version 1.');
  const receipt = readRecord(source.receipt, 'receipt', receiptFields);
  const lines = readList(source.lines, 'lines', 1);
  const items = readList(source.items, 'items', 1);
  const notes = readList(source.reviewNotes, 'reviewNotes', 0);
  if (notes) notes.forEach((note, index) => {
    const path = `reviewNotes[${index}]`;
    if (text(500)(note)) add(path, note, 'note');
    else invalid(path, 'Expected a note of up to 500 characters.');
  });

  const linesById = new Map();
  let lineAmountsComplete = Boolean(lines);
  let linesTotalCents = 0;
  if (lines) lines.forEach((line, index) => {
    const path = `lines[${index}]`;
    const value = readRecord(line, path, lineFields);
    if (!known(value.netCents)) lineAmountsComplete = false;
    else linesTotalCents += value.netCents;
    if (!value.id) return;
    if (linesById.has(value.id)) invalid(`${path}.id`, 'Receipt-line IDs must be unique.');
    else linesById.set(value.id, { ...value, path, count: 0, pricedCount: 0, sum: 0 });
  });

  const photoCounts = new Map();
  for (const filename of photoFilenames) photoCounts.set(filename, (photoCounts.get(filename) || 0) + 1);
  let allItemsMatched = Boolean(items);
  let allItemsPriced = Boolean(items);
  let computedTaxCents = 0;
  if (items) items.forEach((item, index) => {
    const path = `items[${index}]`;
    const value = readRecord(item, path, itemFields);
    const line = linesById.get(value.receiptLineId);
    const hasPrice = known(value.purchasePriceCents);
    if (!hasPrice) allItemsPriced = false;
    else if (known(receipt.taxRateBps)) {
      const tax = calculateTaxAmount({ purchase_price: value.purchasePriceCents / 100, tax: receipt.taxRateBps / 100 });
      computedTaxCents += Math.round(tax * 100);
    }
    if (line) {
      line.count += 1;
      if (hasPrice) {
        line.pricedCount += 1;
        line.sum += value.purchasePriceCents;
      }
    } else {
      allItemsMatched = false;
      if (value.receiptLineId && lines) add(`${path}.receiptLineId`, 'No receipt line has this ID.');
    }
    if (value.photoFilename) {
      const count = photoCounts.get(value.photoFilename) || 0;
      if (count !== 1) add(`${path}.photoFilename`, count ? 'More than one uploaded photo has this name.' : 'The selected photo is not in the files you chose.');
    }
  });

  if (allItemsMatched) {
    for (const line of linesById.values()) {
      if (known(line.quantity) && line.count !== line.quantity) {
        add(`${line.path}.quantity`, `Receipt shows ${line.quantity}; ${line.count} item(s) are assigned.`);
      }
      if (line.pricedCount === line.count && known(line.netCents) && line.sum !== line.netCents) {
        add(`${line.path}.netCents`, `Assigned item prices sum to ${line.sum}¢; the line shows ${line.netCents}¢.`);
      }
    }
  }
  if (lineAmountsComplete && known(receipt.subtotalCents) && linesTotalCents !== receipt.subtotalCents) {
    add('receipt.subtotalCents', `Receipt lines sum to ${linesTotalCents}¢; the subtotal shows ${receipt.subtotalCents}¢.`);
  }
  if ([receipt.subtotalCents, receipt.taxCents, receipt.totalCents].every(known) &&
      receipt.subtotalCents + receipt.taxCents !== receipt.totalCents) {
    add('receipt.totalCents', 'The subtotal plus tax does not equal the receipt total.');
  }
  if (receipt.taxTreatment === 'mixed') {
    add('receipt.taxTreatment', 'Brando cannot save a receipt with mixed tax rates or treatment.');
  } else if (receipt.taxTreatment === 'single-rate' && allItemsMatched && allItemsPriced &&
      known(receipt.taxRateBps) && known(receipt.taxCents) &&
      Math.abs(receipt.taxCents - computedTaxCents) > ITEM_TAX_TOLERANCE_CENTS) {
    add('receipt.taxCents', `Brando would calculate ${computedTaxCents}¢ in item tax; the receipt shows ${receipt.taxCents}¢.`);
  }
  return { ready: issues.every(({ kind }) => kind === 'note'), issues };
}

module.exports = { reviewReceiptDraft };
