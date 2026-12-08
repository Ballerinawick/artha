/**
 * Cycle log: one record per circle-to-circle cycle of an instrument. DATA ONLY: this file never changes a
 * trading rule. It watches a CycleEngine (cycle-speed.ts, whose circle logic it reuses and does not redefine:
 * a new engine.cyc object IS the next circle) and writes down what happened inside each cycle, so the strategy
 * can learn from it later.
 *
 *   gap       = top leg − bottom leg of the cycle (as cycle-speed defines it); ₹ per share
 *   gap %     = max gap as % of the average of the CE and PE premium at the moment of the max
 *   gap speed = (max gap − gap at the circle) / seconds from the circle to the max, ₹ per second
 *   small     = the same test the memory filter uses: lasted < 180 s AND max gap < 2 round-trip costs
 */
import { CYCLE_TUNE, costPerShare, type CycleEngine, type CycleTrade, type LegQuote, type Obs } from "./cycle-speed.ts";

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
  /** circle = the next circle came; pair-change = the watched ATM pair moved; session-end; day-roll. */
  endReason: string | null;
  durationSec: number;
  strike: number;
  topKind: "CE" | "PE";
  gap0: number;
  maxGap: number;
  maxGapPct: number;
  /** Seconds from the circle to the max gap. */
  tMaxSec: number;
  /** ₹ per second, circle to max gap. */
  gapSpeed: number;
  /** Max gap in round-trip costs (the unit the memory filter uses). */
  maxGapCost: number;
  small: boolean;
  /** The engine's skip reason for this cycle's entry (null: not skipped, or not decided yet). */
  skipped: string | null;
  skippedSmall: boolean;
  decided: boolean;
  dte: number | null;
  dayType: string | null;
  events: CycleEvent[];
  nEntries: number;
  nExits: number;
  holdSec: number;
};

type Cur = {
  ref: NonNullable<CycleEngine["cyc"]>;
  startTs: number; strike: number; topKind: "CE" | "PE";
  gap0: number; maxGap: number; tMax: number; midAtMax: number; lastMid: number;
  sig: string;
};

const SESSION_END_MIN = 15 * 60 + 30;

export function isSmall(durSec: number, maxGapCostUnits: number): boolean {
  return durSec < CYCLE_TUNE.memMinDurSec && maxGapCostUnits < CYCLE_TUNE.memMinGapCost;
}

export function eventOf(t: CycleTrade, now: number): CycleEvent {
  const end = t.exitTs ?? now;
  return {
    tradeId: t.id, leg: t.leg, kind: t.kind, strike: t.strike,
    entryTs: t.entryTs, entryPx: t.entryFill, exitTs: t.exitTs ?? null, exitPx: t.exitFill ?? null, exitWhy: t.exitWhy ?? null,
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
    const mid = o.ce.ltp > 0 && o.pe.ltp > 0 ? (o.ce.ltp + o.pe.ltp) / 2 : 0;
    const prev = this.cur;
    if (prev) {
      const sameCycle = cy === prev.ref;
      const sessionEnd = o.minute >= SESSION_END_MIN;
      const dayRoll = ctx.day !== istDay(prev.startTs);
      if (!sameCycle || sessionEnd || dayRoll) {
        const endTs = !sameCycle && cy ? cy.t0 : o.t;
        const reason = !sameCycle ? (cy ? "circle" : "pair-change") : dayRoll ? "day-roll" : "session-end";
        out.push(this.record(prev, eng, endTs, reason, ctx, o.t));
        this.cur = null;
        if (sameCycle) this.ended = prev.ref; // ended by the clock: wait for the next circle
      }
    }
    if (!this.cur && cy && cy !== this.ended) {
      this.cur = {
        ref: cy, startTs: cy.t0, strike: cy.strike, topKind: cy.topKind,
        gap0: cy.gap0, maxGap: cy.gap0, tMax: cy.t0, midAtMax: mid, lastMid: mid, sig: "",
      };
    }
    const c = this.cur;
    if (!c || !cy) return out;
    // Same gap rule as the engine: top − bottom of the cycle's own legs, only while the watched pair is its pair.
    if (cy.topId === o.ce.id || cy.topId === o.pe.id) {
      const top = cy.topKind === "CE" ? o.ce.ltp : o.pe.ltp, bot = cy.topKind === "CE" ? o.pe.ltp : o.ce.ltp;
      if (top > 0 && bot > 0) {
        if (top - bot > c.maxGap) { c.maxGap = top - bot; c.tMax = o.t; c.midAtMax = mid || c.midAtMax; }
        if (mid > 0) c.lastMid = mid;
      }
    }
    const trades = eng.trades.filter((t) => t.circleTs === c.startTs);
    const sig = `${c.maxGap.toFixed(3)}|${cy.decided ? 1 : 0}|${cy.skipped ?? ""}|${trades.map((t) => `${t.id}:${t.status}`).join(",")}`;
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
    const tMaxSec = Math.max(0, (c.tMax - c.startTs) / 1000);
    const mid = c.midAtMax > 0 ? c.midAtMax : c.lastMid;
    const maxGapCost = c.lastMid > 0 ? c.maxGap / costPerShare(c.lastMid, this.lot) : 0;
    const events = eng.trades.filter((t) => t.circleTs === c.startTs).map((t) => eventOf(t, end));
    const skipped = cy.skipped ?? null;
    return {
      id: `cycle|${this.symbol}|${c.startTs}`, symbol: this.symbol, day: ctx.day, expiry: ctx.expiry,
      startTs: c.startTs, endTs, status: endTs == null ? "open" : "closed", endReason,
      durationSec, strike: c.strike, topKind: c.topKind,
      gap0: c.gap0, maxGap: c.maxGap, maxGapPct: mid > 0 ? (100 * c.maxGap) / mid : 0,
      tMaxSec, gapSpeed: tMaxSec > 0 ? (c.maxGap - c.gap0) / tMaxSec : 0,
      maxGapCost, small: isSmall(durationSec, maxGapCost),
      skipped, skippedSmall: skipped != null && skipped.startsWith("previous cycle small"), decided: cy.decided,
      dte: eng.profile.dte === 99 ? null : eng.profile.dte, dayType: eng.profile.dte === 99 ? null : eng.profile.dayType,
      events, nEntries: events.length, nExits: events.filter((e) => e.exitTs != null).length,
      holdSec: events.reduce((s, e) => s + e.holdSec, 0),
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
