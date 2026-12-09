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
import { CYCLE_TUNE, RULE_VER, costPerShare, smallFloorPct, type CycleEngine, type CycleTrade, type LegQuote, type Obs } from "./cycle-speed.ts";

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
};

type Cur = {
  ref: NonNullable<CycleEngine["cyc"]>;
  startTs: number; strike: number; topKind: "CE" | "PE";
  lastMid: number;
  sig: string;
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
  private cur: Cur | null = null;
  /** The engine cycle that ended by the clock (session end / day roll): not started again. */
  private ended: object | null = null;
  constructor(symbol: string, lot: number) { this.symbol = symbol; this.lot = lot; }

  /** Returns the records that changed on this step (a finished cycle, and/or the running one). */
  observe(eng: CycleEngine, o: Obs, priceOf: (id: string) => LegQuote | undefined, ctx: { day: string; expiry: string }): CycleRec[] {
    const out: CycleRec[] = [];
    const cy = eng.cyc;
    const prev = this.cur;
    if (prev) {
      const sameCycle = cy === prev.ref;
      const sessionEnd = o.minute >= SESSION_END_MIN;
      const dayRoll = ctx.day !== istDay(prev.startTs);
      if (!sameCycle || sessionEnd || dayRoll) {
        const endTs = !sameCycle ? (prev.ref.endTs ?? o.t) : o.t;
        const reason = !sameCycle ? "point-4" : dayRoll ? "day-roll" : "session-end";
        out.push(this.record(prev, eng, endTs, reason, ctx, o.t));
        this.cur = null;
        if (sameCycle) this.ended = prev.ref; // ended by the clock: wait for the next cross
      }
    }
    if (!this.cur && cy && cy !== this.ended) {
      this.cur = { ref: cy, startTs: cy.t0, strike: cy.strike, topKind: cy.topKind, lastMid: cy.midAtMax, sig: "" };
    }
    const c = this.cur;
    if (!c || !cy) return out;
    const ce = priceOf(cy.ceId)?.ltp ?? 0, pe = priceOf(cy.peId)?.ltp ?? 0;
    if (ce > 0 && pe > 0) c.lastMid = (ce + pe) / 2;
    const trades = eng.trades.filter((t) => t.circleTs === c.startTs);
    const sig = `${cy.maxGap.toFixed(3)}|${cy.p23Ts ?? ""}|${cy.skipped ?? ""}|${trades.map((t) => `${t.id}:${t.status}`).join(",")}`;
    if (sig !== c.sig) {
      c.sig = sig;
      out.push(this.record(c, eng, null, null, ctx, o.t));
    }
    return out;
  }

  private record(c: Cur, eng: CycleEngine, endTs: number | null, endReason: string | null, ctx: { day: string; expiry: string }, now: number): CycleRec {
    const cy = c.ref;
    const end = endTs ?? now;
    const durationSec = Math.max(0, (end - c.startTs) / 1000);
    const tMaxSec = Math.max(0, (cy.tMax - c.startTs) / 1000);
    const mid = cy.midAtMax > 0 ? cy.midAtMax : c.lastMid;
    const maxGapPct = mid > 0 ? (100 * cy.maxGap) / mid : 0;
    const maxGapCost = mid > 0 ? cy.maxGap / costPerShare(mid, this.lot) : 0;
    const events = eng.trades.filter((t) => t.circleTs === c.startTs).map((t) => eventOf(t, end));
    const skipped = cy.skipped ?? null;
    return {
      id: `cycle|${this.symbol}|${c.startTs}`, symbol: this.symbol, day: ctx.day, expiry: ctx.expiry,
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
      prevGapPct: cy.prevGapPct, prevDurSec: cy.prevDurSec, gapPctile: cy.gapPctile, ruleVer: RULE_VER,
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
};

type Sum = Pick<CycleRec, "symbol" | "day" | "status" | "small" | "skippedSmall" | "nEntries" | "nExits" | "maxGap" | "maxGapPct" | "durationSec" | "gapSpeed">;

/** Per instrument and day: counts, average and max gap (₹ and %), average duration. */
export function summarizeDays(recs: readonly Sum[]): DaySummary[] {
  const by = new Map<string, Sum[]>();
  for (const r of recs) {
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
      };
    })
    .sort((a, b) => (a.day === b.day ? (a.symbol === "NIFTY" ? -1 : b.symbol === "NIFTY" ? 1 : a.symbol.localeCompare(b.symbol)) : b.day.localeCompare(a.day)));
}
