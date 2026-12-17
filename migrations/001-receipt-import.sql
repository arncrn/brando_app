BEGIN;

CREATE TABLE receipt_imports (
  batch_id uuid PRIMARY KEY,
  receipt_id integer NOT NULL UNIQUE REFERENCES receipts(id) ON DELETE CASCADE,
  created_by integer NOT NULL,
  draft_hash char(64) NOT NULL,
  store_key text NOT NULL,
  purchase_date date NOT NULL,
  transaction_number text
);

CREATE UNIQUE INDEX receipt_imports_transaction
  ON receipt_imports (store_key, purchase_date, lower(transaction_number))
  WHERE transaction_number IS NOT NULL;

CREATE TABLE receipt_import_photos (
  batch_id uuid NOT NULL REFERENCES receipt_imports(batch_id) ON DELETE CASCADE,
  item_id integer NOT NULL UNIQUE REFERENCES clothing(id) ON DELETE CASCADE,
  filename text NOT NULL,
  picture_key text NOT NULL UNIQUE,
  uploaded_at timestamptz,
  PRIMARY KEY (batch_id, item_id)
);

COMMIT;
