// Deterministic matching. A pure function of the data: no clock, no database, no run window.
import type { Currency } from './money.js';
import { FEE_TOLERANCE_MINOR, WINDOW_DAYS, type Source } from './rules.js';

export interface Payout { id: string; reference: string; amount: bigint; currency: string; rail: Source; createdAt: Date }
export interface Row {
  id: bigint; externalId: string; source: Source; reference: string | null;
  amount: bigint; currency: string; settledAt: Date;
}
export type Rule = 'reference' | 'amount_window' | 'fee_tolerance' | 'partial';
export interface Match { rowId: bigint; payoutId: string; rule: Rule }
export type Reason =
  | 'missing_at_provider' | 'provider_only' | 'amount_mismatch' | 'duplicate' | 'late_settlement'
  | 'ambiguous' | 'currency_mismatch' | 'wrong_rail';
export interface Exception { reason: Reason; payoutId: string | null; rowId: bigint | null }

const DAY = 86_400_000;

function inWindow(p: Payout, r: Row) {
  const elapsed = r.settledAt.getTime() - p.createdAt.getTime();
  return elapsed >= 0 && elapsed <= WINDOW_DAYS[r.source] * DAY;
}
/** Same money, same rail, in time: everything but the reference and the amount. */
const fits = (p: Payout, r: Row) => r.currency === p.currency && r.source === p.rail && inWindow(p, r);

const sum = (rows: Row[]) => rows.reduce((total, r) => total + r.amount, 0n);
const order = (a: Row, b: Row) =>
  a.settledAt.getTime() - b.settledAt.getTime() || (a.externalId < b.externalId ? -1 : 1);

/**
 * `made` are matches from earlier runs (permanent). `held` are rows once found ambiguous:
 * those wait for a person. Returns only new matches, and every exception that applies now.
 */
export function match(payouts: Payout[], allRows: Row[], made: Match[], held: Set<bigint>) {
  const rows = [...allRows].sort(order);
  const byReference = new Map(payouts.map((p) => [p.reference, p]));
  const referenced = new Set(rows.flatMap((r) => (r.reference === null ? [] : [r.reference])));
  const used = new Set(made.map((m) => m.rowId));
  const paid = new Set(made.map((m) => m.payoutId));
  const matches: Match[] = [];

  const take = (p: Payout, taken: Row[], rule: Rule) => {
    for (const r of taken) {
      matches.push({ rowId: r.id, payoutId: p.id, rule });
      used.add(r.id);
    }
    paid.add(p.id);
  };

  // by reference: exact amount, then fee tolerance, then parts that add up
  const eligible = new Map<string, Row[]>();
  for (const r of rows) {
    const p = r.reference === null ? undefined : byReference.get(r.reference);
    if (p && !used.has(r.id) && !paid.has(p.id) && fits(p, r)) {
      eligible.set(p.id, [...(eligible.get(p.id) ?? []), r]);
    }
  }
  for (const p of payouts) {
    const own = eligible.get(p.id);
    if (!own) continue;
    const addsUp = own.length > 1 && sum(own) === p.amount;
    const exact = own.find((r) => r.amount === p.amount);
    // a lone part can look like a fee shortfall, so parts that add up are checked first
    const short = addsUp ? undefined : own.find((r) => {
      const gap = p.amount - r.amount;
      return gap > 0n && gap <= FEE_TOLERANCE_MINOR[p.currency as Currency];
    });
    if (exact) take(p, [exact], 'reference');
    else if (short) take(p, [short], 'fee_tolerance');
    else if (addsUp) take(p, own, 'partial');
  }

  // no reference: amount, currency, rail and window, and only when the pairing is one to one.
  // All candidates are worked out before any is assigned.
  const open = payouts.filter((p) => !paid.has(p.id) && !referenced.has(p.reference));
  const candidates = new Map<bigint, Payout[]>();
  const claims = new Map<string, number>();
  for (const r of rows) {
    if (r.reference !== null || used.has(r.id)) continue; // held rows still compete
    const found = open.filter((p) => p.amount === r.amount && fits(p, r));
    if (!found.length) continue;
    candidates.set(r.id, found);
    for (const p of found) claims.set(p.id, (claims.get(p.id) ?? 0) + 1);
  }
  const ambiguous = new Set(held);
  for (const r of rows) {
    const found = candidates.get(r.id);
    if (!found) continue;
    if (!held.has(r.id) && found.length === 1 && claims.get(found[0]!.id) === 1) take(found[0]!, [r], 'amount_window');
    else ambiguous.add(r.id);
  }

  // whatever is left becomes an exception with a reason
  const paidAmounts = new Map<string, Set<bigint>>();
  const amountOf = new Map(rows.map((r) => [r.id, r.amount]));
  for (const m of [...made, ...matches]) {
    paidAmounts.set(m.payoutId, (paidAmounts.get(m.payoutId) ?? new Set()).add(amountOf.get(m.rowId)!));
  }
  const exceptions: Exception[] = [];
  const explained = new Set<string>();
  for (const r of rows) {
    if (used.has(r.id)) continue;
    const p = r.reference === null ? undefined : byReference.get(r.reference);
    if (!p) {
      exceptions.push({ reason: ambiguous.has(r.id) ? 'ambiguous' : 'provider_only', payoutId: null, rowId: r.id });
      continue;
    }
    let reason: Reason = 'amount_mismatch';
    if (paid.has(p.id)) {
      const repeat = r.currency === p.currency && (r.amount === p.amount || paidAmounts.get(p.id)!.has(r.amount));
      if (repeat) reason = 'duplicate';
    } else if (r.currency !== p.currency) reason = 'currency_mismatch';
    else if (r.source !== p.rail) reason = 'wrong_rail';
    else if (!inWindow(p, r)) reason = 'late_settlement';
    exceptions.push({ reason, payoutId: p.id, rowId: r.id });
    explained.add(p.id);
  }
  for (const p of payouts) {
    if (!paid.has(p.id) && !explained.has(p.id)) {
      exceptions.push({ reason: 'missing_at_provider', payoutId: p.id, rowId: null });
    }
  }
  return { matches, exceptions };
}
