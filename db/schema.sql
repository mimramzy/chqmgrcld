-- =====================================================================
-- Cheque Management SaaS : PostgreSQL schema (server)
-- Requires PostgreSQL 15+
-- Model: company ACCOUNT -> many USERS (memberships, roles).
--        ONE currency per account. Currency change = RELABEL ONLY.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------
-- 1. Types
-- ---------------------------------------------------------------------
CREATE TYPE member_role      AS ENUM ('owner','admin','manager','staff','viewer');
CREATE TYPE cheque_direction AS ENUM ('issued','received');
-- 'open' is shown as "Issued" or "Received" in the UI, based on direction.
CREATE TYPE cheque_status    AS ENUM (
  'draft','open','deposited','in_clearing',
  'cleared','returned','stopped','cancelled','expired'
);

-- Global change counter used as the sync cursor.
CREATE SEQUENCE change_seq;

-- ---------------------------------------------------------------------
-- 2. Reference data
-- ---------------------------------------------------------------------
CREATE TABLE currencies (
  code              char(3) PRIMARY KEY,           -- ISO 4217
  name              text    NOT NULL,
  symbol            text,
  minor_unit_digits smallint NOT NULL CHECK (minor_unit_digits BETWEEN 0 AND 4)
);
-- Seed a few; load the full ISO 4217 list in production.
INSERT INTO currencies (code,name,symbol,minor_unit_digits) VALUES
  ('LKR','Sri Lankan Rupee','Rs',2), ('USD','US Dollar','$',2),
  ('GBP','Pound Sterling','£',2),    ('EUR','Euro','€',2),
  ('INR','Indian Rupee','₹',2),      ('AUD','Australian Dollar','A$',2),
  ('CAD','Canadian Dollar','C$',2),  ('SGD','Singapore Dollar','S$',2),
  ('AED','UAE Dirham','د.إ',2),       ('JPY','Japanese Yen','¥',0),
  ('KWD','Kuwaiti Dinar','د.ك',3),    ('BHD','Bahraini Dinar','.د.ب',3),
  ('OMR','Omani Rial','ر.ع.',3);

-- Allowed status moves. Edit this table to change the workflow.
CREATE TABLE status_transitions (
  direction   cheque_direction NOT NULL,
  from_status cheque_status    NOT NULL,
  to_status   cheque_status    NOT NULL,
  PRIMARY KEY (direction, from_status, to_status)
);
INSERT INTO status_transitions (direction, from_status, to_status)
SELECT d, v.f::cheque_status, v.t::cheque_status
FROM unnest(enum_range(NULL::cheque_direction)) AS d
CROSS JOIN (VALUES
  ('draft','open'), ('draft','cancelled'),
  ('open','deposited'), ('open','stopped'), ('open','cancelled'), ('open','expired'),
  ('deposited','in_clearing'), ('deposited','cleared'), ('deposited','returned'),
  ('in_clearing','cleared'), ('in_clearing','returned'),
  ('returned','open'), ('returned','deposited'), ('returned','cancelled'),
  ('expired','cancelled'), ('stopped','cancelled')
) AS v(f, t);

-- ---------------------------------------------------------------------
-- 3. Tenancy: accounts, users, memberships, devices
-- ---------------------------------------------------------------------
CREATE TABLE accounts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  currency_code  char(3) NOT NULL REFERENCES currencies(code),
  currency_epoch integer NOT NULL DEFAULT 1,        -- +1 on every currency change
  language       text NOT NULL DEFAULT 'en',
  country_code   char(2),
  timezone       text NOT NULL DEFAULT 'UTC',
  version        integer NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  server_seq     bigint NOT NULL DEFAULT nextval('change_seq')
);

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text,                                -- NULL if using external auth
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  role       member_role NOT NULL DEFAULT 'staff',
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id)
);

CREATE TABLE devices (
  id           uuid PRIMARY KEY,                     -- generated on the phone
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  name         text,
  platform     text,
  last_sync_at timestamptz,
  revoked_at   timestamptz                           -- set to force remote wipe
);

-- ---------------------------------------------------------------------
-- 4. Business data (all IDs are client-generated UUIDs for offline use)
-- ---------------------------------------------------------------------
CREATE TABLE bank_accounts (
  id         uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name       text NOT NULL,                          -- e.g. "Main current a/c"
  bank_name  text,
  branch     text,
  account_no text,
  version    integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  server_seq bigint NOT NULL DEFAULT nextval('change_seq')
);

CREATE TABLE parties (                               -- payers / payees
  id         uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name       text NOT NULL,
  phone      text,
  email      text,
  notes      text,
  version    integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  server_seq bigint NOT NULL DEFAULT nextval('change_seq')
);

CREATE TABLE cheques (
  id              uuid PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  direction       cheque_direction NOT NULL,
  cheque_no       text NOT NULL,
  amount_minor    bigint NOT NULL CHECK (amount_minor >= 0),  -- NO currency column
  cheque_date     date NOT NULL,                     -- calendar date, no time zone
  status          cheque_status NOT NULL DEFAULT 'draft',
  party_id        uuid REFERENCES parties(id),
  bank_account_id uuid REFERENCES bank_accounts(id),
  is_post_dated   boolean NOT NULL DEFAULT false,
  notes           text,
  image_key       text,                              -- object-storage key for the photo
  created_epoch   integer NOT NULL DEFAULT 1,        -- currency_epoch when entered
  needs_review    boolean NOT NULL DEFAULT false,    -- set by sync if entered under an old epoch
  created_by      uuid REFERENCES users(id),
  updated_by      uuid REFERENCES users(id),
  version         integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  server_seq      bigint NOT NULL DEFAULT nextval('change_seq')
);

-- Issued cheque numbers are unique per bank account.
CREATE UNIQUE INDEX uq_issued_cheque_no
  ON cheques (bank_account_id, cheque_no)
  WHERE direction = 'issued' AND bank_account_id IS NOT NULL AND deleted_at IS NULL;
-- Received cheques: duplicates are warned about, not blocked.
CREATE INDEX ix_cheques_received_dup ON cheques (account_id, party_id, cheque_no)
  WHERE direction = 'received';
CREATE INDEX ix_cheques_status   ON cheques (account_id, status, direction) WHERE deleted_at IS NULL;
CREATE INDEX ix_cheques_date     ON cheques (account_id, cheque_date)       WHERE deleted_at IS NULL;
CREATE INDEX ix_cheques_sync     ON cheques (account_id, server_seq);
CREATE INDEX ix_cheques_search   ON cheques USING gin (cheque_no gin_trgm_ops);
CREATE INDEX ix_parties_sync     ON parties (account_id, server_seq);
CREATE INDEX ix_bank_sync        ON bank_accounts (account_id, server_seq);

CREATE TABLE cheque_status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  cheque_id   uuid NOT NULL REFERENCES cheques(id)  ON DELETE CASCADE,
  from_status cheque_status,                         -- NULL on creation
  to_status   cheque_status NOT NULL,
  reason      text,                                  -- e.g. return reason
  note        text,
  changed_by  uuid REFERENCES users(id),
  changed_at  timestamptz NOT NULL DEFAULT now(),
  server_seq  bigint NOT NULL DEFAULT nextval('change_seq')
);
CREATE INDEX ix_hist_cheque ON cheque_status_history (cheque_id, changed_at);
CREATE INDEX ix_hist_sync   ON cheque_status_history (account_id, server_seq);

-- ---------------------------------------------------------------------
-- 5. Audit, currency log, sync support
-- ---------------------------------------------------------------------
CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  account_id uuid NOT NULL,
  user_id    uuid,
  entity     text NOT NULL,
  entity_id  uuid,
  action     text NOT NULL,
  diff       jsonb,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_audit_account ON audit_log (account_id, at DESC);

CREATE TABLE currency_change_log (
  id           bigserial PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES accounts(id),
  from_code    char(3) NOT NULL,
  to_code      char(3) NOT NULL,
  cheque_count integer NOT NULL,
  rounded      boolean NOT NULL DEFAULT false,
  changed_by   uuid REFERENCES users(id),
  changed_at   timestamptz NOT NULL DEFAULT now()
);

-- Makes retried pushes safe: same idempotency key = same result, applied once.
CREATE TABLE sync_mutations (
  idempotency_key uuid PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id       uuid NOT NULL,
  applied_at      timestamptz NOT NULL DEFAULT now(),
  result          jsonb
);

-- Cases the server could not resolve safely (invalid status move, duplicate
-- cheque number, edits on a stale version). Shown to users for review.
CREATE TABLE sync_conflicts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  entity          text NOT NULL,
  entity_id       uuid NOT NULL,
  device_id       uuid,
  kind            text NOT NULL,   -- invalid_transition | duplicate_cheque_no | stale_version | old_epoch
  client_payload  jsonb,
  server_snapshot jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  resolved_by     uuid REFERENCES users(id)
);

-- ---------------------------------------------------------------------
-- 6. Triggers
-- ---------------------------------------------------------------------
-- 6a. Every update bumps version, updated_at and the sync cursor.
CREATE OR REPLACE FUNCTION touch_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version    := OLD.version + 1;
  NEW.updated_at := now();
  NEW.server_seq := nextval('change_seq');
  RETURN NEW;
END $$;

CREATE TRIGGER trg_touch_accounts BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER trg_touch_bank BEFORE UPDATE ON bank_accounts
  FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER trg_touch_parties BEFORE UPDATE ON parties
  FOR EACH ROW EXECUTE FUNCTION touch_row();
CREATE TRIGGER trg_touch_cheques BEFORE UPDATE ON cheques
  FOR EACH ROW EXECUTE FUNCTION touch_row();

-- 6b. Reject invalid status moves.
CREATE OR REPLACE FUNCTION cheque_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT EXISTS (
       SELECT 1 FROM status_transitions
       WHERE direction = NEW.direction
         AND from_status = OLD.status AND to_status = NEW.status) THEN
    RAISE EXCEPTION 'Invalid status change: % -> % (%)',
      OLD.status, NEW.status, NEW.direction USING ERRCODE = 'CH001';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_cheque_status_guard BEFORE UPDATE OF status ON cheques
  FOR EACH ROW EXECUTE FUNCTION cheque_status_guard();

-- 6c. Write status history automatically.
-- The API sets these per transaction before writing:
--   SET LOCAL app.user_id = '<uuid>';  SET LOCAL app.status_reason = '<text>';
CREATE OR REPLACE FUNCTION cheque_status_history_writer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_user   uuid := nullif(current_setting('app.user_id', true), '')::uuid;
  v_reason text := nullif(current_setting('app.status_reason', true), '');
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO cheque_status_history (account_id, cheque_id, from_status, to_status, changed_by)
    VALUES (NEW.account_id, NEW.id, NULL, NEW.status, v_user);
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO cheque_status_history (account_id, cheque_id, from_status, to_status, reason, changed_by)
    VALUES (NEW.account_id, NEW.id, OLD.status, NEW.status, v_reason, v_user);
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER trg_cheque_status_history AFTER INSERT OR UPDATE OF status ON cheques
  FOR EACH ROW EXECUTE FUNCTION cheque_status_history_writer();

-- ---------------------------------------------------------------------
-- 7. Status board (powers the "all cheques by status" dashboard)
--    One currency per account, so totals are plain sums.
-- ---------------------------------------------------------------------
CREATE VIEW v_status_board WITH (security_invoker = true) AS
SELECT account_id, direction, status,
       count(*)          AS cheque_count,
       sum(amount_minor) AS total_minor
FROM cheques
WHERE deleted_at IS NULL
GROUP BY account_id, direction, status;

-- ---------------------------------------------------------------------
-- 8. Currency change: RELABEL ONLY (no exchange rate)
--    The displayed number stays the same; stored minor units are rescaled
--    when decimal places differ (e.g. LKR 1,250.50 -> KWD 1,250.500).
--    Going to fewer decimals needs p_allow_rounding = true if any amount
--    would lose precision.
--    Call online only, by an owner/admin, no more than once per 24 hours.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION change_account_currency(
  p_account        uuid,
  p_new_code       char(3),
  p_user           uuid,
  p_allow_rounding boolean DEFAULT false
) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_old    char(3);
  v_old_d  int;
  v_new_d  int;
  v_shift  int;
  v_count  int;
  v_last   timestamptz;
  v_lossy  boolean := false;
BEGIN
  SELECT currency_code INTO v_old FROM accounts WHERE id = p_account FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Account not found'; END IF;
  IF v_old = p_new_code THEN RAISE EXCEPTION 'Currency is unchanged'; END IF;

  IF NOT EXISTS (SELECT 1 FROM memberships
                 WHERE account_id = p_account AND user_id = p_user
                   AND status = 'active' AND role IN ('owner','admin')) THEN
    RAISE EXCEPTION 'Only owners or admins can change the currency';
  END IF;

  SELECT max(changed_at) INTO v_last FROM currency_change_log WHERE account_id = p_account;
  IF v_last IS NOT NULL AND v_last > now() - interval '24 hours' THEN
    RAISE EXCEPTION 'Currency was changed in the last 24 hours';
  END IF;

  SELECT minor_unit_digits INTO v_old_d FROM currencies WHERE code = v_old;
  SELECT minor_unit_digits INTO v_new_d FROM currencies WHERE code = p_new_code;
  IF v_new_d IS NULL THEN RAISE EXCEPTION 'Unknown currency %', p_new_code; END IF;

  v_shift := v_new_d - v_old_d;

  IF v_shift < 0 THEN
    v_lossy := EXISTS (SELECT 1 FROM cheques
                       WHERE account_id = p_account
                         AND amount_minor % power(10::numeric, -v_shift)::bigint <> 0);
    IF v_lossy AND NOT p_allow_rounding THEN
      RAISE EXCEPTION 'Some amounts would lose decimals. Confirm rounding to continue.';
    END IF;
  END IF;

  -- Rescale every cheque of the account (including soft-deleted rows).
  UPDATE cheques
     SET amount_minor = round(amount_minor::numeric * power(10::numeric, v_shift))::bigint
   WHERE account_id = p_account;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  UPDATE accounts
     SET currency_code = p_new_code, currency_epoch = currency_epoch + 1
   WHERE id = p_account;

  INSERT INTO currency_change_log (account_id, from_code, to_code, cheque_count, rounded, changed_by)
  VALUES (p_account, v_old, p_new_code, v_count, v_lossy, p_user);

  INSERT INTO audit_log (account_id, user_id, entity, entity_id, action, diff)
  VALUES (p_account, p_user, 'account', p_account, 'currency_change',
          jsonb_build_object('from', v_old, 'to', p_new_code, 'cheques', v_count));

  RETURN v_count;
END $$;

-- Sync rule (enforced in the push API, not the DB):
--   If a pushed cheque carries client_epoch < accounts.currency_epoch,
--   save it with needs_review = true and add a sync_conflicts row of
--   kind 'old_epoch', so the user re-checks the amount.

-- ---------------------------------------------------------------------
-- MVP additions (the app filters every query by account_id itself)
-- ---------------------------------------------------------------------
ALTER TABLE cheques ADD COLUMN party_name text;
CREATE UNIQUE INDEX uq_issued_no_mvp ON cheques (account_id, cheque_no)
  WHERE direction = 'issued' AND deleted_at IS NULL;
