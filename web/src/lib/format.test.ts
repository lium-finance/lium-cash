import { describe, expect, it } from 'vitest';
import { date, dateTime } from './format';

// 16 Jan 2027, 16:15 UTC: the first due time of the first plan on Base.
const DUE = Date.UTC(2027, 0, 16, 16, 15) / 1000;

describe('dateTime: the reader\'s own time first, then UTC', () => {
  it('a reader in Singapore sees the next day, with UTC and its day after it', () => {
    expect(dateTime(DUE, 'Asia/Singapore')).toBe('17 Jan 2027, 00:15 GMT+8 (16 Jan, 16:15 UTC)');
  });
  it('a reader on the same day as UTC sees UTC without its day', () => {
    expect(dateTime(DUE, 'Europe/Berlin')).toBe('16 Jan 2027, 17:15 CET (16:15 UTC)');
    expect(dateTime(DUE, 'America/New_York')).toBe('16 Jan 2027, 11:15 GMT-5 (16:15 UTC)');
  });
  it('a reader whose clock is UTC sees the time once', () => {
    expect(dateTime(DUE, 'UTC')).toBe('16 Jan 2027, 16:15 UTC');
    expect(dateTime(DUE, 'Europe/London')).toBe('16 Jan 2027, 16:15 UTC');
  });
  it('London in summer is an hour ahead of UTC and says so', () => {
    expect(dateTime(Date.UTC(2027, 6, 16, 16, 15) / 1000, 'Europe/London')).toBe('16 Jul 2027, 17:15 BST (16:15 UTC)');
  });
  it('takes seconds as a bigint, as the contract gives them', () => {
    expect(dateTime(BigInt(DUE), 'UTC')).toBe('16 Jan 2027, 16:15 UTC');
  });
});

describe('date: the day on the reader\'s own calendar', () => {
  it('is the day the payment falls on where the reader is', () => {
    expect(date(DUE, 'Asia/Singapore')).toBe('17 Jan 2027');
    expect(date(DUE, 'America/New_York')).toBe('16 Jan 2027');
    expect(date(DUE, 'UTC')).toBe('16 Jan 2027');
  });
  it('agrees with dateTime about the day', () => {
    for (const zone of ['Asia/Singapore', 'Australia/Sydney', 'America/Los_Angeles', 'UTC']) {
      expect(dateTime(DUE, zone).startsWith(date(DUE, zone))).toBe(true);
    }
  });
});
