-- Money: integer minor units (bigint) plus a currency: an ISO 4217 code, or USDC.

-- What we intended to pay (the internal ledger).
CREATE TABLE payouts (
  id              text PRIMARY KEY,
  reference       text NOT NULL UNIQUE,
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),
  currency        text NOT NULL CHECK (currency ~ '^([A-Z]{3}|USDC)$'),
  beneficiary_ref text NOT NULL,
  created_at      timestamptz NOT NULL,
  expected_rail   text NOT NULL CHECK (expected_rail IN ('bankA', 'pspB', 'chainC'))
);

-- What providers say happened. amount_minor is the amount as reported; fee_minor is separate.
CREATE TABLE provider_rows (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source       text NOT NULL CHECK (source IN ('bankA', 'pspB', 'chainC')),
  external_id  text NOT NULL, -- for pspB, the webhook event id
  reference    text,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  fee_minor    bigint NOT NULL CHECK (fee_minor >= 0),
  currency     text NOT NULL CHECK (currency ~ '^([A-Z]{3}|USDC)$'),
  settled_at   timestamptz NOT NULL,
  raw          jsonb NOT NULL,
  ingested_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, external_id)
);

CREATE TABLE runs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  window_from date NOT NULL,
  window_to   date NOT NULL,
  status      text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  counts      jsonb NOT NULL DEFAULT '{}',
  CHECK (window_from <= window_to)
);

-- A provider row matches at most once; a payout may have several rows (partials).
CREATE TABLE matches (
  provider_row_id bigint PRIMARY KEY REFERENCES provider_rows,
  payout_id       text NOT NULL REFERENCES payouts,
  run_id          bigint NOT NULL REFERENCES runs,
  rule            text NOT NULL CHECK (rule IN ('reference', 'amount_window', 'fee_tolerance', 'partial'))
);

-- No status column: an exception is open until an 'exception_resolved' event exists.
CREATE TABLE exceptions (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id          bigint NOT NULL REFERENCES runs,
  reason          text NOT NULL,
  payout_id       text REFERENCES payouts,
  provider_row_id bigint REFERENCES provider_rows,
  CHECK (payout_id IS NOT NULL OR provider_row_id IS NOT NULL),
  -- rerunning a window cannot open the same exception twice
  UNIQUE NULLS NOT DISTINCT (payout_id, provider_row_id, reason)
);

CREATE TABLE events (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at              timestamptz NOT NULL DEFAULT now(),
  type            text NOT NULL CHECK (type IN ('matched', 'exception_opened', 'exception_resolved')),
  run_id          bigint REFERENCES runs, -- null when resolved by hand
  exception_id    bigint REFERENCES exceptions,
  provider_row_id bigint REFERENCES matches,
  data            jsonb NOT NULL DEFAULT '{}',
  CHECK ((type = 'matched') = (provider_row_id IS NOT NULL)),
  CHECK ((type = 'matched') = (exception_id IS NULL))
);

CREATE UNIQUE INDEX one_resolution_per_exception
  ON events (exception_id) WHERE type = 'exception_resolved';

CREATE FUNCTION events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'events is append-only';
END $$;

CREATE TRIGGER events_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON events
  FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
