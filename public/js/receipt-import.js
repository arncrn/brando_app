(() => {
  const root = document.getElementById('receipt-import');
  if (!root) return;
  const API = '/receipts/import';
  const MAX_DRAFT_BYTES = 200 * 1024;
  const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
  const MAX_ROWS = 100;
  const el = (id) => document.getElementById(`import-${id}`);
  const itemChoices = JSON.parse(el('item-choices').value);
  const receiptFields = [
    ['store', 'Store'], ['purchaseDate', 'Purchase date', 'date'], ['transactionNumber', 'Transaction number'],
    ['currency', 'Currency'], ['subtotalCents', 'Subtotal ($)', 'dollars'], ['taxCents', 'Tax ($)', 'dollars'],
    ['totalCents', 'Total ($)', 'dollars'], ['taxRateBps', 'Tax rate (%)', 'dollars'],
    ['taxTreatment', 'Tax treatment', [['single-rate', 'Single rate'], ['mixed', 'Mixed tax']]],
  ];
  const lineFields = [
    ['id', 'Line ID'], ['sku', 'SKU'], ['quantity', 'Quantity', 'integer'], ['netCents', 'Net line cost ($)', 'dollars'],
  ];
  const itemFields = [
    ['receiptLineId', 'Receipt line', 'import-line-ids'], ['tagNumber', 'Tag number'], ['brand', 'Brand'],
    ['type', 'Type', 'inventory-type'], ['size', 'Size'], ['colors', 'Colors', 'inventory-colors'],
    ['gender', 'Gender', [['women', 'Women'], ['men', 'Men']]],
    ['location', 'Location', ['usa', 'ukraine', 'alla', 'traveling', 'box'].map((value) => [value, value])],
    ['purchasePriceCents', 'Price ($)', 'dollars'], ['photoFilename', 'Inventory photo', 'import-photo-names'],
  ];
  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const button = (text, run, className = 'btn btn-sm btn-outline-secondary') => {
    const node = make('button', text, className);
    node.type = 'button';
    node.addEventListener('click', run);
    return node;
  };
  const controls = new Map();
  const rows = new Map();
  const filesByName = new Map();
  const objectUrls = new Map();
  let draft;
  let batchId;
  let savedBatch;
  let generation = 0;
  let loadTicket = 0;
  let timer;
  let saving = false;

  function feedback(message, type = 'secondary') {
    el('feedback').replaceChildren(message ? make('p', message, `alert alert-${type}`) : '');
  }

  async function request(path, data) {
    const options = {};
    if (data !== undefined) {
      const multipart = data instanceof FormData;
      options.method = 'POST';
      options.headers = { 'X-Brando-Import': '1' };
      if (!multipart) options.headers['Content-Type'] = 'application/json';
      options.body = multipart ? data : JSON.stringify(data);
    }
    const response = await fetch(`${API}${path}`, options);
    if (response.redirected) throw new Error('Sign in again in another tab, then retry here.');
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.message || 'Brando could not finish the request.');
      error.result = result;
      throw error;
    }
    return result;
  }

  function newBatchId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function valueFor(raw, kind) {
    const value = raw.trim();
    if (!value) return null;
    if (kind === 'dollars' && /^\d{1,8}(?:\.\d{1,2})?$/.test(value)) {
      const [whole, fraction = ''] = value.split('.');
      return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
    }
    if (kind === 'integer' && /^\d{1,8}$/.test(value)) return Number(value);
    return value;
  }

  function editable(record, path, [key, label, kind]) {
    const at = `${path}.${key}`;
    const isType = kind === 'inventory-type';
    const isColors = kind === 'inventory-colors';
    const labels = isType ? itemChoices.types : itemChoices.colors;
    const isSelect = isType || isColors || Array.isArray(kind);
    const control = make(isSelect ? 'select' : 'input', '', 'form-control form-control-sm');
    const original = record[key];
    control.id = `draft-${at.replace(/[^a-zA-Z0-9]/g, '-')}`;
    control.setAttribute('aria-label', label);
    if (isColors) {
      control.multiple = true;
      control.size = Math.min(4, Math.max(2, labels.length));
      const selected = typeof original === 'string' ? original.split(',').map((color) => color.trim()) : [];
      const allKnown = selected.every((color) => labels.includes(color));
      labels.forEach((color) => control.add(new Option(color, color, false, allKnown && selected.includes(color))));
    } else {
      if (isType || Array.isArray(kind)) {
        control.add(new Option('— Select —', ''));
        if (isType) labels.forEach((type) => control.add(new Option(type, type)));
        else {
          kind.forEach(([value, name]) => control.add(new Option(name, value)));
          if (original && !kind.some(([value]) => value === original)) control.add(new Option(String(original), String(original)));
        }
      } else if (kind === 'date') control.type = 'date';
      else if (kind === 'dollars' || kind === 'integer') control.inputMode = kind === 'dollars' ? 'decimal' : 'numeric';
      else if (kind) control.setAttribute('list', kind);
      control.value = original === null || original === undefined || (isType && !labels.includes(original)) ? '' :
        (kind === 'dollars' && typeof original === 'number' ? (original / 100).toFixed(2) : String(original));
    }
    control.addEventListener(isSelect ? 'change' : 'input', () => {
      record[key] = isColors ? Array.from(control.selectedOptions, ({ value }) => value).join(', ') || null : valueFor(control.value, kind);
      if (path.startsWith('lines') && (key === 'id' || key === 'sku')) lineOptions();
      if (key === 'photoFilename') previewImage(control.closest('td'), record);
      scheduleReview();
    });
    controls.set(at, control);
    return control;
  }

  function lineOptions() {
    el('line-ids').replaceChildren(...draft.lines.filter((line) => line.id).map((line) => new Option(line.sku || '', line.id)));
  }

  function previewImage(cell, item) {
    const previous = cell.querySelector('img');
    if (previous) previous.remove();
    const url = objectUrls.get(item.photoFilename);
    if (!url) return;
    const image = make('img', '', 'd-block mt-1');
    image.src = url;
    image.alt = 'Selected inventory photo';
    image.width = 96;
    cell.append(image);
  }

  function renderTable(key, fields) {
    const table = make('table', '', 'table table-sm table-bordered');
    const head = table.createTHead().insertRow();
    ['#', ...fields.map(([, label]) => label), ''].forEach((label) => {
      const cell = make('th', label);
      cell.scope = 'col';
      head.append(cell);
    });
    const body = table.createTBody();
    draft[key].forEach((record, index) => {
      const path = `${key}[${index}]`;
      const row = body.insertRow();
      rows.set(path, row);
      row.insertCell().textContent = index + 1;
      for (const field of fields) {
        const cell = row.insertCell();
        cell.style.minWidth = field[0] === 'photoFilename' ? '10rem' : '7rem';
        cell.append(editable(record, path, field));
        if (field[0] === 'photoFilename') previewImage(cell, record);
      }
      const remove = button('Remove', () => {
        draft[key].splice(index, 1);
        renderDraft();
        scheduleReview();
      });
      remove.setAttribute('aria-label', `Remove ${key === 'items' ? 'item' : 'receipt line'} ${index + 1}`);
      row.insertCell().append(remove);
    });
    el(key).replaceChildren(table);
  }

  function renderDraft() {
    controls.clear();
    rows.clear();
    el('receipt-fields').replaceChildren(...receiptFields.map((field) => {
      const label = make('label', field[1], 'col-sm-6 col-lg-4 mb-2');
      label.append(editable(draft.receipt, 'receipt', field));
      return label;
    }));
    lineOptions();
    renderTable('lines', lineFields);
    renderTable('items', itemFields);
    el('add-line').disabled = draft.lines.length >= MAX_ROWS;
    el('add-item').disabled = draft.items.length >= MAX_ROWS;
    el('review').hidden = false;
  }

  function showReview(outcome) {
    for (const control of controls.values()) control.removeAttribute('aria-invalid');
    for (const row of rows.values()) row.classList.remove('table-warning');
    el('issues').replaceChildren(...outcome.issues.map(({ path, message, kind }) => {
      const control = controls.get(path);
      const row = rows.get(path.split('.')[0]);
      const entry = make('li');
      if (control) {
        control.setAttribute('aria-invalid', 'true');
        const link = make('a', `${path}: ${message}`);
        link.href = `#${control.id}`;
        link.addEventListener('click', (event) => { event.preventDefault(); control.focus(); });
        entry.append(link);
      } else entry.textContent = kind === 'note' ? `Codex note: ${message}` : `${path}: ${message}`;
      if (row) row.classList.add('table-warning');
      return entry;
    }));
    el('save').disabled = !outcome.ready;
  }

  const payload = () => ({ draft, photoFilenames: Array.from(el('pictures').files, ({ name }) => name) });
  function scheduleReview() {
    clearTimeout(timer);
    const ticket = ++generation;
    el('save').disabled = true;
    el('duplicate').hidden = true;
    if (!draft || saving) return;
    timer = setTimeout(async () => {
      try {
        const result = await request('/preview', payload());
        if (ticket !== generation || saving) return;
        showReview(result);
        feedback(result.ready ? 'Draft balances. Check any Codex notes and photos before saving.' : 'Correct the flagged fields before saving.');
      } catch (error) {
        if (ticket === generation) feedback(error.message, 'warning');
      }
    }, 250);
  }

  function showConflict(result) {
    const panel = el('duplicate');
    panel.className = 'alert alert-warning';
    panel.replaceChildren(make('p', result.message));
    if (result.receiptId) {
      const link = make('a', 'Open the existing receipt', 'd-block mb-2');
      link.href = `/receipts/view/${result.receiptId}`;
      link.target = '_blank';
      link.rel = 'noopener';
      panel.append(link);
    }
    if (result.conflict === 'possible_duplicate') panel.append(button('Save as a separate purchase', () => save(true)));
    panel.hidden = false;
  }

  async function save(allowPossibleDuplicate) {
    if (saving) return;
    saving = true;
    el('editor').disabled = true;
    el('duplicate').hidden = true;
    feedback('Saving receipt and items…');
    let batch;
    try {
      batch = await request('', { ...payload(), batchId, allowPossibleDuplicate });
    } catch (error) {
      const result = error.result;
      if (result && result.issues) showReview(result);
      if (result && result.conflict) showConflict(result);
      feedback(error.message, 'warning');
    } finally {
      el('editor').disabled = false;
      saving = false;
    }
    if (batch) {
      showSaved(batch);
      if (root.dataset.photosConfigured === 'yes') uploadSelected();
    }
  }

  const photoPath = (photo, action) => `/${savedBatch.batchId}/photos/${photo.itemId}/${action}`;
  const photoLabels = {
    waiting: 'Waiting for upload', processing: 'Processing; you can come back to this page',
    attached: 'Attached', superseded: 'A different photo is already attached',
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 2000));

  function showSaved(batch) {
    savedBatch = batch;
    history.replaceState(null, '', `${API}?batch=${encodeURIComponent(batch.batchId)}`);
    el('editor').hidden = true;
    el('duplicate').hidden = true;
    feedback('Receipt and inventory items are saved.', 'success');
    const link = make('a', 'Open saved receipt', 'btn btn-primary mr-2');
    link.href = `/receipts/view/${batch.receiptId}`;
    const restart = make('a', 'Import another receipt', 'btn btn-outline-secondary');
    restart.href = API;
    el('result').replaceChildren(make('h2', 'Import saved'), link, restart);
    if (batch.photos.length) {
      el('result').append(make('h3', 'Inventory photos', 'mt-3'));
      const photoHelp = root.dataset.photosConfigured === 'yes' ?
        'Keep this page open for uploads. You can bookmark it and return to check or retry photos later.' :
        'Storage is not configured. Bookmark this page and reopen it after storage is enabled.';
      el('result').append(make('p', photoHelp));
      const list = make('ul', '', 'list-unstyled');
      batch.photos.forEach((photo) => list.append(makePhotoRow(photo)));
      el('result').append(list);
    }
    el('result').hidden = false;
  }

  const photoActions = new Map();
  function makePhotoRow(photo) {
    const row = make('li', '', 'border rounded p-2 mb-2');
    const summary = make('p', '', 'mb-1');
    const file = make('input', '', 'form-control mb-2');
    file.type = 'file';
    file.accept = 'image/jpeg,image/png,.jpg,.jpeg,.png';
    file.setAttribute('aria-label', `Photo for item ${photo.itemId}`);
    let busy = false;
    const uploader = button('Upload or retry', () => run(file.files[0] || filesByName.get(photo.filename), true));
    const checker = button('Check photo', () => run(null, false), 'btn btn-sm btn-outline-secondary ml-2');
    function update(message) {
      summary.textContent = `Item #${photo.itemId} · ${photo.filename} — ${message || photoLabels[photo.status]}`;
      const done = photo.status === 'attached' || photo.status === 'superseded';
      file.hidden = uploader.hidden = checker.hidden = done;
      file.disabled = uploader.disabled = checker.disabled = busy || root.dataset.photosConfigured !== 'yes';
    }
    async function run(image, isUpload, checks = 4) {
      if (busy || photo.status === 'attached' || photo.status === 'superseded') return;
      if (isUpload && (!image || image.size > MAX_PHOTO_BYTES)) return update('Select a JPEG or PNG up to 8 MB.');
      busy = true;
      update(isUpload ? 'Uploading…' : 'Checking…');
      let errorMessage;
      try {
        if (isUpload) {
          const form = new FormData();
          form.append('photo', image);
          photo.status = (await request(photoPath(photo, 'upload'), form)).status;
        } else photo.status = (await request(photoPath(photo, 'check'), {})).status;
        for (let attempt = 0; photo.status === 'processing' && attempt < checks; attempt += 1) {
          update();
          await pause();
          photo.status = (await request(photoPath(photo, 'check'), {})).status;
        }
      } catch (error) { errorMessage = error.message; }
      finally {
        busy = false;
        update(errorMessage);
      }
    }
    row.append(summary, file, uploader, checker);
    update();
    photoActions.set(photo.itemId, run);
    return row;
  }

  async function checkProcessing() {
    const waiting = savedBatch.photos.filter(({ status }) => status === 'processing');
    const checkNext = async () => {
      while (waiting.length) {
        const photo = waiting.shift();
        await photoActions.get(photo.itemId)(null, false, 2);
      }
    };
    await Promise.all(Array.from({ length: Math.min(waiting.length, 3) }, checkNext));
  }

  async function uploadSelected() {
    // Send the files in order without waiting for S3 processing between uploads.
    for (const photo of savedBatch.photos) {
      const file = filesByName.get(photo.filename);
      if (file) await photoActions.get(photo.itemId)(file, true, 0);
    }
    await checkProcessing();
  }

  function addRow(key, fields) {
    if (draft[key].length >= MAX_ROWS) return;
    const row = Object.fromEntries(fields.map(([field]) => [field, null]));
    if (key === 'lines') {
      const used = new Set(draft.lines.map((line) => line.id));
      let number = 1;
      while (used.has(`L${number}`)) number += 1;
      row.id = `L${number}`;
    }
    draft[key].push(row);
    renderDraft();
    controls.get(`${key}[${draft[key].length - 1}].${fields[0][0]}`).focus();
    scheduleReview();
  }

  function assertDraftSize(bytes) {
    if (bytes > MAX_DRAFT_BYTES) throw new Error('The draft exceeds 200 KB. Split it into smaller drafts.');
  }

  async function loadDraft(readText, emptyMessage) {
    const ticket = ++loadTicket;
    draft = null;
    el('review').hidden = true;
    scheduleReview();
    try {
      const text = await readText();
      if (ticket !== loadTicket) return;
      assertDraftSize(text.length);
      assertDraftSize(new Blob([text]).size);
      const trimmed = text.trim();
      if (!trimmed) return feedback(emptyMessage, 'warning');
      const block = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
      let value;
      try {
        value = JSON.parse(block ? block[1] : trimmed);
      } catch {
        throw new Error('Expected valid JSON. Use the draft only, without any surrounding explanation.');
      }
      const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
      if (!record(value) || value.version !== 1 || !record(value.receipt) ||
          ![value.lines, value.items].every((rows) => Array.isArray(rows) && rows.length <= MAX_ROWS && rows.every(record))) {
        throw new Error('Use the Brando version 1 receipt draft format (up to 100 lines and items).');
      }
      draft = value;
      batchId = newBatchId();
      renderDraft();
      scheduleReview();
    } catch (error) {
      if (ticket === loadTicket) feedback(`Could not open this draft: ${error.message}`, 'warning');
    }
  }

  el('add-line').addEventListener('click', () => addRow('lines', lineFields));
  el('add-item').addEventListener('click', () => addRow('items', itemFields));
  el('save').addEventListener('click', () => save(false));
  el('review-paste').addEventListener('click', () => {
    const text = el('draft-text').value;
    loadDraft(() => text, 'Paste a receipt draft first.');
  });
  el('draft').addEventListener('change', () => {
    const file = el('draft').files[0];
    loadDraft(() => {
      if (!file) return '';
      assertDraftSize(file.size);
      return file.text();
    }, 'Select a receipt draft.');
  });

  el('pictures').addEventListener('change', () => {
    for (const url of objectUrls.values()) URL.revokeObjectURL(url);
    objectUrls.clear();
    filesByName.clear();
    for (const file of el('pictures').files) {
      if (objectUrls.has(file.name)) URL.revokeObjectURL(objectUrls.get(file.name));
      objectUrls.set(file.name, URL.createObjectURL(file));
      filesByName.set(file.name, file);
    }
    el('photo-names').replaceChildren(...Array.from(filesByName.keys(), (name) => new Option('', name)));
    if (draft) renderDraft();
    scheduleReview();
  });

  const previousBatch = new URLSearchParams(location.search).get('batch');
  if (previousBatch) request(`/${encodeURIComponent(previousBatch)}`).then((batch) => {
    showSaved(batch);
    if (root.dataset.photosConfigured === 'yes') checkProcessing();
  }).catch((error) => feedback(error.message, 'warning'));
})();
