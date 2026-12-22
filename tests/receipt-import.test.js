const fs = require('fs');
const path = require('path');
const express = require('express');
const exphbs = require('express-handlebars');
const { JSDOM } = require('jsdom');
const { Pool } = require('pg');
const supertest = require('supertest');
const { receiptImportRouter } = require('../controllers/receipt-import');
const { receiptImports } = require('../models/receipt-imports');
const example = require('./fixtures/receipt-draft.example.json');

const fixture = () => JSON.parse(JSON.stringify(example));
const batchId = (number) => `12345678-1234-4123-8123-${String(number).padStart(12, '0')}`;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=', 'base64');
const photos = { isProcessed: jest.fn(), upload: jest.fn() };

function authenticate(req, res, next) {
  const userID = Number(req.get('X-Test-User'));
  if (!userID) return res.sendStatus(401);
  req.user = { userID };
  next();
}

function mount(imports) {
  const app = express();
  app.engine('handlebars', exphbs({ defaultLayout: false }));
  app.set('view engine', 'handlebars');
  app.use('/receipts/import', receiptImportRouter({ imports, photos, authenticate }));
  return supertest(app);
}

const apiPost = (api, route, user = 1) => api.post(`/receipts/import${route}`)
  .set('X-Test-User', String(user)).set('X-Brando-Import', '1');
const payload = (draft = fixture(), id = batchId(1)) => ({ batchId: id, draft, photoFilenames: ['sweater-m.jpg'] });

test('preview requires authorization and the import request header and never calls persistence', async () => {
  const save = jest.fn();
  const api = mount({ save });
  await api.post('/receipts/import/preview').send(payload()).expect(401);
  await api.post('/receipts/import/preview').set('X-Test-User', '1').send(payload()).expect(403);
  const draft = fixture();
  draft.items[1].size = null;
  const preview = await apiPost(api, '/preview').send(payload(draft)).expect(200);
  expect(preview.body).toMatchObject({ ready: false, issues: [{ path: 'items[1].size' }] });
  await apiPost(api, '').send(payload(draft)).expect(422);
  expect(save).not.toHaveBeenCalled();
});

test('previews and accepts the save when rounded item tax is four cents above the printed tax', async () => {
  const save = jest.fn().mockResolvedValue({ receiptId: 42 });
  const api = mount({ save });
  const draft = fixture();
  const prices = [3150, 4724, 4724, 6216, 8137, 20896, 6563, 4988, 4987, 10395, 9240, 11256];
  Object.assign(draft.receipt, { subtotalCents: 95276, taxCents: 7742, totalCents: 103018, taxRateBps: 813 });
  draft.lines = prices.map((netCents, index) => ({ id: `L${index + 1}`, sku: null, quantity: 1, netCents }));
  draft.items = draft.lines.map(({ id, netCents }) => ({
    ...draft.items[0], receiptLineId: id, purchasePriceCents: netCents,
  }));

  const preview = await apiPost(api, '/preview').send(payload(draft)).expect(200);
  expect(preview.body).toEqual({ ready: true, issues: [] });
  expect(save).not.toHaveBeenCalled();
  await apiPost(api, '').send(payload(draft)).expect(201);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ draft }));
});

const socket = process.env.BRANDO_IMPORT_TEST_SOCKET;
(socket ? describe : describe.skip)('import against a disposable PostgreSQL database', () => {
  let pool;
  let api;

  beforeAll(async () => {
    // Only the socket from run-receipt-import-tests.sh is accepted; never use production configuration.
    if (!/^\/tmp\/brando-import\.[a-zA-Z0-9]+$/.test(socket)) throw new Error('Use tests/run-receipt-import-tests.sh');
    pool = new Pool({ host: socket, port: 5432, database: 'postgres', user: require('os').userInfo().username });
    await pool.query(`CREATE TABLE receipts (
      id serial PRIMARY KEY, store text, purchase_date date, tax numeric(3,2));
      CREATE TABLE clothing (
      id serial PRIMARY KEY, receipt_id integer REFERENCES receipts(id), tag_number text,
      size text NOT NULL, brand text NOT NULL, type text NOT NULL, colors text NOT NULL,
      purchase_price numeric(5,2) NOT NULL, gender text, location text, picture text, in_stock boolean);`);
    await pool.query(fs.readFileSync(path.join(__dirname, '../migrations/001-receipt-import.sql'), 'utf8'));
    api = mount(receiptImports(pool));
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE receipt_import_photos, receipt_imports, clothing, receipts RESTART IDENTITY;
      INSERT INTO clothing (id, brand, type, size, colors, purchase_price)
      VALUES (-1, 'Example Outfitters', 'Sweater', 'M', 'Black, ivory', 15.00);`);
    photos.isProcessed.mockReset().mockResolvedValue(false);
    photos.upload.mockReset().mockResolvedValue();
  });

  afterAll(async () => { if (pool) await pool.end(); });

  test('shows the authenticated importer only the approved choices, regardless of existing inventory', async () => {
    await api.get('/receipts/import').expect(401);
    const page = await api.get('/receipts/import').set('X-Test-User', '1').expect(200);
    const dom = new JSDOM(page.text);
    try {
      const choices = dom.window.document.getElementById('import-item-choices');
      expect(choices.readOnly).toBe(true);
      expect(JSON.parse(choices.value)).toEqual({
        types: [
          'Backpack', 'Bag', 'Belt', 'Dress', 'Gloves', 'Hat', 'Jacket', 'Jewelry', 'Pajamas',
          'Panties', 'Pants', 'Shoes', 'Shorts', 'Skirt', 'Sunglasses', 'Swimsuit', 'Top', 'Umbrella',
        ],
        colors: [
          'Black', 'Blue', 'Brown', 'Gold', 'Gray', 'Green', 'Navy', 'Orange',
          'Peach', 'Pink', 'Purple', 'Red', 'Silver', 'Tan', 'White', 'Yellow',
        ],
      });
    } finally { dom.window.close(); }
  });

  test('rejects unapproved historical labels and accepts approved labels not in inventory', async () => {
    const draft = fixture();
    draft.items[0].type = 'Sweater';
    draft.items[0].colors = 'Black, ivory';
    const preview = await apiPost(api, '/preview').send(payload(draft)).expect(200);
    expect(preview.body).toMatchObject({ ready: false, issues: [{ path: 'items[0].type' }, { path: 'items[0].colors' }] });
    await apiPost(api, '').send(payload(draft)).expect(422);
    expect((await pool.query('SELECT count(*)::int AS count FROM receipts')).rows[0].count).toBe(0);

    draft.items[0].type = 'Pajamas';
    draft.items[0].colors = 'Black,Yellow';
    await apiPost(api, '').send(payload(draft)).expect(201);
    const { rows } = await pool.query('SELECT id, type, colors FROM clothing WHERE id IN (-1, 1) ORDER BY id');
    expect(rows).toEqual([
      { id: -1, type: 'Sweater', colors: 'Black, ivory' },
      { id: 1, type: 'Pajamas', colors: 'Black, Yellow' },
    ]);
  });

  test('saves linked in-stock items and handles concurrent replays of a transaction without duplication', async () => {
    const results = await Promise.all([
      apiPost(api, '').send(payload()), apiPost(api, '').send(payload(fixture(), batchId(2))),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 201]);
    expect(results[0].body).toMatchObject({ receiptId: 1, photos: [{ itemId: 1, filename: 'sweater-m.jpg', status: 'waiting' }] });
    expect(results[1].body.batchId).toBe(results[0].body.batchId);
    const { rows } = await pool.query(`SELECT c.tag_number, c.purchase_price, c.in_stock, c.picture,
      r.tax, r.purchase_date::text FROM clothing c JOIN receipts r ON r.id = c.receipt_id ORDER BY c.id`);
    expect(rows).toEqual([
      { tag_number: '004812', purchase_price: '24.99', in_stock: true, picture: null, tax: '8.00', purchase_date: '2026-05-23' },
      { tag_number: '004812', purchase_price: '25.00', in_stock: true, picture: null, tax: '8.00', purchase_date: '2026-05-23' },
    ]);
    const originalId = results[0].body.batchId;
    await apiPost(api, '').send(payload(fixture(), originalId)).expect(200);
    await api.get(`/receipts/import/${originalId}`).set('X-Test-User', '2').expect(404);

    const changed = fixture();
    changed.items[0].size = 'XL';
    const sameBatch = await apiPost(api, '').send(payload(changed, originalId)).expect(409);
    expect(sameBatch.body.conflict).toBe('batch_changed');
    const sameTransaction = await apiPost(api, '').send(payload(changed, batchId(3))).expect(409);
    expect(sameTransaction.body.conflict).toBe('duplicate_transaction');
  });

  test('warns about a possible duplicate without a transaction number and allows explicit confirmation', async () => {
    const draft = fixture();
    draft.receipt.transactionNumber = null;
    await apiPost(api, '').send(payload(draft)).expect(201);
    const second = payload(draft, batchId(2));
    const conflict = await apiPost(api, '').send(second).expect(409);
    expect(conflict.body).toMatchObject({ conflict: 'possible_duplicate', receiptId: 1 });
    const confirmed = await apiPost(api, '').send({ ...second, allowPossibleDuplicate: true }).expect(201);
    expect(confirmed.body.receiptId).not.toBe(1);
    await apiPost(api, '').send(second).expect(200);
  });

  test('rolls back the receipt and earlier rows if a later item exceeds the legacy database precision', async () => {
    const draft = fixture();
    draft.items[1].purchasePriceCents = 100000;
    draft.receipt.subtotalCents = draft.lines[0].netCents = 102499;
    draft.receipt.taxCents = 8200;
    draft.receipt.totalCents = 110699;
    await apiPost(api, '').send(payload(draft)).expect(422);
    for (const table of ['receipts', 'clothing', 'receipt_imports', 'receipt_import_photos']) {
      const where = table === 'clothing' ? ' WHERE receipt_id IS NOT NULL' : '';
      expect((await pool.query(`SELECT count(*)::int AS count FROM ${table}${where}`)).rows[0].count).toBe(0);
    }
  });

  test('checks uploads against the owning batch and lets a failed photo retry without additional inventory', async () => {
    const saved = await apiPost(api, '').send(payload()).expect(201);
    const route = `/${saved.body.batchId}/photos/${saved.body.photos[0].itemId}`;
    await apiPost(api, `${route}/check`, 2).send({}).expect(404);
    await apiPost(api, `${route}/upload`).attach('photo', Buffer.from('not a photo'), 'wrong.png').expect(400);
    expect(photos.upload).not.toHaveBeenCalled();

    photos.upload.mockRejectedValueOnce(Object.assign(new Error('disconnected'), { code: 'TEST_DISCONNECT' }));
    const logger = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await apiPost(api, `${route}/upload`).attach('photo', png, 'sweater-m.png').expect(502);
    } finally { logger.mockRestore(); }
    const upload = await apiPost(api, `${route}/upload`).attach('photo', png, 'sweater-m.png').expect(200);
    expect(upload.body.status).toBe('processing');
    const [key, , mime] = photos.upload.mock.calls[1];
    expect(key).toMatch(/^receipt-import-[a-f0-9]{32}\.png$/);
    expect(mime).toBe('image/png');
    expect(photos.upload.mock.calls[0][0]).toBe(key);
    expect((await pool.query('SELECT picture FROM clothing WHERE id = 1')).rows[0].picture).toBeNull();
    photos.isProcessed.mockResolvedValue(true);
    const completed = await apiPost(api, `${route}/check`).send({}).expect(200);
    expect(completed.body.status).toBe('attached');
    expect((await pool.query('SELECT picture FROM clothing WHERE id = 1')).rows[0].picture).toBe(key);
    expect((await pool.query('SELECT count(*)::int AS count FROM clothing WHERE receipt_id IS NOT NULL')).rows[0].count).toBe(2);
  });
});
