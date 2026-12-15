/** Chart labels of the cycle-speed v2 points (pure, shared by the chart and its tests). */
import type { CycleMarks } from "./cycles-api.ts";
import { clock, type Step } from "./circle-chart.ts";

export type CycleMark = CycleMarks["cycles"][number];

/** Strike of the lines on screen at time t (the last step at or before t). */
export function strikeAt(steps: Step[], t: number): number | null {
  let s: number | null = null;
  for (const st of steps) { if (st.t > t) break; s = st.strike; }
  return s;
}

const r2 = (v: number | null | undefined, d = 2) => (v == null ? "–" : v.toFixed(d));

/** Short angle label of a cycle at its peak: the total opening, e.g. "∠60°" (CE and PE angles from the cross, 1 ₹ = 1 min).
 *  Null without a confirmed peak or on older rows that carry no opening angle. */
export function angleLabel(c: CycleMark): string | null {
  const v = c.v5;
  if (!v || c.p23PeakTs == null || v.openAngleDeg == null) return null;
  return `∠${Math.round(v.openAngleDeg)}°`;
}

/** Full split of the opening angle: "∠ CE +32° · PE −28° = 60°" (CE/PE signed from the cross, total = |CE| + |PE|). */
export function angleSplit(c: CycleMark): string | null {
  const v = c.v5;
  if (!v || v.openAngleDeg == null || v.ceAngleDeg == null || v.peAngleDeg == null) return null;
  const sg = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x))}°`;
  return `∠ CE ${sg(v.ceAngleDeg)} · PE ${sg(v.peAngleDeg)} = ${Math.round(v.openAngleDeg)}°`;
}

/** Full details of a cycle's expansion (tap / hover). */
export function shapeTitle(c: CycleMark): string {
  const v = c.v5;
  const head = `cycle ${c.no ?? ""} · ${c.strike || ""} ${c.topKind} on top · max gap ₹${c.maxGap.toFixed(2)} (${c.maxGapPct.toFixed(1)}%)`;
  if (!v) return head;
  return [
    head,
    `peak ${c.p23PeakTs ? clock(c.p23PeakTs) : "–"} (confirmed ${c.p23Ts ? clock(c.p23Ts) : "–"}, θ ₹${r2(v.theta)}) · ${r2(c.tMaxSec ?? null, 0)} s from the cross`,
    angleSplit(c) ? `${angleSplit(c)} (from the cross, 1 ₹ = 1 min)` : "",
    `gap widening ₹${r2(v.gapRate)}/s`,
    `top leg ${r2(v.topSlope)} ₹/s (${r2(v.topSlopePctMin, 1)} %/min) · bottom leg ${r2(v.botSlope)} ₹/s (${r2(v.botSlopePctMin, 1)} %/min)`,
    `closing ₹${r2(v.closeRate)}/s (∠${r2(v.closeAngleDeg, 0)}°)`,
    v.entry3Ts ? `point 3 entry ${v.entry3Kind} ${clock(v.entry3Ts)} @ ${r2(v.entry3Px)} (fill ${r2(v.entry3Fill)})` : c.skipped ? `no entry: ${c.skipped}` : "",
    v.exit2Ts ? `point 2 exit ${v.exit2Kind} ${clock(v.exit2Ts)} @ ${r2(v.exit2Px)} · real ₹${r2(v.exit2PnlReal, 0)} · app ₹${r2(v.exit2PnlApp, 0)}` : "",
    "angle: horizontal right from the cross = 0°; each leg atan(Δ₹ / Δmin) at 1 ₹ = 1 min; total = |CE| + |PE|",
  ].filter(Boolean).join("\n");
}

/** v5 marks of each cycle in view: the cross (×, at the price where CE = PE), point 2 on the top leg and point 3 on the
 *  bottom leg at the peak, and the angle label there. Older rows without prices give none. */
export function v5Marks(cycles: CycleMark[], view: { t0: number; t1: number }, lineStrike?: (t: number) => number | null) {
  // A cycle keeps the strike it crossed on; once the ATM moves on, the plotted pair is another strike. Those marks are flagged (off = the cycle strike).
  const off = (strike: number, t: number) => { const s = lineStrike?.(t) ?? null; return strike > 0 && s != null && s !== strike ? strike : null; };
  const inView = (t: number) => t >= view.t0 && t <= view.t1;
  const crosses: { key: string; t: number; px: number; off: number | null; title: string }[] = [];
  const peaks: { key: string; t: number; top: number; bot: number; topKind: "CE" | "PE"; label: string | null; off: number | null; title: string }[] = [];
  for (const c of cycles) {
    const v = c.v5;
    if (!v) continue;
    if (inView(c.startTs) && v.crossPx > 0) crosses.push({ key: `${c.id}|x`, t: c.startTs, px: v.crossPx, off: off(c.strike, c.startTs), title: `cross (point 1) ${clock(c.startTs)} @ ${v.crossPx.toFixed(2)} · ${c.strike} · ${c.topKind} goes on top` });
    if (c.p23PeakTs != null && inView(c.p23PeakTs) && v.peakTopPx != null && v.peakBotPx != null)
      peaks.push({ key: `${c.id}|p`, t: c.p23PeakTs, top: v.peakTopPx, bot: v.peakBotPx, topKind: c.topKind, label: angleLabel(c), off: off(c.strike, c.p23PeakTs), title: shapeTitle(c) });
  }
  return { crosses, peaks };
}

/** Labels of the cycle-speed points: "1" at a cross, "2/3" at the confirmed max gap (its peak), "4/1" where one cycle's
 *  point 4 is the next one's point 1, "4" where a cycle ends without a new one at that moment. Exported for tests. */
export function cyclePoints(cycles: CycleMark[], view: { t0: number; t1: number }, lineStrike: (t: number) => number | null) {
  const out: { key: string; t: number; label: "1" | "2/3" | "4/1" | "4"; small: boolean; strikeNote: number | null; title: string }[] = [];
  const starts = new Set(cycles.map((c) => c.startTs));
  const ends = new Set(cycles.map((c) => c.p4Ts ?? (c.endReason === "point-4" || c.endReason === "circle" ? c.endTs : null)).filter((t): t is number => t != null));
  const note = (strike: number, t: number) => { const s = lineStrike(t); return strike > 0 && s != null && s !== strike ? strike : null; };
  const inView = (t: number) => t >= view.t0 && t <= view.t1;
  for (const c of cycles) {
    const head = `cycle ${c.no ?? ""} · ${c.strike || ""} ${c.topKind} on top · max gap ${c.maxGap.toFixed(2)} (${c.maxGapPct.toFixed(1)}%)${c.small ? " · small" : ""}${c.skipped ? ` · no entry at 1: ${c.skipped}` : ""}`;
    if (inView(c.startTs)) out.push({ key: `${c.id}|1`, t: c.startTs, label: ends.has(c.startTs) ? "4/1" : "1", small: c.small, strikeNote: note(c.strike, c.startTs), title: `${ends.has(c.startTs) ? "4/1" : "1"} ${clock(c.startTs)} · ${head}` });
    const peak = c.p23PeakTs ?? null;
    if (peak != null && inView(peak)) out.push({ key: `${c.id}|23`, t: peak, label: "2/3", small: c.small, strikeNote: note(c.strike, peak), title: `2/3 ${clock(peak)} (confirmed ${c.p23Ts ? clock(c.p23Ts) : "?"}) · gap ${(c.p23Gap ?? c.maxGap).toFixed(2)} · ${head}` });
    const p4 = c.p4Ts ?? (c.endReason === "point-4" ? c.endTs : null);
    if (p4 != null && !starts.has(p4) && inView(p4)) out.push({ key: `${c.id}|4`, t: p4, label: "4", small: c.small, strikeNote: note(c.strike, p4), title: `4 ${clock(p4)} · ${head}` });
  }
  return out.sort((a, b) => a.t - b.t);
}
