import type { CSSProperties } from 'react';

const dollars = (n: number) => `$${n.toLocaleString('en-US')}`;

/**
 * The amount slider (the owner's decision of 13 Dec 2026): $50 steps from the smallest plan to the last step today's
 * limits allow. The amount chips above it pick an amount without dragging. With one stop, or no plan possible, it is
 * switched off, and the line under it (`describedBy`) says why. `note` sits beside the amount ("about 1.47 AAPLc").
 */
export function AmountSlider({ value, range, onChange, note, describedBy }: {
  value: number;
  range: { min: number; max: number; step: number } | null;
  onChange: (dollars: number) => void;
  note?: string | null;
  describedBy: string;
}) {
  const r = range ?? { min: value, max: value, step: 1 };
  const fill = r.max > r.min ? ((value - r.min) / (r.max - r.min)) * 100 : 100;
  return (
    <div className="slider">
      <p className="slider-now">
        <output htmlFor="amount" className="fig">{dollars(value)}</output>
        {note && <span>{note}</span>}
      </p>
      <label className="sr-only" htmlFor="amount">Amount in dollars</label>
      <input id="amount" type="range" min={r.min} max={r.max} step={r.step} value={value} disabled={r.max === r.min}
        aria-valuetext={dollars(value)} aria-describedby={describedBy} style={{ '--fill': `${fill}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))} />
      <p className="slider-ends fig" aria-hidden="true"><span>{dollars(r.min)}</span><span>{dollars(r.max)}</span></p>
    </div>
  );
}
