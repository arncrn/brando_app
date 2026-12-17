const { reviewReceiptDraft } = require('../lib/receipt-draft');
const example = require('./fixtures/receipt-draft.example.json');

const fixture = () => JSON.parse(JSON.stringify(example));
const review = (draft, photoFilenames = ['sweater-m.jpg']) =>
  reviewReceiptDraft(draft, { photoFilenames });

const issuePaths = (result) => result.issues.map(({ path }) => path);

test('reconciles a discount split across two units with the same SKU without changing the draft', () => {
  const draft = fixture();
  expect(review(draft)).toEqual({ ready: true, issues: [] });
  expect(draft).toEqual(example);
  expect(draft.receipt.transactionNumber).toBe('000187');
  expect(draft.items.map(({ tagNumber }) => tagNumber)).toEqual(['004812', '004812']);
});

test('keeps unknown fields reviewable and blocks saving them without guessing', () => {
  const draft = fixture();
  draft.items[0].size = null;
  draft.items[0].receiptLineId = null;
  draft.reviewNotes.push('The label on the first sweater is unreadable.');
  const result = review(draft);
  expect(result.ready).toBe(false);
  expect(result.issues).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: 'items[0].size', kind: 'review' }),
    expect.objectContaining({ path: 'items[0].receiptLineId', kind: 'review' }),
    { path: 'reviewNotes[0]', kind: 'note', message: draft.reviewNotes[0] },
  ]));
});

test('checks receipt-line quantities and net amounts independently of receipt totals', () => {
  const draft = fixture();
  draft.lines[0].quantity = 3;
  draft.items[1].purchasePriceCents = 2498;
  const result = review(draft);
  expect(result.ready).toBe(false);
  expect(issuePaths(result)).toEqual(expect.arrayContaining(['lines[0].quantity', 'lines[0].netCents']));
});

test('rejects a receipt subtotal and total that do not reconcile', () => {
  const draft = fixture();
  draft.receipt.subtotalCents = 4900;
  const result = review(draft);
  expect(result.ready).toBe(false);
  expect(issuePaths(result)).toEqual(expect.arrayContaining(['receipt.subtotalCents', 'receipt.totalCents']));
});

test('blocks tax that Brando cannot represent without changing item costs', () => {
  const draft = fixture();
  draft.receipt.taxCents = 399;
  draft.receipt.totalCents = 5398;
  expect(issuePaths(review(draft))).toContain('receipt.taxCents');
  draft.receipt.taxTreatment = 'mixed';
  expect(issuePaths(review(draft))).toContain('receipt.taxTreatment');
});

test('keeps zero tax and optional missing identifiers or photos', () => {
  const draft = fixture();
  draft.receipt.taxRateBps = 0;
  draft.receipt.taxCents = 0;
  draft.receipt.totalCents = draft.receipt.subtotalCents;
  draft.receipt.transactionNumber = null;
  draft.lines[0].sku = null;
  draft.items[0].photoFilename = null;
  draft.reviewNotes.push('The receipt did not print a transaction number.');
  expect(review(draft, [])).toEqual({
    ready: true,
    issues: [{ path: 'reviewNotes[0]', kind: 'note', message: draft.reviewNotes[0] }],
  });
});

test('rejects duplicate line IDs and item references to nonexistent lines', () => {
  const draft = fixture();
  draft.lines.push({ ...draft.lines[0] });
  draft.items[1].receiptLineId = 'L9';
  const result = review(draft);
  expect(result.ready).toBe(false);
  expect(issuePaths(result)).toEqual(expect.arrayContaining(['lines[1].id', 'items[1].receiptLineId']));
});

test('requires selected photo basenames to exist and be unambiguous', () => {
  const draft = fixture();
  expect(issuePaths(review(draft, []))).toContain('items[0].photoFilename');
  expect(issuePaths(review(draft, ['sweater-m.jpg', 'sweater-m.jpg']))).toContain('items[0].photoFilename');
  draft.items[1].photoFilename = '../outside.jpg';
  expect(issuePaths(review(draft))).toContain('items[1].photoFilename');
});

test('rejects incompatible or incomplete data instead of coercing it', () => {
  const draft = fixture();
  draft.version = 2;
  draft.receipt.currency = 'EUR';
  draft.receipt.purchaseDate = '2026-02-30';
  draft.items[0].purchasePriceCents = '2499';
  delete draft.items[0].size;
  const result = review(draft);
  expect(result.ready).toBe(false);
  expect(issuePaths(result)).toEqual(expect.arrayContaining([
    'version', 'receipt.currency', 'receipt.purchaseDate', 'items[0].purchasePriceCents', 'items[0].size',
  ]));
});

test('rejects unexpected fields and bounds the batch size', () => {
  const draft = fixture();
  draft.receipt.paymentDetails = 'not part of a draft';
  draft.items = Array(101).fill(draft.items[0]);
  expect(issuePaths(review(draft))).toEqual(expect.arrayContaining(['receipt.paymentDetails', 'items']));
});
