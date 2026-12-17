const express = require('express');
const multer = require('multer');
const { reviewReceiptDraft } = require('../lib/receipt-draft');
const { reviewItemChoices } = require('../lib/item-choices');
const { MAX_PHOTO_BYTES, imageType } = require('../lib/receipt-import-photos');

const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const uploadPhoto = multer({
  storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 1, fields: 0, parts: 2 },
}).single('photo');
const conflictMessages = {
  batch_taken: 'This batch ID is unavailable. Reload the draft to start a new batch.',
  batch_changed: 'This batch was already saved with different values. Open the saved receipt.',
  duplicate_transaction: 'This receipt transaction is already in Brando.',
  possible_duplicate: 'A receipt for the same store, date, and subtotal is already in Brando. Check it before continuing.',
};

function receiptImportRouter({ imports, photos, authenticate }) {
  const router = express.Router();
  router.use(authenticate);
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Browser forms cannot set this header; cross-origin requests would require a credentialed preflight.
    if (req.method === 'POST' && req.get('X-Brando-Import') !== '1') {
      return res.status(403).json({ message: 'Open the importer in Brando to continue.' });
    }
    next();
  });
  router.use(express.json({ limit: '256kb' }));

  const handle = (run) => (req, res, next) => Promise.resolve(run(req, res)).catch(next);
  const userId = (req) => Number(req.user.userID);
  router.get('/', handle(async (req, res) => {
    const itemChoices = await imports.itemChoices();
    res.render('receipt-import', { photosConfigured: Boolean(photos), itemChoices: JSON.stringify(itemChoices, null, 2) });
  }));

  function review(req, res, next) {
    const { draft, photoFilenames } = req.body || {};
    if (!Array.isArray(photoFilenames) || photoFilenames.length > 100 ||
        !photoFilenames.every((name) => typeof name === 'string' && name.length <= 255)) {
      return res.status(400).json({ message: 'Expected a list of up to 100 inventory photo filenames.' });
    }
    req.draftReview = reviewReceiptDraft(draft, { photoFilenames });
    next();
  }

  router.post('/preview', review, handle(async (req, res) => {
    const issues = reviewItemChoices((req.body.draft || {}).items, await imports.itemChoices());
    return res.json({ ready: req.draftReview.ready && issues.length === 0, issues: [...req.draftReview.issues, ...issues] });
  }));
  router.post('/', review, handle(async (req, res) => {
    if (!req.draftReview.ready) return res.status(422).json(req.draftReview);
    if (typeof req.body.batchId !== 'string' || !BATCH_ID.test(req.body.batchId)) {
      return res.status(400).json({ message: 'Invalid batch ID. Reload the draft and try again.' });
    }
    const batch = await imports.save({
      userId: userId(req), batchId: req.body.batchId.toLowerCase(), draft: req.body.draft,
      allowPossibleDuplicate: req.body.allowPossibleDuplicate === true,
    });
    if (batch.conflict) return res.status(409).json({ ...batch, message: conflictMessages[batch.conflict] });
    if (batch.ready === false) return res.status(422).json(batch);
    return res.status(batch.replay ? 200 : 201).json(batch);
  }));

  router.param('batchId', (req, res, next, batchId) => {
    if (!BATCH_ID.test(batchId)) return res.status(404).json({ message: 'Import not found.' });
    next();
  });
  router.get('/:batchId', handle(async (req, res) => {
    const batch = await imports.find(req.params.batchId, userId(req));
    return batch ? res.json(batch) : res.status(404).json({ message: 'Import not found.' });
  }));

  const getPhoto = handle(async (req, res) => {
    const itemId = Number(req.params.itemId);
    if (!/^[1-9]\d{0,9}$/.test(req.params.itemId) || itemId > 2147483647) {
      return res.status(404).json({ message: 'Photo not found.' });
    }
    const photo = await imports.findPhoto(req.params.batchId, itemId, userId(req));
    if (!photo) return res.status(404).json({ message: 'Photo not found.' });
    if (photo.status === 'attached' || photo.status === 'superseded') return res.json({ status: photo.status });
    if (!photos) return res.status(503).json({ message: 'Photo storage is not configured. Your inventory is saved.' });
    const type = req.file && imageType(req.file.buffer);
    if (req.params.action === 'upload' && !type) return res.status(400).json({ message: 'Select a valid JPEG or PNG image.' });

    try {
      // A previous upload can have completed even if the client never received a response.
      if (await photos.isProcessed(photo.pictureKey)) return res.json({ status: await imports.attach(photo) });
      if (req.params.action === 'check') return res.json({ status: photo.status });
      await photos.upload(photo.pictureKey, req.file.buffer, type);
      await imports.markUploaded(req.params.batchId, itemId);
      return res.json({ status: 'processing' });
    } catch (error) {
      console.error('Receipt import photo failed:', error.code || error.name);
      return res.status(502).json({ message: 'Photo storage did not respond. Retry the photo without saving the receipt again.' });
    }
  });

  router.post('/:batchId/photos/:itemId/:action(upload|check)', (req, res, next) => {
    if (req.params.action === 'upload') return uploadPhoto(req, res, next);
    next();
  }, getPhoto);

  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof multer.MulterError || error.type === 'entity.too.large') {
      return res.status(413).json({ message: 'Upload one JPEG or PNG (up to 8 MB), or a smaller JSON draft.' });
    }
    if (error.type === 'entity.parse.failed') return res.status(400).json({ message: 'The draft request is not valid JSON.' });
    if (error.code === '42P01') return res.status(503).json({ message: 'The batch-import database migration has not been applied.' });
    if (error.code === '22003') return res.status(422).json({ message: 'A price or tax rate is outside the database’s supported range. No items were saved.' });
    console.error('Receipt import failed:', error.code || error.name);
    return res.status(500).json({ message: 'Brando could not finish the request. Keep this page open and retry.' });
  });
  return router;
}

module.exports = { receiptImportRouter };
