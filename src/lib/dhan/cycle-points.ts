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
