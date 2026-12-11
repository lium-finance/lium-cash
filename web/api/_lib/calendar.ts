import type { Address } from 'viem';
import { basketPaymentsToCome, type RawBasketPlan } from './basket-plans.js';
import { BRAND, cents, paymentsToCome, utc, type PlansDeps, type RawPlan, type Usdc } from './plans.js';

/**
 * The calendar feed behind GET /api/agent/calendar (iCalendar, RFC 5545): one event per payment still to come,
 * each with alerts 3 days and 1 day before. Calendar apps decide whether a subscribed feed may show alerts.
 */

const stamp = (sec: bigint | number) => new Date(Number(sec) * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const text = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** Folds a content line at 75 octets, as RFC 5545 section 3.1 asks. */
function fold(line: string): string {
  const out: string[] = [];
  let current = '';
  let size = 0;
  for (const ch of line) {
    const bytes = Buffer.byteLength(ch);
    if (size + bytes > (out.length === 0 ? 75 : 74)) {
      out.push(current);
      current = '';
      size = 0;
    }
    current += ch;
    size += bytes;
  }
  out.push(current);
  return out.join('\r\n ');
}

/** Basket plans, where BasketBook version 2 is set: their payments go in the same feed. */
export interface BasketDates {
  book: Address;
  usdc: Usdc;
  plans: RawBasketPlan[];
}

export function calendarFeed(plans: RawPlan[], usdc: Usdc, deps: Pick<PlansDeps, 'chainId' | 'planBook'>, origin: string, now: number, baskets?: BasketDates): string {
  // Every payment still to come, stock plans first. The UID is named after the contract, not the product, so a
  // rename never duplicates events in a subscribed calendar.
  const events = [
    ...plans.flatMap((p) =>
      paymentsToCome(p).map((c) => ({
        ...c, uid: `plan-${p.id}-${c.number}@${deps.planBook.toLowerCase()}`, url: `${origin}/plans/${p.id}`, name: `${p.symbol} plan`, periods: p.periods,
        amount: `$${cents(c.amount, usdc.decimals)}`, late: "the plan can be ended and the stock split at that day's price.",
      })),
    ),
    ...(baskets?.plans ?? []).flatMap((p) =>
      basketPaymentsToCome(p).map((c) => ({
        ...c, uid: `basket-${p.id}-${c.number}@${baskets!.book.toLowerCase()}`, url: `${origin}/plans/basket/${p.id}`, name: `${p.basketName} basket plan`, periods: p.periods,
        amount: `$${cents(c.amount, baskets!.usdc.decimals)}`, late: 'the plan can be stopped: you keep the tokens already paid for, and the unpaid tokens go to the funder.',
      })),
    ),
  ];
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//${BRAND}//Payments//EN`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${BRAND} payments`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT6H',
    'X-PUBLISHED-TTL:PT6H',
  ];
  for (const e of events) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${e.uid}.${deps.chainId}`,
      `DTSTAMP:${stamp(now)}`,
      `DTSTART:${stamp(e.due)}`,
      `DTEND:${stamp(e.due + 1800n)}`,
      `SUMMARY:${text(`${BRAND}: ${e.amount} due for your ${e.name} (payment ${e.number} of ${e.periods})`)}`,
      `DESCRIPTION:${text(`Pay at ${e.url}\nIf it is still unpaid after ${utc(e.lastDay)}, ${e.late}`)}`,
      `URL:${e.url}`,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${text(`${BRAND}: ${e.amount} for your ${e.name} is due in 3 days`)}`,
      'TRIGGER:-P3D',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${text(`${BRAND}: ${e.amount} for your ${e.name} is due tomorrow`)}`,
      'TRIGGER:-P1D',
      'END:VALARM',
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
