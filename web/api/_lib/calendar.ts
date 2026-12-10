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

export function calendarFeed(plans: RawPlan[], usdc: Usdc, deps: Pick<PlansDeps, 'chainId' | 'planBook'>, origin: string, now: number): string {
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
  for (const p of plans) {
    for (const c of paymentsToCome(p)) {
      const amount = `$${cents(c.amount, usdc.decimals)}`;
      const url = `${origin}/plans/${p.id}`;
      lines.push(
        'BEGIN:VEVENT',
        // Named after the contract, not the product, so a rename never duplicates events in a subscribed calendar.
        `UID:plan-${p.id}-${c.number}@${deps.planBook.toLowerCase()}.${deps.chainId}`,
        `DTSTAMP:${stamp(now)}`,
        `DTSTART:${stamp(c.due)}`,
        `DTEND:${stamp(c.due + 1800n)}`,
        `SUMMARY:${text(`${BRAND}: ${amount} due for your ${p.symbol} plan (payment ${c.number} of ${p.periods})`)}`,
        `DESCRIPTION:${text(`Pay at ${url}\nIf it is still unpaid after ${utc(c.lastDay)}, the plan can be ended and the stock split at that day's price.`)}`,
        `URL:${url}`,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${text(`${BRAND}: ${amount} for your ${p.symbol} plan is due in 3 days`)}`,
        'TRIGGER:-P3D',
        'END:VALARM',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${text(`${BRAND}: ${amount} for your ${p.symbol} plan is due tomorrow`)}`,
        'TRIGGER:-P1D',
        'END:VALARM',
        'END:VEVENT',
      );
    }
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
