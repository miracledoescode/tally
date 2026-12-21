import { describe, expect, test } from 'vitest';
import { formatAmount, parseAmount } from '../src/money.js';

test('parses decimal strings straight to minor units', () => {
  expect(parseAmount('12.34', 'USD')).toBe(1234n);
  expect(parseAmount('12.3', 'EUR')).toBe(1230n);
  expect(parseAmount('12', 'GBP')).toBe(1200n);
  expect(parseAmount('0.000001', 'USDC')).toBe(1n);
  expect(parseAmount('90071992547409.93', 'USD')).toBe(9007199254740993n);
});

describe('rejects anything that is not a plain non-negative amount', () => {
  test.each(['-1.00', '+1', '1.234', '1e3', '1,000', ' 1', '1.', '.5', '', 'NaN', '0x10'])('%j', (text) => {
    expect(() => parseAmount(text, 'USD')).toThrow(/invalid USD amount/);
  });
});

test('rejects amounts too large for a database bigint', () => {
  expect(() => parseAmount('92233720368547758.08', 'USD')).toThrow(/invalid USD amount/);
});

test('formats minor units back exactly', () => {
  expect(formatAmount(1234n, 'USD')).toBe('12.34');
  expect(formatAmount(5n, 'USD')).toBe('0.05');
  expect(formatAmount(12500000n, 'USDC')).toBe('12.500000');
});
