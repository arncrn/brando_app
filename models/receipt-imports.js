const { createHash, randomBytes } = require('crypto');
const { readItemChoices, reviewItemChoices, splitColors } = require('../lib/item-choices');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const decimal = (units) => (units / 100).toFixed(2);
const label = (value) => value.replace(/(^|\s)(\S)/g, (_, gap, first) => gap + first.toUpperCase());

const BATCH = `SELECT batch_id AS "batchId", receipt_id AS "receiptId", created_by, draft_hash
  FROM receipt_imports`;
const PHOTOS = `SELECT p.item_id AS "itemId", p.filename, p.picture_key AS "pictureKey", p.uploaded_at,
  c.picture, b.receipt_id AS "receiptId"
  FROM receipt_import_photos p
  JOIN receipt_imports b ON b.batch_id = p.batch_id
  JOIN clothing c ON c.id = p.item_id AND c.receipt_id = b.receipt_id`;

function publicPhoto(row) {
  let status = row.uploaded_at ? 'processing' : 'waiting';
  if (row.picture === row.pictureKey) status = 'attached';
  else if (row.picture) status = 'superseded';
  return { itemId: row.itemId, filename: row.filename, status };
}

function receiptImports(pool) {
  async function result(db, batch) {
    const photos = await db.query(`${PHOTOS} WHERE p.batch_id = $1 ORDER BY p.item_id`, [batch.batchId]);
    return { batchId: batch.batchId, receiptId: batch.receiptId, photos: photos.rows.map(publicPhoto) };
  }

  async function inTransaction(run) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const response = await run(db);
      await db.query('COMMIT');
      return response;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  }

  async function save({ userId, batchId, draft, allowPossibleDuplicate }) {
    const { receipt, lines, items } = draft;
    const hash = createHash('sha256').update(JSON.stringify(canonical({ receipt, lines, items }))).digest('hex');
    const storeKey = receipt.store.toLowerCase().replace(/\s+/g, ' ');
    return inTransaction(async (db) => {
      const lock = (key) => db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))', [key]);
      await lock(`receipt-import:batch:${batchId}`);
      const { rows: [prior] } = await db.query(`${BATCH} WHERE batch_id = $1`, [batchId]);
      if (prior) {
        if (prior.created_by !== userId) return { conflict: 'batch_taken' };
        if (prior.draft_hash !== hash) return { conflict: 'batch_changed', receiptId: prior.receiptId };
        return { ...(await result(db, prior)), replay: true };
      }

      // Serialize decisions about receipts for the same store/date, including concurrent uploads with different batch IDs.
      await lock(`receipt-import:store:${storeKey}:${receipt.purchaseDate}`);
      if (receipt.transactionNumber !== null) {
        const { rows: [match] } = await db.query(`${BATCH} WHERE store_key = $1 AND purchase_date = $2
          AND lower(transaction_number) = lower($3)`, [storeKey, receipt.purchaseDate, receipt.transactionNumber]);
        if (match) {
          if (match.created_by === userId && match.draft_hash === hash) return { ...(await result(db, match)), replay: true };
          return { conflict: 'duplicate_transaction', receiptId: match.receiptId };
        }
      }
      if (!allowPossibleDuplicate) {
        const { rows: [match] } = await db.query(`SELECT r.id FROM receipts r
          JOIN clothing c ON c.receipt_id = r.id
          LEFT JOIN receipt_imports b ON b.receipt_id = r.id
          WHERE regexp_replace(lower(btrim(r.store)), '[[:space:]]+', ' ', 'g') = $1
            AND r.purchase_date = $2 AND ($4::text IS NULL OR b.transaction_number IS NULL)
          GROUP BY r.id HAVING SUM(c.purchase_price) = $3::numeric ORDER BY r.id DESC LIMIT 1`,
        [storeKey, receipt.purchaseDate, decimal(receipt.subtotalCents), receipt.transactionNumber]);
        if (match) return { conflict: 'possible_duplicate', receiptId: match.id };
      }

      const issues = reviewItemChoices(items, await readItemChoices(db));
      if (issues.length) return { ready: false, issues };

      const { rows: [savedReceipt] } = await db.query(`INSERT INTO receipts (store, tax, purchase_date)
        VALUES ($1, $2, $3) RETURNING id`, [receipt.store, decimal(receipt.taxRateBps), receipt.purchaseDate]);
      const receiptId = savedReceipt.id;
      await db.query(`INSERT INTO receipt_imports
        (batch_id, receipt_id, created_by, draft_hash, store_key, purchase_date, transaction_number)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [batchId, receiptId, userId, hash, storeKey, receipt.purchaseDate, receipt.transactionNumber]);
      for (const item of items) {
        const { rows: [savedItem] } = await db.query(`INSERT INTO clothing
          (receipt_id, tag_number, brand, type, size, colors, gender, location, purchase_price, in_stock)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true) RETURNING id`,
        [receiptId, item.tagNumber, label(item.brand), item.type, label(item.size),
          [...new Set(splitColors(item.colors))].join(', '), item.gender, item.location, decimal(item.purchasePriceCents)]);
        if (item.photoFilename) {
          const key = `receipt-import-${randomBytes(16).toString('hex')}.png`;
          await db.query(`INSERT INTO receipt_import_photos (batch_id, item_id, filename, picture_key)
            VALUES ($1,$2,$3,$4)`, [batchId, savedItem.id, item.photoFilename, key]);
        }
      }
      return result(db, { batchId, receiptId });
    });
  }

  async function find(batchId, userId) {
    const { rows: [batch] } = await pool.query(`${BATCH} WHERE batch_id = $1 AND created_by = $2`, [batchId, userId]);
    return batch ? result(pool, batch) : null;
  }

  async function findPhoto(batchId, itemId, userId) {
    const { rows: [photo] } = await pool.query(`${PHOTOS} WHERE p.batch_id = $1 AND p.item_id = $2 AND b.created_by = $3`,
      [batchId, itemId, userId]);
    return photo ? { ...publicPhoto(photo), pictureKey: photo.pictureKey, receiptId: photo.receiptId } : null;
  }

  async function markUploaded(batchId, itemId) {
    await pool.query(`UPDATE receipt_import_photos SET uploaded_at = now() WHERE batch_id = $1 AND item_id = $2`, [batchId, itemId]);
  }

  async function attach(photo) {
    const { rowCount } = await pool.query(`UPDATE clothing SET picture = $1 WHERE id = $2 AND receipt_id = $3
      AND (picture IS NULL OR picture = $1)`, [photo.pictureKey, photo.itemId, photo.receiptId]);
    return rowCount ? 'attached' : 'superseded';
  }

  return { save, find, findPhoto, markUploaded, attach, itemChoices: () => readItemChoices(pool) };
}

module.exports = { receiptImports };
