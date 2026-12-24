# Tally

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)

A payout reconciler. It compares what you meant to pay with what banks, payment providers and a stablecoin rail say actually settled, matches what it can with fixed rules, and lists the rest with a reason.

All data is made up by a seeded generator. It is a learning project, not a production payments system.

## The problem

You record 114 payouts in your own ledger. Money then moves through three systems that each report back in their own way:

| Source | What it sends | Quirk |
|---|---|---|
| `bankA` | CSV statement | fees come out of the amount |
| `pspB` | signed JSON webhooks | the same event can arrive twice |
| `chainC` | JSON list of USDC transfers | identified by transaction hash |

Some payments never arrive, some arrive twice, late, short or in pieces. Reconciliation is finding out which.

## Run it

You need Node 22.13 or newer, pnpm and Docker.

```sh
docker compose up -d
pnpm install
pnpm db:migrate
pnpm gen --seed 42
pnpm recon ingest fixtures/seed-42
pnpm recon run --from 2026-01-01 --to 2026-01-31
pnpm recon report
pnpm recon exceptions
pnpm recon resolve 1 --as written_off --note "checked with the provider"
```

Seed 42 gives 128 provider rows: 104 match and 30 exceptions open, six each of missing, provider-only, amount mismatch, duplicate and late. `fixtures/seed-42/expected.json` lists every fault that was planted, and the tests check the run against it.

`pnpm test` needs the database container running.

## How matching works

The rules:

1. **Reference.** Same reference, currency and rail, inside the settlement window, exact amount.
2. **Amount and window.** For rows with no reference, and only when one row and one payout fit each other. A payout that has rows of its own is never given to a stray row.
3. **Fee tolerance.** Same reference, short by no more than 0.50. Skipped when several rows add up exactly, which makes it a partial.
4. **Partial.** Several rows with the same reference that add up exactly.

Settlement windows count from when the payout was created: bankA 3 days, pspB 2, chainC 1. A fee reported by the provider does not excuse a bigger shortfall.

Anything left becomes an exception: `missing_at_provider`, `provider_only`, `amount_mismatch`, `duplicate`, `late_settlement`, `ambiguous`, `currency_mismatch` or `wrong_rail`.

The run window (`--from`, `--to`, UTC dates) decides what is written and counted, not how things match. A payout belongs to the day it was created, a stray provider row to the day it settled.

## Invariants

- Money is a whole number of minor units plus a currency. No floating point in the money path.
- `events` is append-only. A database trigger rejects `UPDATE`, `DELETE` and `TRUNCATE`. An exception is open until an event says it is resolved.
- A bad file writes nothing. An unknown column, unknown currency or negative amount rejects the whole file.
- Running the same window again adds nothing.
- A webhook is checked (HMAC-SHA256, at most 5 minutes old) before it is parsed, and an event ID is stored once.
- Matching is ordinary deterministic code.

## Webhook

`pnpm webhook` listens on `127.0.0.1:8787` at `/webhooks/pspB`. Set `WEBHOOK_SECRET` (16 characters or more) in `.env`. Send `x-pspb-timestamp` (Unix seconds) and `x-pspb-signature`, the hex HMAC-SHA256 of `<timestamp>.<raw body>`.

`pnpm recon ingest` reads `pspB.json` as a file, so the walkthrough needs no secret.

## Limits

- An exception can be resolved once. There is no way to reopen one yet.
- Each run reads whole tables. Fine for thousands of rows, not for millions.
- Files are read into memory, and the CSV reader does not accept quoted fields.
- The local database has no password and listens only on your own machine. Do not deploy this setup as it is.

## Contributing

Open an issue before a large change. Write the failing test first, keep `pnpm test` and `pnpm lint` green, and never commit real financial or personal data, or any secret.

## License

[MIT](LICENSE)
