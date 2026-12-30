/**
 * Cycle log: one record per cross-to-cross cycle of an instrument (v2 "diamond": point 1 -> 2/3 -> 4/1). DATA ONLY:
 * this file never changes a trading rule. It watches a CycleEngine (cycle-speed.ts, whose cycle IS engine.cyc) and
 * writes down what happened inside each cycle, so the strategy can learn from it later.
 *
 *   P1        = the cross that starts the cycle (start_ts); P2/3 = the confirmed max gap (peak time and the
 *               confirmation time); P4 = the next cross on the same pair (end_ts)
 *   gap       = top leg − bottom leg of the cycle's own pair; ₹ per share
 *   gap %     = max gap as % of the average of the CE and PE premium at the moment of the max
 *   gap speed = (max gap − gap at the cross) / seconds from the cross to the max, ₹ per second
 *   small     = the engine's rule: lasted < 180 s AND max gap % < the small floor (0.5 × median history)
 *   prev gap  = the previous cycle's max gap % and duration; pctile = this max gap's percentile in the history
 */
import { CYCLE_TUNE, RULE_VER, costPerShare, smallFloorPct, type Cycle, type CycleTrade, type DayProfile, type LegQuote, type Obs } from "./cycle-speed.ts";
import type { CycleShape, V5Info } from "./cycle-v5.ts";

/** What the tracker reads from an engine (CycleEngine v3/v4 or V5Engine). */
export type EngineLike = { symbol: string; lot: number; cyc: Cycle | null; strikeCycles?: ReadonlyMap<number, Cycle>; trades: CycleTrade[]; hist: number[]; profile: DayProfile; ruleVer?: string };
type AnyCycle = Cycle & { shape?: CycleShape; v5?: V5Info };

export type CycleEvent = {
  tradeId: string;
  leg: "A" | "B";
  kind: "CE" | "PE";
  strike: number;
  entryTs: number;
  entryPx: number;
  exitTs: number | null;
  exitPx: number | null;
  exitWhy: string | null;
  /** Point tags: entry '1' or '3', exit '2', '4' or 'flat'. */
  entryPoint?: string | null;
  exitPoint?: string | null;
  /** Seconds held (to the exit, or to now / the cycle's end while open). */
  holdSec: number;
  pnlReal: number | null;
};

export type CycleRec = {
  /** cycle|SYMBOL|startTs */
  id: string;
  symbol: string;
  day: string;
  expiry: string;
  startTs: number;
  endTs: number | null;
  status: "open" | "closed";
  /** point-4 = the next cross on the cycle's pair; session-end; day-roll. */
  endReason: string | null;
  durationSec: number;
  strike: number;
  topKind: "CE" | "PE";
  gap0: number;
  maxGap: number;
  maxGapPct: number;
  /** Seconds from the cross to the max gap. */
  tMaxSec: number;
  /** ₹ per second, cross to max gap. */
  gapSpeed: number;
  /** Max gap in round-trip costs. */
  maxGapCost: number;
  small: boolean;
  /** The engine's skip reason for the point-1 entry (null: entered, or nothing to skip). */
  skipped: string | null;
  skippedSmall: boolean;
  decided: boolean;
  dte: number | null;
  dayType: string | null;
  events: CycleEvent[];
  nEntries: number;
  nExits: number;
  holdSec: number;
  /** v2 points. p23Ts = when 2/3 was confirmed, p23PeakTs = the peak itself, p23Gap = the gap at the peak. */
  p23Ts?: number | null;
  p23PeakTs?: number | null;
  p23Gap?: number | null;
  p4Ts?: number | null;
  prevGapPct?: number | null;
  prevDurSec?: number | null;
  gapPctile?: number | null;
  ruleVer?: string | null;
  /** v5 (null on older rules): prices at the cross and at the peak, the angle of expansion and the point 3 / point 2 actions. */
  v5?: CycleV5 | null;
};

/** Per cycle v5 record: shape (angle of expansion, information only) and the paper actions taken in this cycle. */
export type CycleV5 = {
  crossPx: number; peakTopPx: number | null; peakBotPx: number | null;
  topSlope: number | null; botSlope: number | null; topSlopePctMin: number | null; botSlopePctMin: number | null;
  gapRate: number | null; riseAngleDeg: number | null; closeRate: number | null; closeAngleDeg: number | null; theta: number | null;
  ceAngleDeg: number | null; peAngleDeg: number | null; openAngleDeg: number | null;
  /** Where CE and PE really met before the cycle started (null on older rows: use the cycle start). */
  crossTs: number | null;
  entry3Ts: number | null; entry3Kind: string | null; entry3Px: number | null; entry3Fill: number | null;
  exit2Ts: number | null; exit2Kind: string | null; exit2Px: number | null; exit2Fill: number | null; exit2PnlReal: number | null; exit2PnlApp: number | null;
  /** Live causal Volume-as-Force bounce & weight metrics at 2/3 confirmation (null when volume is absent). */
  volForce?: number | null; bounceWeight?: number | null; predBouncePx?: number | null; volLabel?: string | null;
  /** Strike of the exited trade on point 2 (prevents cross-strike label confusion). */
  exit2Strike?: number | null;
  /** JSON-encoded 2.1/3.1 sub-peaks confirmed inside this cycle. */
  subPeaksJson?: string | null;
  /** 1 = primary ATM / traded cycle (shown on Cycles page stats), 0 = non-ATM monitored strike cycle (chart picker only), null = legacy row (treated as 1). */
  isAtm?: number | null;
};

export function v5Of(cy: AnyCycle, isAtm = 1): CycleV5 | null {
  if (!cy.shape || !cy.v5) return null;
  const s = cy.shape, v = cy.v5;
  return {
    crossPx: s.crossPx ?? s.mid0, crossTs: s.crossTs ?? null, peakTopPx: cy.p23Ts != null ? s.p23Top : null, peakBotPx: cy.p23Ts != null ? s.p23Bot : null,
    topSlope: s.topSlope, botSlope: s.botSlope, topSlopePctMin: s.topSlopePctMin, botSlopePctMin: s.botSlopePctMin,
    gapRate: s.gapRate, riseAngleDeg: s.riseAngleDeg, closeRate: s.closeRate, closeAngleDeg: s.closeAngleDeg, theta: v.theta,
    ceAngleDeg: s.ceAngleDeg, peAngleDeg: s.peAngleDeg, openAngleDeg: s.openAngleDeg,
    entry3Ts: v.entry?.ts ?? null, entry3Kind: v.entry?.kind ?? null, entry3Px: v.entry?.ltp ?? null, entry3Fill: v.entry?.fill ?? null,
    exit2Ts: v.exit?.ts ?? null, exit2Kind: v.exit?.kind ?? null, exit2Px: v.exit?.ltp ?? null, exit2Fill: v.exit?.fill ?? null,
    exit2PnlReal: v.exit?.pnlReal ?? null, exit2PnlApp: v.exit?.pnlApp ?? null,
    volForce: s.volForce ?? null, bounceWeight: s.bounceWeight ?? null, predBouncePx: s.predBouncePx ?? null, volLabel: s.volLabel ?? null,
    exit2Strike: v.exit?.strike ?? null,
    subPeaksJson: v.subPeaks && v.subPeaks.length > 0 ? JSON.stringify(v.subPeaks) : null,
    isAtm,
  };
}

/** cycle_log v5 columns and their CycleV5 field, in insert order (after the 35 older columns). */
export const V5_COLS: [string, keyof CycleV5][] = [
  ["cross_px", "crossPx"], ["peak_top_px", "peakTopPx"], ["peak_bot_px", "peakBotPx"],
  ["top_slope", "topSlope"], ["bot_slope", "botSlope"], ["top_slope_pct_min", "topSlopePctMin"], ["bot_slope_pct_min", "botSlopePctMin"],
  ["gap_rate", "gapRate"], ["rise_angle_deg", "riseAngleDeg"], ["close_rate", "closeRate"], ["close_angle_deg", "closeAngleDeg"], ["theta", "theta"],
  ["entry3_ts", "entry3Ts"], ["entry3_kind", "entry3Kind"], ["entry3_px", "entry3Px"], ["entry3_fill", "entry3Fill"],
  ["exit2_ts", "exit2Ts"], ["exit2_kind", "exit2Kind"], ["exit2_px", "exit2Px"], ["exit2_fill", "exit2Fill"], ["exit2_pnl_real", "exit2PnlReal"], ["exit2_pnl_app", "exit2PnlApp"],
  // opening angle (information only; NIFTY ₹30 = 1 min, stocks ₹1 = 1 min): CE and PE from the cross to the peak, and the total opening
  ["ce_angle_deg", "ceAngleDeg"], ["pe_angle_deg", "peAngleDeg"], ["open_angle_deg", "openAngleDeg"],
  // the point where CE and PE really met (the separation band starts the cycle a little later)
  ["cross_ts", "crossTs"],
  // live causal volume-force & bounce weight at 2/3 confirmation (null when volume is absent)
  ["vol_force", "volForce"], ["bounce_weight", "bounceWeight"], ["pred_bounce_px", "predBouncePx"], ["vol_label", "volLabel"],
  ["exit2_strike", "exit2Strike"], ["sub_peaks_json", "subPeaksJson"], ["is_atm", "isAtm"],
];
/** The v5 columns of a DB row (null when the row has none: an older rule). */
export function v5FromRow(r: Record<string, unknown>): CycleV5 | null {
  if (r.cross_px == null && r.rise_angle_deg == null && r.entry3_ts == null && r.exit2_ts == null) return null;
  const out: Record<string, number | string | null> = {};
  for (const [c, k] of V5_COLS) {
    const v = r[c];
    out[k] = v == null ? null : c.endsWith("_kind") || c.endsWith("_label") || c.endsWith("_json") ? String(v) : Number(v);
  }
  return out as unknown as CycleV5;
}

/** SQL type of each v5 column (schema in nifty-db.server.ts must match). */
export function v5ColType(col: string): string {
  return col.endsWith("_kind") || col.endsWith("_label") || col.endsWith("_json") ? "text" : col.endsWith("_ts") ? "bigint" : "double precision";
}

type Cur = {
  ref: AnyCycle;
  startTs: number; strike: number; topKind: "CE" | "PE";
  lastMid: number;
  sig: string;
  multiStrike: boolean;
  isAtm: boolean;
};

const SESSION_END_MIN = 15 * 60 + 30;

/** The engine's small rule: short AND shallow against the floor (% of premium). */
export function isSmall(durSec: number, maxGapPct: number, floorPct: number): boolean {
  return durSec < CYCLE_TUNE.memMinDurSec && maxGapPct < floorPct;
}

export function eventOf(t: CycleTrade, now: number): CycleEvent {
  const end = t.exitTs ?? now;
  return {
    tradeId: t.id, leg: t.leg, kind: t.kind, strike: t.strike,
    entryTs: t.entryTs, entryPx: t.entryFill, exitTs: t.exitTs ?? null, exitPx: t.exitFill ?? null, exitWhy: t.exitWhy ?? null,
    entryPoint: t.entryPoint ?? null, exitPoint: t.exitPoint ?? null,
    holdSec: Math.max(0, (end - t.entryTs) / 1000), pnlReal: t.pnlReal ?? null,
  };
}

/** Observes one instrument's engine once per step (call it right after engine.step). Never changes the engine. */
export class CycleTracker {
  readonly symbol: string;
  readonly lot: number;
  /** Active tracked cycles keyed by strike (0 in single-pair mode, strike > 0 in multi-strike mode). */
  private curs = new Map<number, Cur>();
  /** Engine cycles that ended by the clock (session end / day roll): not started again. */
  private ended = new WeakSet<object>();
  constructor(symbol: string, lot: number) { this.symbol = symbol; this.lot = lot; }

  /** Returns the records that changed on this step (finished cycles, and/or running ones). */
  observe(eng: EngineLike, o: Obs, priceOf: (id: string) => LegQuote | undefined, ctx: { day: string; expiry: string }): CycleRec[] {
    const out: CycleRec[] = [];
    const hasMulti = !!eng.strikeCycles && eng.strikeCycles.size > 0;
    if (hasMulti) {
      const keys = new Set<number>([...this.curs.keys(), ...eng.strikeCycles!.keys()]);
      for (const key of keys) {
        if (key === 0) continue;
        const cy = eng.strikeCycles!.get(key) ?? null;
        this.observeOne(key, cy, true, eng, o, priceOf, ctx, out);
      }
      // If a legacy single-pair slot existed before multi-strike began, close it cleanly.
      if (this.curs.has(0)) this.observeOne(0, null, false, eng, o, priceOf, ctx, out);
      return out;
    }
    this.observeOne(0, eng.cyc, false, eng, o, priceOf, ctx, out);
    return out;
  }

  private observeOne(
    key: number, cy: Cycle | null, multiStrike: boolean,
    eng: EngineLike, o: Obs, priceOf: (id: string) => LegQuote | undefined, ctx: { day: string; expiry: string },
    out: CycleRec[],
  ): void {
    const prev = this.curs.get(key) ?? null;
    if (prev) {
      const sameCycle = cy === prev.ref;
      const sessionEnd = o.minute >= SESSION_END_MIN;
      const dayRoll = ctx.day !== istDay(prev.startTs);
      if (!sameCycle || sessionEnd || dayRoll) {
        const endTs = !sameCycle ? (prev.ref.endTs ?? o.t) : o.t;
        const reason = !sameCycle ? "point-4" : dayRoll ? "day-roll" : "session-end";
        out.push(this.record(prev, eng, endTs, reason, ctx, o.t));
        this.curs.delete(key);
        if (sameCycle) this.ended.add(prev.ref); // ended by the clock: wait for the next cross
      }
    }
    if (!this.curs.has(key) && cy && !this.ended.has(cy)) {
      const isAtm = !multiStrike || (o.strike > 0 && cy.strike === o.strike) || cy === eng.cyc;
      this.curs.set(key, { ref: cy, startTs: cy.t0, strike: cy.strike, topKind: cy.topKind, lastMid: cy.midAtMax, sig: "", multiStrike, isAtm });
    }
    const c = this.curs.get(key);
    if (!c || !cy) return;
    const ce = priceOf(cy.ceId)?.ltp ?? 0, pe = priceOf(cy.peId)?.ltp ?? 0;
    if (ce > 0 && pe > 0) c.lastMid = (ce + pe) / 2;
    const trades = eng.trades.filter((t) => t.circleTs === c.startTs && (c.strike === 0 || t.strike === c.strike));
    const v = (cy as AnyCycle).v5;
    if (!c.isAtm && ((o.strike > 0 && c.strike === o.strike) || cy === eng.cyc || v?.entry != null || v?.exit != null || trades.length > 0)) {
      c.isAtm = true;
    }
    const subSig = v?.subPeaks?.map((sp) => `${sp.index}:${sp.confTs}:${sp.gap.toFixed(2)}:${sp.addDone ? 1 : 0}`).join(",") ?? "";
    const sig = `${cy.maxGap.toFixed(3)}|${cy.p23Ts ?? ""}|${cy.skipped ?? ""}|${trades.map((t) => `${t.id}:${t.status}:${t.lots ?? 1}`).join(",")}|${v?.entry?.tradeId ?? ""}|${v?.exit?.tradeId ?? ""}|${subSig}|${c.isAtm ? 1 : 0}`;
    if (sig !== c.sig) {
      c.sig = sig;
      out.push(this.record(c, eng, null, null, ctx, o.t));
    }
  }

  private record(c: Cur, eng: EngineLike, endTs: number | null, endReason: string | null, ctx: { day: string; expiry: string }, now: number): CycleRec {
    const cy = c.ref;
    const end = endTs ?? now;
    const durationSec = Math.max(0, (end - c.startTs) / 1000);
    const tMaxSec = Math.max(0, ((cy.p23PeakTs ?? cy.tMax) - c.startTs) / 1000);
    const mid = cy.midAtMax > 0 ? cy.midAtMax : c.lastMid;
    const maxGapPct = mid > 0 ? (100 * cy.maxGap) / mid : 0;
    const maxGapCost = mid > 0 ? cy.maxGap / costPerShare(mid, this.lot) : 0;
    const events = eng.trades.filter((t) => t.circleTs === c.startTs && (c.strike === 0 || t.strike === c.strike)).map((t) => eventOf(t, end));
    const skipped = cy.skipped ?? null;
    const id = c.multiStrike && c.strike > 0 ? `cycle|${this.symbol}|${c.strike}|${c.startTs}` : `cycle|${this.symbol}|${c.startTs}`;
    return {
      id, symbol: this.symbol, day: ctx.day, expiry: ctx.expiry,
      startTs: c.startTs, endTs, status: endTs == null ? "open" : "closed", endReason,
      durationSec, strike: c.strike, topKind: c.topKind,
      gap0: cy.gap0, maxGap: cy.maxGap, maxGapPct,
      tMaxSec, gapSpeed: tMaxSec > 0 ? (cy.maxGap - cy.gap0) / tMaxSec : 0,
      maxGapCost, small: endTs != null && isSmall(durationSec, maxGapPct, smallFloorPct(eng.hist, mid, this.lot)),
      skipped, skippedSmall: skipped != null && skipped.startsWith("previous cycle small"), decided: cy.decided,
      dte: eng.profile.dte === 99 ? null : eng.profile.dte, dayType: eng.profile.dte === 99 ? null : eng.profile.dayType,
      events, nEntries: events.length, nExits: events.filter((e) => e.exitTs != null).length,
      holdSec: events.reduce((s, e) => s + e.holdSec, 0),
      p23Ts: cy.p23Ts, p23PeakTs: cy.p23PeakTs, p23Gap: cy.p23Gap, p4Ts: endReason === "point-4" ? endTs : null,
      prevGapPct: cy.prevGapPct, prevDurSec: cy.prevDurSec, gapPctile: cy.gapPctile, ruleVer: eng.ruleVer ?? RULE_VER,
      v5: v5Of(cy, c.isAtm ? 1 : 0),
    };
  }
}

function istDay(ts: number): string {
  return new Date(ts + 330 * 60_000).toISOString().slice(0, 10);
}

/** Column values of a record, in the order of the insert below. */
export function cycleRowOf(r: CycleRec): unknown[] {
  return [
    r.id, r.day, r.symbol, r.expiry, r.startTs, r.endTs, r.status, r.endReason, r.durationSec, r.strike, r.topKind,
    r.gap0, r.maxGap, r.maxGapPct, r.tMaxSec, r.gapSpeed, r.maxGapCost, r.small, r.skipped, r.skippedSmall, r.decided,
    r.dte, r.dayType, JSON.stringify(r.events), r.nEntries, r.nExits, r.holdSec,
    r.p23Ts ?? null, r.p23PeakTs ?? null, r.p23Gap ?? null, r.p4Ts ?? null, r.prevGapPct ?? null, r.prevDurSec ?? null, r.gapPctile ?? null, r.ruleVer ?? null,
    ...V5_COLS.map(([, k]) => r.v5?.[k] ?? null),
  ];
}

export type DaySummary = {
  symbol: string;
  day: string;
  cycles: number;
  /** Finished cycles only feed the averages; an open one counts in `cycles` and `open`. */
  open: number;
  small: number;
  skippedSmall: number;
  entries: number;
  exits: number;
  avgGap: number;
  maxGap: number;
  avgGapPct: number;
  maxGapPct: number;
  avgDurationSec: number;
  avgGapSpeed: number;
  /** v5: average rise angle (°) and gap widening rate (₹/s) of the cycles that reached a confirmed peak; v5 paper entries
   *  at point 3, exits at point 2 and the real P&L of those exits (null when no v5 cycle that day). */
  avgRiseAngle: number | null;
  avgGapRate: number | null;
  peaks: number;
  entries3: number;
  exits2: number;
  pnl2Real: number;
};

type Sum = Pick<CycleRec, "symbol" | "day" | "status" | "small" | "skippedSmall" | "nEntries" | "nExits" | "maxGap" | "maxGapPct" | "durationSec" | "gapSpeed"> & { v5?: CycleV5 | null; p23Ts?: number | null };

function v5Sum(rs: readonly Sum[]) {
  const peaked = rs.filter((r) => r.v5 && r.v5.riseAngleDeg != null);
  const avgN = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return {
    avgRiseAngle: avgN(peaked.map((r) => r.v5!.riseAngleDeg!)),
    avgGapRate: avgN(peaked.map((r) => r.v5!.gapRate ?? 0)),
    peaks: rs.filter((r) => r.p23Ts != null).length,
    entries3: rs.filter((r) => r.v5?.entry3Ts != null).length,
    exits2: rs.filter((r) => r.v5?.exit2Ts != null).length,
    pnl2Real: rs.reduce((s, r) => s + (r.v5?.exit2PnlReal ?? 0), 0),
  };
}

/** Per instrument and day: counts, average and max gap (₹ and %), average duration. */
export function summarizeDays(recs: readonly Sum[]): DaySummary[] {
  const by = new Map<string, Sum[]>();
  for (const r of recs) {
    // Non-ATM shadow strike cycles are recorded for the chart strike picker only; never duplicate Cycles page stats.
    if (r.v5?.isAtm === 0) continue;
    const k = `${r.day}|${r.symbol}`;
    (by.get(k) ?? by.set(k, []).get(k)!).push(r);
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return [...by.values()]
    .map((rs) => {
      const done = rs.filter((r) => r.status === "closed");
      const base = done.length ? done : rs;
      return {
        symbol: rs[0]!.symbol, day: rs[0]!.day,
        cycles: rs.length, open: rs.length - done.length,
        small: done.filter((r) => r.small).length, skippedSmall: rs.filter((r) => r.skippedSmall).length,
        entries: rs.reduce((s, r) => s + r.nEntries, 0), exits: rs.reduce((s, r) => s + r.nExits, 0),
        avgGap: avg(base.map((r) => r.maxGap)), maxGap: Math.max(0, ...base.map((r) => r.maxGap)),
        avgGapPct: avg(base.map((r) => r.maxGapPct)), maxGapPct: Math.max(0, ...base.map((r) => r.maxGapPct)),
        avgDurationSec: avg(base.map((r) => r.durationSec)), avgGapSpeed: avg(base.map((r) => r.gapSpeed)),
        ...v5Sum(rs),
      };
    })
    .sort((a, b) => (a.day === b.day ? (a.symbol === "NIFTY" ? -1 : b.symbol === "NIFTY" ? 1 : a.symbol.localeCompare(b.symbol)) : b.day.localeCompare(a.day)));
}
