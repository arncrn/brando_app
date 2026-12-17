const fs = require('fs');
const path = require('path');
const { webcrypto } = require('crypto');
const { JSDOM } = require('jsdom');
const Handlebars = require('handlebars');
const { reviewReceiptDraft } = require('../lib/receipt-draft');
const example = require('./fixtures/receipt-draft.example.json');

const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function loadPage() {
  const html = Handlebars.compile(source('views/receipt-import.handlebars'))({ photosConfigured: false });
  const dom = new JSDOM(html, { url: 'http://localhost/receipts/import', runScripts: 'outside-only' });
  const { window } = dom;
  // jsdom does not expose the browser's Web Crypto or blob URL methods.
  window.crypto = webcrypto || { getRandomValues: (values) => require('crypto').randomFillSync(values) };
  window.URL.createObjectURL = () => 'blob:test';
  window.URL.revokeObjectURL = () => {};
  window.fetch = jest.fn().mockImplementation(async (url, { body }) => {
    const { draft, photoFilenames, batchId } = JSON.parse(body);
    const result = url.endsWith('/preview') ? reviewReceiptDraft(draft, { photoFilenames }) :
      { batchId, receiptId: 42, photos: [{ itemId: 1, filename: 'sweater-m.jpg', status: 'waiting' }] };
    return { ok: true, json: async () => result };
  });
  window.eval(source('public/js/receipt-import.js'));
  return dom;
}

async function until(check) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Expected the receipt importer to update');
}

test('opens a Codex draft, fixes a flagged field, and sends approved rows with the selected photo', async () => {
  const dom = loadPage();
  const { window } = dom;
  const get = (id) => window.document.getElementById(id);
  const select = (input, files) => {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new window.Event('change'));
  };
  const draft = JSON.parse(JSON.stringify(example));
  draft.items[0].size = null;
  try {
    select(get('import-pictures'), [{ name: 'sweater-m.jpg' }]);
    select(get('import-draft'), [{ size: 1500, text: async () => JSON.stringify(draft) }]);
    const save = get('import-save');
    await until(() => get('import-issues').textContent.includes('items[0].size'));
    expect(save.disabled).toBe(true);
    expect(get('import-items').querySelector('img').alt).toBe('Selected inventory photo');
    const size = get('draft-items-0--size');
    size.value = 'M';
    size.dispatchEvent(new window.Event('input'));
    await until(() => !save.disabled);
    save.click();
    await until(() => !get('import-result').hidden);
    const [url, request] = window.fetch.mock.calls[window.fetch.mock.calls.length - 1];
    expect(url).toBe('/receipts/import');
    expect(JSON.parse(request.body)).toMatchObject({ draft: example, photoFilenames: ['sweater-m.jpg'] });
    expect(get('import-result').querySelector('a').getAttribute('href')).toBe('/receipts/view/42');
    expect(window.location.search).toMatch(/^\?batch=/);
  } finally { window.close(); }
});

test.each([
  ['raw JSON', (json) => json],
  ['a ChatGPT code block', (json) => `\`\`\`json\n${json}\n\`\`\``],
])('reviews pasted %s without a file or a save', async (_format, wrap) => {
  const dom = loadPage();
  const { window } = dom;
  const get = (id) => window.document.getElementById(id);
  const draft = JSON.parse(JSON.stringify(example));
  draft.items[0].photoFilename = null;
  draft.items[0].size = null;
  try {
    get('import-draft-text').value = wrap(JSON.stringify(draft));
    get('import-review-paste').click();
    await until(() => get('import-issues').textContent.includes('items[0].size'));
    expect(get('import-save').disabled).toBe(true);
    expect(get('draft-items-0--tagNumber').value).toBe('004812');
    const size = get('draft-items-0--size');
    size.value = 'M';
    size.dispatchEvent(new window.Event('input'));
    await until(() => !get('import-save').disabled);
    expect(window.fetch.mock.calls.map(([url]) => url)).toEqual(['/receipts/import/preview', '/receipts/import/preview']);
    get('import-save').click();
    await until(() => !get('import-result').hidden);
    const [url, { body }] = window.fetch.mock.calls[2];
    expect(url).toBe('/receipts/import');
    expect(JSON.parse(body).draft.items[0]).toMatchObject({ size: 'M', tagNumber: '004812', photoFilename: null });
  } finally { window.close(); }
});

test('a malformed paste cannot save the previously reviewed draft', async () => {
  const dom = loadPage();
  const { window } = dom;
  const get = (id) => window.document.getElementById(id);
  const draft = JSON.parse(JSON.stringify(example));
  draft.items[0].photoFilename = null;
  try {
    const box = get('import-draft-text');
    const review = get('import-review-paste');
    box.value = JSON.stringify(draft);
    review.click();
    await until(() => !get('import-save').disabled);
    box.value = 'Here is the draft:\n{broken JSON}';
    review.click();
    await until(() => get('import-feedback').textContent.includes('Expected valid JSON'));
    expect(get('import-review').hidden).toBe(true);
    expect(get('import-save').disabled).toBe(true);
    expect(window.fetch).toHaveBeenCalledTimes(1);
  } finally { window.close(); }
});
