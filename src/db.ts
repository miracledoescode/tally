import postgres from 'postgres';

export const DEFAULT_DATABASE_URL = 'postgres://tally@127.0.0.1:54329/tally';

export function connect(url = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL) {
  return postgres(url, {
    // bigint columns (money) come back as bigint, never as a float or string
    types: { bigint: postgres.BigInt },
    onnotice: () => {},
  });
}
