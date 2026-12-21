// Money is a bigint count of minor units plus a currency. It never passes through a float.
export const EXPONENT = { USD: 2, EUR: 2, GBP: 2, USDC: 6 } as const;
export type Currency = keyof typeof EXPONENT;
export const CURRENCIES = Object.keys(EXPONENT) as [Currency, ...Currency[]];

const MAX_BIGINT = 9223372036854775807n; // largest value a Postgres bigint holds

export function parseAmount(text: string, currency: Currency): bigint {
  const places = EXPONENT[currency];
  const [, whole, fraction = ''] = /^(\d+)(?:\.(\d+))?$/.exec(text) ?? [];
  if (whole !== undefined && fraction.length <= places) {
    const minor = BigInt(whole + fraction.padEnd(places, '0'));
    if (minor <= MAX_BIGINT) return minor;
  }
  throw new Error(`invalid ${currency} amount: ${JSON.stringify(text)}`);
}

export function formatAmount(minor: bigint, currency: Currency): string {
  const places = EXPONENT[currency];
  const digits = minor.toString().padStart(places + 1, '0');
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`;
}
