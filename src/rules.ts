import type { Currency } from './money.js';

export type Source = 'bankA' | 'pspB' | 'chainC';

/** A payment must settle within this many days of the payout being created. */
export const WINDOW_DAYS: Record<Source, number> = { bankA: 3, pspB: 2, chainC: 1 };

/** Largest shortfall still accepted as a fee, in minor units (0.50 of the currency). */
export const FEE_TOLERANCE_MINOR: Record<Currency, bigint> = { USD: 50n, EUR: 50n, GBP: 50n, USDC: 500_000n };

export const RAIL_CURRENCIES: Record<Source, Currency[]> = {
  bankA: ['USD', 'EUR'],
  pspB: ['USD', 'EUR', 'GBP'],
  chainC: ['USDC'],
};
