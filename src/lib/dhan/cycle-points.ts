/** Chart labels of the cycle-speed v2 points (pure, shared by the chart and its tests). */
import type { CycleMarks } from "./cycles-api.ts";
import type { SubPeak } from "./cycle-v5.ts";
import { clock, type Step } from "./circle-chart.ts";

export type CycleMark = CycleMarks["cycles"][number];

/** Strike of the lines on screen at time t (the last step at or before t). */
export function strikeAt(steps: Step[], t: number): number | null {
  let s: number | null = null;
  for (const st of steps) { if (st.t > t) break; s = st.strike; }
  return s;
}

const r2 = (v: number | null | undefined, d = 2) => (v == null ? "–" : v.toFixed(d));

/** Short angle label of a cycle at its peak: the total opening, e.g. "∠60°" (CE and PE angles from the cross; NIFTY ₹30 = 1 min, stocks ₹1 = 1 min).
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
    angleSplit(c) ? `${angleSplit(c)} (from the cross)` : "",
    `gap widening ₹${r2(v.gapRate)}/s`,
    `top leg ${r2(v.topSlope)} ₹/s (${r2(v.topSlopePctMin, 1)} %/min) · bottom leg ${r2(v.botSlope)} ₹/s (${r2(v.botSlopePctMin, 1)} %/min)`,
    `closing ₹${r2(v.closeRate)}/s (∠${r2(v.closeAngleDeg, 0)}°)`,
    v.entry3Ts ? `point 3 entry ${v.entry3Kind} ${clock(v.entry3Ts)} @ ${r2(v.entry3Px)} (fill ${r2(v.entry3Fill)})` : c.skipped ? `no entry: ${c.skipped}` : "",
    v.exit2Ts ? `point 2 exit ${v.exit2Strike && v.exit2Strike !== c.strike ? v.exit2Strike + " " : ""}${v.exit2Kind} ${clock(v.exit2Ts)} @ ${r2(v.exit2Px)} · paper after costs ₹${r2(v.exit2PnlReal, 0)}` : "",
    v.bounceWeight != null ? `live volume force: ${v.volLabel ?? "Live"} · force ${r2(v.volForce, 1)} · weight ${Math.round(v.bounceWeight * 100)}% · pred bounce ₹${r2(v.predBouncePx)}` : "",
    "angle: horizontal right from the cross = 0°; each leg atan((Δ₹ / scale) / Δmin), scale NIFTY ₹30 = 1 min, stocks ₹1 = 1 min; total = |CE| + |PE|",
  ].filter(Boolean).join("\n");
}

export type TradeMark = CycleMarks["trades"][number];
type Pt = { t: number; v: number };

/** Value of a drawn line nearest to t (within maxMs), or null: the segments are each sorted by time. */
export function nearestOnSegs(segs: readonly (readonly Pt[])[], t: number, maxMs = 90_000): number | null {
  let best: Pt | null = null;
  for (const seg of segs) {
    if (!seg.length || seg[0]!.t - maxMs > t || seg[seg.length - 1]!.t + maxMs < t) continue;
    let lo = 0, hi = seg.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (seg[mid]!.t < t) lo = mid + 1; else hi = mid; }
    for (const i of [lo - 1, lo]) { const p = seg[i]; if (p && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p; }
  }
  return best && Math.abs(best.t - t) <= maxMs ? best.v : null;
}

export type PeakDetail = {
  cycleId: string;
  cycleNo: number | null;
  strike: number;
  topKind: "CE" | "PE";
  botKind: "CE" | "PE";
  peakTs: number;
  confirmTs: number | null;
  topPx: number;
  botPx: number;
  maxGap: number;
  maxGapPct: number;
  openAngleDeg: number | null;
  angleSplitText: string | null;
  entry3: { kind: string; ts: number; px: number; fill: number | null } | null;
  exit2: { kind: string; strike: number; otherStrike: boolean; ts: number; px: number; fill: number | null; pnlReal: number | null; pnlApp: number | null } | null;
  subPeaks: SubPeak[];
  adds: { label: string; ts: number; ltp: number; fill: number }[];
  skipped: string | null;
  volForce: number | null;
  bounceWeight: number | null;
  predBouncePx: number | null;
  volLabel: string | null;
};

export type V5Act = { key: string; cycleId?: string; t: number; y: number; kind: "CE" | "PE"; up: boolean; tag: string; point: string; title: string };

/** v5 marks of each cycle in view, always ON the drawn lines:
 *  - the cross (point 1) where CE and PE really met (crossTs / crossPx; older rows: the cycle start);
 *  - point 2 (top leg) and point 3 (bottom leg) at the confirmed peak, with the angle label there;
 *  - ▲ "3 in" on the point 3 of the cycle whose peak bought the bottom leg, and ▼ "2 out" on the point 2 of the cycle whose
 *    peak sold the held leg (the same moment as that cycle's 3 in). The fill time and price are in the title only.
 *  A cycle that keeps running on another strike than the plotted pair (after an ATM change) is anchored in time on the
 *  plotted lines; its strike is named in the title, never drawn as a far-away mark. Other exits (15:15 flat, a stop) sit on
 *  the line of their kind at the exit time. */
export function v5Marks(
  cycles: CycleMark[], view: { t0: number; t1: number },
  opts: { lineStrike?: (t: number) => number | null; lineAt?: (kind: "CE" | "PE", t: number) => number | null; trades?: TradeMark[]; strikeFilter?: number | null } = {},
) {
  const { lineStrike, lineAt, strikeFilter } = opts;
  const filteredCycles = strikeFilter != null ? cycles.filter((c) => c.strike === strikeFilter) : cycles;
  const allTrades = opts.trades ?? [];
  const trades = strikeFilter != null ? allTrades.filter((tr) => tr.strike === strikeFilter) : allTrades;
  const off = (strike: number, t: number) => { const s = lineStrike?.(t) ?? null; return strike > 0 && s != null && s !== strike ? strike : null; };
  const inView = (t: number) => t >= view.t0 && t <= view.t1;
  const crosses: { key: string; t: number; px: number; off: number | null; title: string }[] = [];
  const peaks: { key: string; cycleId: string; t: number; top: number; bot: number; topKind: "CE" | "PE"; label: string | null; off: number | null; title: string; detail: PeakDetail }[] = [];
  const subPeaksOut: { key: string; cycleId: string; t: number; top: number; bot: number; topKind: "CE" | "PE"; label2: string; label3: string; gap: number; title: string }[] = [];
  const acts: V5Act[] = [];
  const usedExit = new Set<string>(), usedEntry = new Set<string>();
  const strikeNote = (strike: number, t: number) => { const s = lineStrike?.(t); return s != null && strike > 0 && s !== strike ? " · runs on " + strike + " (the chart shows " + s + ")" : ""; };
  for (const c of filteredCycles) {
    const v = c.v5;
    if (!v) continue;
    const ct = v.crossTs ?? c.startTs;
    if (inView(ct) && v.crossPx > 0) {
      const o = off(c.strike, ct);
      const ce = o != null ? lineAt?.("CE", ct) ?? null : null, pe = o != null ? lineAt?.("PE", ct) ?? null : null;
      const px = o == null ? v.crossPx : ce != null && pe != null ? (ce + pe) / 2 : null;
      if (px != null) crosses.push({ key: c.id + "|x", t: ct, px, off: o, title: "cross (point 1) " + clock(ct) + " @ " + v.crossPx.toFixed(2) + " · " + c.strike + " · " + c.topKind + " goes on top" + strikeNote(c.strike, ct) });
    }
    const t = c.p23PeakTs;
    if (t == null || !inView(t) || v.peakTopPx == null || v.peakBotPx == null) continue;
    const botKind: "CE" | "PE" = c.topKind === "CE" ? "PE" : "CE";
    const o = off(c.strike, t);
    const top = o == null ? v.peakTopPx : lineAt?.(c.topKind, t) ?? null;
    const bot = o == null ? v.peakBotPx : lineAt?.(botKind, t) ?? null;
    if (top == null || bot == null) continue;
    const trExit2All = v.exit2Ts != null ? allTrades.find((x) => x.exitTs === v.exit2Ts && x.exitPoint === "2") : undefined;
    const trExit2 = trExit2All && (strikeFilter == null || trExit2All.strike === strikeFilter) ? trExit2All : undefined;
    const exitStrike = v.exit2Strike ?? trExit2All?.strike ?? c.strike;
    const otherStrikeExit = exitStrike > 0 && c.strike > 0 && exitStrike !== c.strike;
    const trEntry3 = v.entry3Ts != null ? trades.find((x) => x.entryTs === v.entry3Ts && x.entryPoint === "3") : undefined;
    let parsedSub: SubPeak[] = [];
    if (v.subPeaksJson) {
      try { parsedSub = JSON.parse(v.subPeaksJson) as SubPeak[]; } catch { parsedSub = []; }
    }
    const adds = (trEntry3?.adds ?? []).map((a) => ({ label: a.label, ts: a.ts, ltp: a.ltp, fill: a.fill }));
    const detail: PeakDetail = {
      cycleId: c.id,
      cycleNo: c.no,
      strike: c.strike,
      topKind: c.topKind,
      botKind,
      peakTs: t,
      confirmTs: c.p23Ts,
      topPx: v.peakTopPx,
      botPx: v.peakBotPx,
      maxGap: c.p23Gap ?? c.maxGap,
      maxGapPct: c.maxGapPct,
      openAngleDeg: v.openAngleDeg ?? null,
      angleSplitText: angleSplit(c),
      entry3: v.entry3Ts != null ? { kind: trEntry3?.kind ?? v.entry3Kind ?? botKind, ts: v.entry3Ts, px: trEntry3?.entryLtp ?? v.entry3Px ?? v.peakBotPx, fill: trEntry3?.entryFill ?? v.entry3Fill ?? null } : null,
      exit2: v.exit2Ts != null ? { kind: trExit2All?.kind ?? v.exit2Kind ?? c.topKind, strike: exitStrike, otherStrike: otherStrikeExit, ts: v.exit2Ts, px: trExit2All?.exitLtp ?? v.exit2Px ?? v.peakTopPx, fill: trExit2All?.exitFill ?? v.exit2Fill ?? null, pnlReal: v.exit2PnlReal ?? trExit2All?.pnlReal ?? null, pnlApp: v.exit2PnlApp ?? trExit2All?.pnlApp ?? null } : null,
      subPeaks: parsedSub,
      adds,
      skipped: c.skipped,
      volForce: v.volForce ?? null,
      bounceWeight: v.bounceWeight ?? null,
      predBouncePx: v.predBouncePx ?? null,
      volLabel: v.volLabel ?? null,
    };
    peaks.push({ key: c.id + "|p", cycleId: c.id, t, top, bot, topKind: c.topKind, label: angleLabel(c), off: o, title: shapeTitle(c) + strikeNote(c.strike, t), detail });
    for (const sp of parsedSub) {
      if (!inView(sp.peakTs)) continue;
      subPeaksOut.push({
        key: `${c.id}|sp|${sp.index}`, cycleId: c.id, t: sp.peakTs, top: sp.topPx, bot: sp.botPx,
        topKind: c.topKind, label2: sp.label2, label3: sp.label3, gap: sp.gap,
        title: `${sp.label2}/${sp.label3}: gap ₹${sp.gap.toFixed(2)} · peak ${clock(sp.peakTs)} · conf ${clock(sp.confTs)}${sp.addDone && sp.fillPx != null ? ` · +1 lot @ ₹${sp.fillPx.toFixed(2)}` : ""}`,
      });
    }
    if (v.exit2Ts != null && !otherStrikeExit) {
      if (trExit2) usedExit.add(trExit2.id);
      const k = (trExit2?.kind ?? v.exit2Kind ?? c.topKind) as "CE" | "PE";
      const fill = trExit2?.exitFill ?? v.exit2Fill;
      acts.push({ key: c.id + "|o", cycleId: c.id, t, y: top, kind: k, up: false, tag: "2 out", point: "2",
        title: "2 out: sell " + k + " " + exitStrike + " · fill " + clock(v.exit2Ts) + " @ " + r2(fill) + " (LTP " + r2(trExit2?.exitLtp ?? v.exit2Px) + ")" + (v.exit2PnlReal != null ? " · paper after costs ₹" + v.exit2PnlReal.toFixed(0) : "") + strikeNote(exitStrike, t) });
    }
    if (v.entry3Ts != null) {
      const tr = trades.find((x) => x.entryTs === v.entry3Ts && x.entryPoint === "3");
      if (tr) usedEntry.add(tr.id);
      const k = (tr?.kind ?? v.entry3Kind ?? botKind) as "CE" | "PE";
      acts.push({ key: c.id + "|i", cycleId: c.id, t, y: bot, kind: k, up: true, tag: "3 in", point: "3",
        title: "3 in: buy " + k + " " + (tr?.strike ?? c.strike) + " · fill " + clock(v.entry3Ts) + " @ " + r2(tr?.entryFill ?? v.entry3Fill) + " (LTP " + r2(tr?.entryLtp ?? v.entry3Px) + ")" + strikeNote(tr?.strike ?? c.strike, t) });
    }
  }
  // trades with no cycle mark (15:15 flat, a stop, or an older row): on the line of their kind at that moment
  for (const tr of trades) {
    if (!usedEntry.has(tr.id) && inView(tr.entryTs)) {
      const y = lineAt?.(tr.kind, tr.entryTs) ?? (off(tr.strike, tr.entryTs) == null ? tr.entryLtp : null);
      if (y != null) acts.push({ key: tr.id + "|i", t: tr.entryTs, y, kind: tr.kind, up: true, tag: (tr.entryPoint ?? "3") + " in", point: tr.entryPoint ?? "3", title: "buy " + tr.kind + " " + tr.strike + " · fill " + clock(tr.entryTs) + " @ " + r2(tr.entryFill) + strikeNote(tr.strike, tr.entryTs) });
    }
    if (!usedExit.has(tr.id) && tr.exitTs != null && inView(tr.exitTs)) {
      const y = lineAt?.(tr.kind, tr.exitTs) ?? (off(tr.strike, tr.exitTs) == null ? tr.exitLtp : null);
      const tag = tr.exitPoint === "flat" ? "flat" : tr.exitPoint === "stop" ? "stop" : (tr.exitPoint ?? "2") + " out";
      if (y != null) acts.push({ key: tr.id + "|o", t: tr.exitTs, y, kind: tr.kind, up: false, tag, point: tr.exitPoint ?? "2", title: "sell " + tr.kind + " " + tr.strike + " · fill " + clock(tr.exitTs) + " @ " + r2(tr.exitFill) + " (" + (tr.exitWhy ?? "") + ") · paper after costs ₹" + (tr.pnlReal?.toFixed(0) ?? "–") + strikeNote(tr.strike, tr.exitTs) });
    }
  }
  return { crosses, peaks, subPeaks: subPeaksOut, acts };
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
