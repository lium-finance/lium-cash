import type { Point } from './prices';

export interface Geometry {
  line: string; // SVG path for the price line ('' when there are no points)
  area: string; // the line closed down to the bottom edge, for the soft fill
  baseY: number; // where the dashed baseline sits
  end: { x: number; y: number } | null; // the last point, for the end dot
}

export interface Frame {
  width: number;
  height: number;
  padTop?: number;
  padBottom?: number;
  padRight?: number; // room for the end dot
  x0?: number; // time at the left edge (defaults to the first point)
  x1?: number; // time at the right edge (defaults to the last point); 1D uses the session's 9:30 and 16:00
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Pure chart geometry for the sparkline and the plan chart. The vertical range always includes the baseline, so the
 * dashed line never falls off the canvas, and a flat or single-point series still has a usable range.
 */
export function chartGeometry(points: Point[], baseline: number, f: Frame): Geometry {
  const { width, height } = f;
  const top = f.padTop ?? 0;
  const bottom = f.padBottom ?? 0;
  const right = f.padRight ?? 0;
  const values = points.map((p) => p[1]).concat(baseline);
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi - lo < 1e-9) {
    const pad = Math.max(Math.abs(hi) * 0.005, 0.01);
    lo -= pad;
    hi += pad;
  }
  const x0 = f.x0 ?? points[0]?.[0] ?? 0;
  let x1 = f.x1 ?? points[points.length - 1]?.[0] ?? 1;
  if (x1 <= x0) x1 = x0 + 1;
  const plotW = Math.max(1, width - right);
  const plotH = Math.max(1, height - top - bottom);
  const X = (t: number) => r2(Math.min(1, Math.max(0, (t - x0) / (x1 - x0))) * plotW);
  const Y = (v: number) => r2(top + ((hi - v) / (hi - lo)) * plotH);
  const xy = points.map(([t, v]) => [X(t), Y(v)] as const);
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join(' ');
  const area = xy.length > 1 ? `${line} L${xy[xy.length - 1][0]} ${height} L${xy[0][0]} ${height} Z` : '';
  const last = xy[xy.length - 1];
  return { line, area, baseY: Y(baseline), end: last ? { x: last[0], y: last[1] } : null };
}
