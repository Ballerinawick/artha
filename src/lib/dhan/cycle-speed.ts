import { windowStrikes } from "./atm-follow.ts";
/**
 * cycle-speed v2 "diamond": a SEPARATE, PAPER-ONLY strategy that runs beside the circle desk. It never creates
 * order intents, never touches the desk's books, and has no code path to the broker.
 *
 * The owner's model (hand drawing, 2026-12-09), on one CE/PE pair, gap = top leg − bottom leg:
 *   1   = an actual CE/PE cross (sign change of CE − PE beyond a tiny dead band). Buy the leg now on top
 *         (the one that started rising). No delay, no speed filter.
 *   2   = the widest gap (max expansion), confirmed when the gap has stopped widening and pulled back by an
 *         adaptive fraction of its running max. Sell the held leg there. NO point-3 buy (v3): the bot stays flat.
 *   4/1 = the next cross: if still held, sell (point 4). The same cross is the next cycle's point 1, so it enters
 *         again at once (skip-small permitting).
 * v4 = v3 + entry filters (V4_PARAMS below, frozen on TRAIN 12-07/12-08, checked once on HOLDOUT 12-09):
 *   buy only once the new gap has opened to 3 dead bands, only if the future agrees over the last 30 s,
 *   only if the instrument's typical confirmed max gap ≥ 3 × the round-trip cost, and pause entries while
 *   more than 3 crosses happened in the last 10 min (chop). Exits unchanged (2 or 4/1, flat at 15:15). An optional
 *   quick escape (exit point "escape") exists but is OFF: it lost money on TRAIN in every setting tried.
 * v3 "cross-expansion": buy at the cross (1), sell at the expansion (2) or the next cross (4). The cycle stays on the pair it started
 * on (an ATM move never resets it). Its point 4 is the next real cross on its own pair OR, once the ATM has moved
 * away, a real cross on the current ATM pair (whichever comes first; the switch itself is never a cross). The next
 * point 1 is on the pair that crossed.
 *
 * "Extra sense" (data, per instrument): the max gaps (% of the average premium) of recent finished cycles,
 * seeded from cycle_log and kept in memory.
 *   - small floor   = 0.5 × median of that history (with < 5 cycles: 2 round-trip costs).
 *   - 2/3 may only confirm once the running max gap ≥ the small floor (no switch on noise).
 *   - pull-back to confirm 2/3 = f × running max, f = 0.50 − 0.30 × q, q = the history percentile of the
 *     running max (0.50 when small for this instrument, 0.20 when it is the largest seen); f = 0.35 with
 *     < 5 cycles of history. Also at least 2 dead bands in ₹ (one tick never confirms).
 *   - skip the point-1 entry when the PREVIOUS cycle was small: max gap < small floor AND it lasted < 180 s.
 *     The skipped cycle is tracked (its 2 is still marked) but not traded.
 * Entries 09:30–15:00 IST (13:30 on an expiry day), flat at 15:15.
 * Fills: buy at ask / sell at bid of the latest quote (≤ 30 s old), else LTP ± half the typical spread seen on
 * that contract (else ± 0.5 %); such a fill is marked est. Two P&Ls per trade:
 *   pnlReal = (exitFill − entryFill) × qty − statutory(…)   (₹20/order, STT 0.15 % sells, NSE, SEBI, stamp, GST)
 *   pnlApp  = (exitLtp − entryLtp) × qty − ₹60             (the desk's own paper style)
 */

export const STRATEGY_ID = "cycle-speed";
export const RULE_VER = "v4";

/**
 * v4 filters on top of v3 (all optional; null/1 = off, which is exactly v3). Named so a replay can switch each one.
 *   entryDead    k: buy only once the gap has opened to k dead bands on the new side (1 = at the cross itself)
 *   escapeSec/escapeDead: quick escape: exit if the gap has not reached escapeDead dead bands by escapeSec after entry
 *   costMult     m: enter only if the instrument's typical confirmed max gap (median of recent cycles that reached
 *                2, ₹ at the current premium) ≥ m × the round-trip cost per share
 *   chopMin/chopMax: pause entries while more than chopMax crosses happened in the last chopMin minutes
 *   dirSec       the future must have moved the bought leg's way over the last dirSec seconds (CE up, PE down)
 *   maxHalfSpreadPct: skip a contract whose typical half spread (learned from quotes) is wider than this %
 *   smallFrac    small floor = smallFrac × median history max gap % (v3: 0.5)
 *   fixedF       fixed 2-confirmation pull-back fraction instead of the adaptive one (null = adaptive)
 */
export type CycleParams = {
  entryDead: number;
  escapeSec: number | null;
  escapeDead: number;
  costMult: number | null;
  chopMin: number;
  chopMax: number | null;
  dirSec: number | null;
  maxHalfSpreadPct: number | null;
  smallFrac: number;
  fixedF: number | null;
};
export const V3_PARAMS: CycleParams = {
  entryDead: 1, escapeSec: null, escapeDead: 3, costMult: null, chopMin: 10, chopMax: null, dirSec: null, maxHalfSpreadPct: null, smallFrac: 0.5, fixedF: null,
};

/** v4: chosen on TRAIN only (best real P&L and its neighbours also best of the 57-config grid). */
export const V4_ENTRY_DEAD = 3;
export const V4_DIR_SEC = 30;
export const V4_COST_MULT = 3;
export const V4_CHOP_MIN = 10;
export const V4_CHOP_MAX = 3;
export const V4_PARAMS: CycleParams = {
  ...V3_PARAMS, entryDead: V4_ENTRY_DEAD, dirSec: V4_DIR_SEC, costMult: V4_COST_MULT, chopMin: V4_CHOP_MIN, chopMax: V4_CHOP_MAX,
};
/** The live defaults. */
export const DEFAULT_PARAMS: CycleParams = V4_PARAMS;

/** Variant knobs for replays only (ARTHA_CE_FIXED_F = fixed 2-confirmation fraction, ARTHA_CE_SMALL_FRAC). Unset = defaults. */
export function envNum(name: string, env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}): number | null {
  const v = Number(env[name]);
  return env[name] != null && env[name] !== "" && Number.isFinite(v) ? v : null;
}

export const CYCLE_TUNE = {
  /** Cross dead band: max(₹ deadMin, deadPct % of the average CE/PE premium). */
  deadMin: 0.1,
  deadPct: 0.3,
  /** 2/3 pull-back fraction: confHi at history percentile 0 down to confLo at percentile 1; confDefault without history. */
  confHi: 0.5,
  confLo: 0.2,
  confDefault: 0.35,
  /** Pull-back must also be at least this many dead bands in ₹. */
  confMinDead: 2,
  /** History of finished cycles' max gap % (per instrument). */
  histMin: 5,
  histMax: 40,
  /** Small floor = smallFrac × median history max gap %; without history smallCostsNoHist round-trip costs. */
  smallFrac: 0.5,
  smallCostsNoHist: 2,
  /** Previous cycle "small" for the skip also needs it to be shorter than this. */
  memMinDurSec: 180,
  firstEntryMin: 9 * 60 + 30,
  lastEntryMin: 15 * 60,
  flatMin: 15 * 60 + 15,
  fallbackHalfSpreadPct: 0.5,
  quoteMaxAgeMs: 30_000,
} as const;

export type DayType = "normal" | "expiry-week" | "expiry-day";
export type DayProfile = {
  dte: number;
  dayType: DayType;
  /** No new entry (point 1) at or after this IST minute-of-day. */
  lastEntryMin: number;
};

/** Weekdays in (today, expiry] that are not in `holidays` (YYYY-MM-DD). 0 on the expiry day itself.
 *  The repo has no NSE holiday list, so unless ARTHA_HOLIDAYS names some, every weekday counts as a trading day. */
export function tradingDaysLeft(today: string, expiry: string, holidays: ReadonlySet<string> = new Set()): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || !/^\d{4}-\d{2}-\d{2}$/.test(expiry) || expiry <= today) return 0;
  let n = 0;
  const end = Date.parse(`${expiry}T00:00:00Z`);
  for (let t = Date.parse(`${today}T00:00:00Z`) + 86_400_000; t <= end; t += 86_400_000) {
    const d = new Date(t);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6 || holidays.has(d.toISOString().slice(0, 10))) continue;
    n += 1;
  }
  return n;
}

export function holidaysFrom(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set((env.ARTHA_HOLIDAYS ?? "").split(",").map((x) => x.trim()).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)));
}

export function dayTypeOf(dte: number): DayType {
  return dte <= 0 ? "expiry-day" : dte <= 2 ? "expiry-week" : "normal";
}

/** v2: the day type only moves the last entry (13:30 IST on the expiry day). The give-back trail and the
 *  max hold of v1 are gone (the 2/3 peak detector and the next cross replace them). Square-off 15:15 always. */
export function dayProfile(dte: number): DayProfile {
  const d = Number.isFinite(dte) ? Math.max(0, Math.floor(dte)) : 99;
  const type = dayTypeOf(d);
  return { dte: d, dayType: type, lastEntryMin: type === "expiry-day" ? 13 * 60 + 30 : CYCLE_TUNE.lastEntryMin };
}

/** Dhan ₹20/order + statutory, the same model as the leg2 research. buy/sell values in ₹. */
export function statutory(buyVal: number, sellVal: number): number {
  const brok = 40, txn = 0.0003503 * (buyVal + sellVal), sebi = 1e-6 * (buyVal + sellVal);
  return brok + txn + sebi + 0.18 * (brok + txn + sebi) + 0.0015 * sellVal + 0.00003 * buyVal;
}
export const APP_BROKERAGE = 60;

export type Quote = { bid: number; ask: number; t: number };
/** t = when this contract was last heard of (tick arrival, ms); v5 never acts on a contract older than its staleMs. */
export type LegQuote = { id: string; ltp: number; quote?: Quote; t?: number; volume?: number };
/** One 1-second observation of the current ATM pair (ids change when the ATM moves). */
export type Obs = { t: number; minute: number; ce: LegQuote; pe: LegQuote; strike: number; future: number };

export type EntryPoint = "1" | "3";
export type ExitPoint = "2" | "4" | "flat" | "escape" | "stop";

export type TradeAdd = {
  /** 1 for 3.1, 2 for 3.2, etc. */
  index: number;
  label: string;
  ts: number;
  ltp: number;
  fill: number;
  peakTs?: number | null;
  peakPx?: number | null;
  gap?: number | null;
};

export type CycleTrade = {
  id: string;
  strategy: typeof STRATEGY_ID;
  /** "v4" (CycleEngine) or "v5" (V5Engine). */
  ruleVer: string;
  symbol: string;
  /** A = bought at point 1 (v3/v4), B = bought at point 3 (v5). */
  leg: "A" | "B";
  kind: "CE" | "PE";
  securityId: string;
  strike: number;
  lot: number;
  /** Total lots held in this paper position (1 for base entry; incremented on 3.1/3.2 averaging adds). */
  lots?: number;
  /** Total buy orders placed (1 + adds.length), used so real-cost fees include ₹20+GST per add order. */
  orderCount?: number;
  /** Averaging adds (3.1, 3.2, ...) on this same strike and leg. */
  adds?: TradeAdd[];
  circleTs: number;
  entryTs: number;
  entryLtp: number;
  entryFill: number;
  entryPoint: EntryPoint;
  exitTs?: number;
  exitLtp?: number;
  exitFill?: number;
  exitWhy?: string;
  exitPoint?: ExitPoint;
  /** A fill came from LTP ± typical half spread (no fresh bid/ask). */
  fillEst: boolean;
  status: "open" | "closed";
  pnlApp?: number;
  pnlReal?: number;
  costReal?: number;
  reason: string;
  dte?: number;
  dayType?: DayType;
};

/** One cycle (point 1 to point 4) on the pair it started on. Read by cycle-log.ts. */
export type Cycle = {
  t0: number; strike: number; ceId: string; peId: string;
  topId: string; botId: string; topKind: "CE" | "PE";
  /** +1: CE on top, −1: PE on top. */
  side: number;
  gap0: number; maxGap: number; tMax: number; midAtMax: number;
  /** Point 2/3: the time the peak was confirmed, the time of the peak itself and the gap there. */
  p23Ts: number | null; p23PeakTs: number | null; p23Gap: number | null;
  /** History percentile of the max gap (at 2/3, or at the end). */
  gapPctile: number | null;
  prevGapPct: number | null; prevDurSec: number | null;
  /** Point 4 (the next cross on this pair). */
  endTs: number | null;
  decided: boolean; skipped?: string;
  /** v4: point 1 waits for the gap to open (entryDead) or for nothing; true until bought or skipped. */
  pending?: boolean;
  /** Kept for the v1 cycle log's shape. */
  fut0: number; botLow: number; aDone: boolean; bDone: boolean; k0: number;
};
type Prev = { dur: number; maxGapPct: number; small: boolean } | null;

/** Typical half spread (% of price) learned per contract; null until a quote is seen. */
export function fillPrice(ltp: number, side: "buy" | "sell", q: Quote | undefined, now: number, typicalHalfPct: number | null = null): number {
  const T = CYCLE_TUNE;
  if (quoteFresh(q, now)) {
    const half = Math.min(q!.ask - q!.bid, 0.1 * ltp) / 2;
    const mid = (q!.ask + q!.bid) / 2;
    const base = ltp > 0 && Math.abs(mid - ltp) / ltp >= 0.05 ? ltp : mid; // stale quote: LTP ± its half-spread
    return side === "buy" ? base + half : Math.max(0.05, base - half);
  }
  const h = (typicalHalfPct ?? T.fallbackHalfSpreadPct) / 100;
  return side === "buy" ? ltp * (1 + h) : Math.max(0.05, ltp * (1 - h));
}
export function quoteFresh(q: Quote | undefined, now: number): boolean {
  return !!q && q.bid > 0 && q.ask >= q.bid && now - q.t <= CYCLE_TUNE.quoteMaxAgeMs;
}
/** Round-trip cost per share for a premium (used for the no-history small floor). */
export function costPerShare(prem: number, lot: number): number {
  return statutory(prem * lot, prem * lot) / lot + prem * (CYCLE_TUNE.fallbackHalfSpreadPct / 100) * 2;
}
/** The cross dead band in ₹ for a pair. */
export function deadBand(ce: number, pe: number): number {
  return Math.max(CYCLE_TUNE.deadMin, (CYCLE_TUNE.deadPct / 100) * ((ce + pe) / 2));
}
/** Share of the history at or below x (0..1). */
export function percentile(hist: readonly number[], x: number): number {
  if (!hist.length) return 0.5;
  return hist.filter((h) => h <= x).length / hist.length;
}
export function median(xs: readonly number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
/** Pull-back fraction that confirms 2/3 for a running max at history percentile q. */
export function confirmFrac(hist: readonly number[], maxGapPct: number, fixedF: number | null = null): number {
  const T = CYCLE_TUNE;
  const fixed = fixedF ?? envNum("ARTHA_CE_FIXED_F");
  if (fixed != null && fixed > 0 && fixed < 1) return fixed;
  if (hist.length < T.histMin) return T.confDefault;
  return T.confHi - (T.confHi - T.confLo) * percentile(hist, maxGapPct);
}
/** Small floor in % of premium: data first, round-trip costs without history. */
export function smallFloorPct(hist: readonly number[], prem: number, lot: number, smallFrac: number | null = null): number {
  const T = CYCLE_TUNE;
  if (hist.length >= T.histMin) return (smallFrac ?? envNum("ARTHA_CE_SMALL_FRAC") ?? T.smallFrac) * median(hist);
  return prem > 0 ? (100 * T.smallCostsNoHist * costPerShare(prem, lot)) / prem : Infinity;
}

const keyOf = (ce: string, pe: string) => ce + "|" + pe;

/** Per-symbol engine. Feed one Obs per second; it returns trades that changed this step. */
export class CycleEngine {
  readonly symbol: string;
  readonly lot: number;
  cyc: Cycle | null = null;
  prev: Prev = null;
  open: CycleTrade | null = null;
  trades: CycleTrade[] = [];
  /** Finished cycles' max gap % (newest last), seeded from cycle_log by the server. */
  hist: number[] = [];
  profile: DayProfile = dayProfile(99);
  /** Side (+1 CE on top, −1 PE on top, 0 unknown) per pair, so a new point 1 is always a real sign change. */
  private sides = new Map<string, number>();
  private halfSpread = new Map<string, number>();
  private seq = 0;
  readonly params: CycleParams;
  /** Max gap % of recent cycles that reached a confirmed 2 (the cost-aware filter's "typical" gap). */
  histConf: number[] = [];
  /** Cross times (all pairs) for the chop pause, and the future's recent prices for the direction check. */
  private crossTs: number[] = [];
  private futs: { t: number; f: number }[] = [];
  constructor(symbol: string, lot: number, params: Partial<CycleParams> = DEFAULT_PARAMS) {
    this.symbol = symbol; this.lot = lot; this.params = { ...V3_PARAMS, ...params };
  }
  setProfile(p: DayProfile) { this.profile = p; }
  /** A new trading day: drop the running cycle, the pair sides and the previous-cycle memory (the gap history stays). */
  newDay() { this.cyc = null; this.open = null; this.prev = null; this.sides.clear(); this.crossTs = []; this.futs = []; }
  seedHistory(pcts: number[]) {
    this.hist = pcts.filter((x) => Number.isFinite(x) && x > 0).slice(-CYCLE_TUNE.histMax);
  }
  typicalHalfPct(id: string): number | null { return this.halfSpread.get(id) ?? null; }

  step(o: Obs, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    const T = CYCLE_TUNE;
    const changed: CycleTrade[] = [];
    for (const q of [o.ce, o.pe]) this.learn(q, o.t);
    if (this.cyc) for (const id of [this.cyc.ceId, this.cyc.peId]) { const q = priceOf(id); if (q) this.learn(q, o.t); }
    const canEnter = o.minute >= T.firstEntryMin && o.minute < Math.min(this.profile.lastEntryMin, T.flatMin);
    // square-off
    if (this.open && o.minute >= T.flatMin) {
      const held = priceOf(this.open.securityId);
      if (held && held.ltp > 0) { const tr = this.open; this.close(tr, held, o.t, "flat", "flat"); changed.push(tr); }
    }
    if (o.future > 0) { this.futs.push({ t: o.t, f: o.future }); while (this.futs.length && this.futs[0]!.t < o.t - 300_000) this.futs.shift(); }
    const atmKey = o.ce.id && o.pe.id ? keyOf(o.ce.id, o.pe.id) : "";
    const cy = this.cyc;
    if (cy) {
      const ce = priceOf(cy.ceId)?.ltp ?? 0, pe = priceOf(cy.peId)?.ltp ?? 0;
      if (ce > 0 && pe > 0) {
        const d = ce - pe, db = deadBand(ce, pe);
        const crossed = (cy.side > 0 && d <= -db) || (cy.side < 0 && d >= db);
        if (crossed) {
          // point 4: sell the held leg; the same cross is the next point 1 when the pair is still the ATM pair
          if (this.open) {
            const held = priceOf(this.open.securityId);
            if (held && held.ltp > 0) { const tr = this.open; this.close(tr, held, o.t, "point-4", "4"); changed.push(tr); }
          }
          this.finish(cy, o.t);
          const key = keyOf(cy.ceId, cy.peId);
          this.sides.set(key, -cy.side);
          if (key === atmKey) changed.push(...this.begin(o, ce, pe, canEnter, priceOf));
        } else {
          const gap = cy.side > 0 ? d : -d;
          if (gap > cy.maxGap) { cy.maxGap = gap; cy.tMax = o.t; cy.midAtMax = (ce + pe) / 2; }
          // v4: a pending point-1 entry once the gap has opened to entryDead dead bands
          if (cy.pending && cy.p23Ts == null && !this.open && gap >= this.params.entryDead * db) changed.push(...this.enter(cy, o, canEnter, priceOf));
          // v4 quick escape: the gap never opened up after the entry
          const P = this.params;
          if (this.open && this.open.leg === "A" && this.open.circleTs === cy.t0 && P.escapeSec != null && o.t - this.open.entryTs >= P.escapeSec * 1000 && cy.maxGap < P.escapeDead * db) {
            const held = priceOf(this.open.securityId);
            if (held && held.ltp > 0) { const tr = this.open; this.close(tr, held, o.t, `escape (gap ${cy.maxGap.toFixed(2)} < ${P.escapeDead} dead bands in ${P.escapeSec} s)`, "escape"); changed.push(tr); }
          }
          if (cy.p23Ts == null) changed.push(...this.checkPeak(cy, gap, db, o, canEnter, priceOf));
        }
      }
      // The ATM moved away from the cycle's pair: a REAL cross on the current ATM pair is also point 4/1 (the switch
      // itself is never a cross). Without this a trending day leaves the old pair uncrossed and the day is one cycle.
      if (this.cyc === cy && atmKey && atmKey !== keyOf(cy.ceId, cy.peId) && o.ce.ltp > 0 && o.pe.ltp > 0) {
        const side = this.sides.get(atmKey) ?? 0;
        const d = o.ce.ltp - o.pe.ltp, db = deadBand(o.ce.ltp, o.pe.ltp);
        if (side !== 0 && ((side > 0 && d <= -db) || (side < 0 && d >= db))) {
          this.sides.set(atmKey, -side);
          if (this.open) {
            const held = priceOf(this.open.securityId);
            if (held && held.ltp > 0) { const tr = this.open; this.close(tr, held, o.t, "point-4 (cross on the new ATM pair)", "4"); changed.push(tr); }
          }
          this.finish(cy, o.t);
          changed.push(...this.begin(o, o.ce.ltp, o.pe.ltp, canEnter, priceOf));
        } else this.watchSide(atmKey, o.ce.ltp, o.pe.ltp);
      }
      return changed;
    }
    // no cycle: wait for a real cross on the current ATM pair
    if (!atmKey || !(o.ce.ltp > 0 && o.pe.ltp > 0)) return changed;
    const side = this.sides.get(atmKey) ?? 0;
    const d = o.ce.ltp - o.pe.ltp, db = deadBand(o.ce.ltp, o.pe.ltp);
    if (side !== 0 && ((side > 0 && d <= -db) || (side < 0 && d >= db))) {
      this.sides.set(atmKey, -side);
      changed.push(...this.begin(o, o.ce.ltp, o.pe.ltp, canEnter, priceOf));
    } else this.watchSide(atmKey, o.ce.ltp, o.pe.ltp);
    return changed;
  }

  private watchSide(key: string, ce: number, pe: number) {
    if (!(ce > 0 && pe > 0)) return;
    const side = this.sides.get(key) ?? 0, d = ce - pe, db = deadBand(ce, pe);
    if (side === 0 && Math.abs(d) >= db) this.sides.set(key, Math.sign(d));
    else if ((side > 0 && d <= -db) || (side < 0 && d >= db)) this.sides.set(key, -side); // a cross while not watched: no cycle
  }

  /** Point 1 on the ATM pair of this observation. */
  private begin(o: Obs, ce: number, pe: number, canEnter: boolean, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    const d = ce - pe, topIsCe = d > 0;
    const prem = (ce + pe) / 2;
    const cy: Cycle = {
      t0: o.t, k0: o.t, strike: o.strike, ceId: o.ce.id, peId: o.pe.id,
      topId: topIsCe ? o.ce.id : o.pe.id, botId: topIsCe ? o.pe.id : o.ce.id, topKind: topIsCe ? "CE" : "PE", side: topIsCe ? 1 : -1,
      gap0: Math.abs(d), maxGap: Math.abs(d), tMax: o.t, midAtMax: prem,
      p23Ts: null, p23PeakTs: null, p23Gap: null, gapPctile: null,
      prevGapPct: this.prev?.maxGapPct ?? null, prevDurSec: this.prev?.dur ?? null, endTs: null,
      decided: true, fut0: o.future, botLow: topIsCe ? pe : ce, aDone: false, bDone: false,
    };
    this.cyc = cy;
    const P = this.params;
    // chop: crosses in the last chopMin minutes (before this one)
    const recent = this.crossTs.filter((t) => t > o.t - P.chopMin * 60_000).length;
    this.crossTs.push(o.t);
    while (this.crossTs.length && this.crossTs[0]! < o.t - 60 * 60_000) this.crossTs.shift();
    if (this.prev?.small) cy.skipped = `previous cycle small (max gap ${this.prev.maxGapPct.toFixed(2)}% < floor, ${this.prev.dur.toFixed(0)} s)`;
    else if (!canEnter) cy.skipped = "outside entry window";
    else if (this.open) cy.skipped = "already in a trade";
    else if (P.chopMax != null && recent > P.chopMax) cy.skipped = `chop pause (${recent} crosses in ${P.chopMin} min)`;
    else if (P.costMult != null && this.histConf.length >= CYCLE_TUNE.histMin) {
      const prem = (ce + pe) / 2, expGap = (median(this.histConf) / 100) * prem, cost = costPerShare(prem, this.lot);
      if (expGap < P.costMult * cost) cy.skipped = `cost filter (typical gap ${expGap.toFixed(2)} < ${P.costMult} × cost ${cost.toFixed(2)})`;
    }
    if (cy.skipped) return [];
    cy.pending = true;
    if (cy.gap0 >= P.entryDead * deadBand(ce, pe)) return this.enter(cy, o, canEnter, priceOf);
    return [];
  }

  /** The point-1 buy (at the cross, or once the gap has opened to entryDead dead bands), after the v4 checks. */
  private enter(cy: Cycle, o: Obs, canEnter: boolean, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    cy.pending = false;
    const P = this.params;
    if (!canEnter) { cy.skipped = "outside entry window"; return []; }
    if (P.dirSec != null) {
      const past = this.futs.find((x) => x.t >= o.t - P.dirSec! * 1000);
      const move = past && o.future > 0 ? o.future - past.f : 0;
      if (!(cy.side * move > 0)) { cy.skipped = `direction (future ${move >= 0 ? "+" : ""}${move.toFixed(2)} in ${P.dirSec} s vs ${cy.topKind})`; return []; }
    }
    if (P.maxHalfSpreadPct != null) {
      const h = this.typicalHalfPct(cy.topId);
      if (h != null && h > P.maxHalfSpreadPct) { cy.skipped = `spread (half ${h.toFixed(2)}% > ${P.maxHalfSpreadPct}%)`; return []; }
    }
    const q = priceOf(cy.topId);
    if (!q || !(q.ltp > 0)) return [];
    const late = o.t > cy.t0 ? `, entered at ${P.entryDead} dead bands` : "";
    return [this.openTrade("A", "1", cy, cy.topKind, cy.topId, q, o.t, `point 1: cross, ${cy.topKind} on top (gap ${cy.gap0.toFixed(2)}${late})`)];
  }

  /** Point 2/3: gap stopped widening and pulled back by the adaptive fraction of its running max. */
  private checkPeak(cy: Cycle, gap: number, db: number, o: Obs, canEnter: boolean, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    const T = CYCLE_TUNE;
    if (!(cy.midAtMax > 0) || o.t <= cy.tMax) return [];
    const maxPct = (100 * cy.maxGap) / cy.midAtMax;
    if (maxPct < smallFloorPct(this.hist, cy.midAtMax, this.lot, this.params.smallFrac)) return [];
    const f = confirmFrac(this.hist, maxPct, this.params.fixedF);
    const pull = cy.maxGap - gap;
    if (pull < f * cy.maxGap || pull < T.confMinDead * db) return [];
    cy.p23Ts = o.t; cy.p23PeakTs = cy.tMax; cy.p23Gap = cy.maxGap; cy.gapPctile = this.hist.length >= T.histMin ? percentile(this.hist, maxPct) : null;
    const out: CycleTrade[] = [];
    if (this.open) {
      const held = priceOf(this.open.securityId);
      if (held && held.ltp > 0) { const tr = this.open; this.close(tr, held, o.t, "point-2", "2"); out.push(tr); }
    }
    // v3: no point-3 buy. The bot stays flat until the next cross (the new point 1).
    void canEnter;
    return out;
  }

  private finish(cy: Cycle, t: number) {
    cy.endTs = t;
    const pct = cy.midAtMax > 0 ? (100 * cy.maxGap) / cy.midAtMax : 0;
    const dur = (t - cy.t0) / 1000;
    if (cy.gapPctile == null && this.hist.length >= CYCLE_TUNE.histMin) cy.gapPctile = percentile(this.hist, pct);
    const floor = smallFloorPct(this.hist, cy.midAtMax, this.lot, this.params.smallFrac);
    this.prev = { dur, maxGapPct: pct, small: pct < floor && dur < CYCLE_TUNE.memMinDurSec };
    if (pct > 0) { this.hist.push(pct); if (this.hist.length > CYCLE_TUNE.histMax) this.hist.shift(); }
    if (pct > 0 && cy.p23Ts != null) { this.histConf.push(pct); if (this.histConf.length > CYCLE_TUNE.histMax) this.histConf.shift(); }
    this.cyc = null;
  }

  private learn(q: LegQuote, now: number) {
    if (!q.id || !quoteFresh(q.quote, now) || !(q.ltp > 0)) return;
    const half = (50 * (q.quote!.ask - q.quote!.bid)) / ((q.quote!.ask + q.quote!.bid) / 2);
    if (!(half >= 0 && half < 10)) return;
    const prev = this.halfSpread.get(q.id);
    this.halfSpread.set(q.id, prev == null ? half : prev * 0.95 + half * 0.05);
  }
  private openTrade(leg: "A" | "B", point: EntryPoint, cy: Cycle, kind: "CE" | "PE", id: string, q: LegQuote, t: number, reason: string): CycleTrade {
    const tr: CycleTrade = {
      id: `${STRATEGY_ID}|${this.symbol}|${t}|${leg}|${++this.seq}`,
      strategy: STRATEGY_ID, ruleVer: RULE_VER, symbol: this.symbol, leg, kind, securityId: id, strike: cy.strike, lot: this.lot,
      circleTs: cy.t0, entryTs: t, entryLtp: q.ltp, entryFill: fillPrice(q.ltp, "buy", q.quote, t, this.typicalHalfPct(id)), entryPoint: point,
      fillEst: !quoteFresh(q.quote, t), status: "open", reason, dte: this.profile.dte, dayType: this.profile.dayType,
    };
    if (leg === "A") cy.aDone = false; else cy.bDone = true;
    this.open = tr; this.trades.push(tr);
    return tr;
  }
  private close(tr: CycleTrade, q: LegQuote, t: number, why: string, point: ExitPoint) {
    tr.exitTs = t; tr.exitLtp = q.ltp; tr.exitFill = fillPrice(q.ltp, "sell", q.quote, t, this.typicalHalfPct(tr.securityId)); tr.exitWhy = why; tr.exitPoint = point; tr.status = "closed";
    if (!quoteFresh(q.quote, t)) tr.fillEst = true;
    tr.pnlApp = (tr.exitLtp - tr.entryLtp) * tr.lot - APP_BROKERAGE;
    tr.costReal = statutory(tr.entryFill * tr.lot, tr.exitFill * tr.lot);
    tr.pnlReal = (tr.exitFill - tr.entryFill) * tr.lot - tr.costReal;
    if (this.open === tr) this.open = null;
    if (tr.leg === "A" && this.cyc) this.cyc.aDone = true;
  }
}

/** Parity ATM for NIFTY (weekly options vs monthly future): the strike with the smallest |CE − PE|,
 *  switching only when a neighbour is clearly better (< 80 % of the current |CE − PE|). */
export function parityStrike(pairs: { strike: number; ce: number; pe: number }[], current: number | null): number | null {
  let best: number | null = null, bd = Infinity, cur = Infinity;
  for (const x of pairs) {
    if (!(x.ce > 0 && x.pe > 0)) continue;
    const v = Math.abs(x.ce - x.pe);
    if (x.strike === current) cur = v;
    if (v < bd) { bd = v; best = x.strike; }
  }
  if (current != null && Number.isFinite(cur) && bd >= 0.8 * cur) return current;
  return best;
}

/**
 * NIFTY subscription window for cycle-speed (the desk's own ATM is unchanged: this only decides which
 * option legs get subscribed). Weekly parity forward from any priced pair: F = K + CE − PE; the weekly
 * ATM is the chain strike nearest F. Keep the previous centre until another strike is closer to F by
 * >= NIFTY_PARITY_BAND x strike step (hysteresis, like pickAtm's band 0.2).
 */
export const NIFTY_PARITY_WING = 4;
/** NIFTY future-anchored desk subscription wing: ATM ± 4 (9 strikes: ATM + 4 above + 4 below). */
export const NIFTY_DESK_WING = 4;
export const NIFTY_PARITY_BAND = 0.5;

export function parityForward(pairs: { strike: number; ce: number; pe: number }[]): number | null {
  const fs = pairs.filter((x) => x.strike > 0 && x.ce > 0 && x.pe > 0).map((x) => x.strike + x.ce - x.pe).sort((a, b) => a - b);
  if (!fs.length) return null;
  const m = Math.floor(fs.length / 2);
  return fs.length % 2 ? fs[m]! : (fs[m - 1]! + fs[m]!) / 2;
}

function stepOf(sorted: number[]): number {
  let s = Infinity;
  for (let i = 1; i < sorted.length; i++) { const d = sorted[i]! - sorted[i - 1]!; if (d > 0 && d < s) s = d; }
  return Number.isFinite(s) ? s : 50;
}

export function parityCentre(strikes: number[], forward: number | null, current: number | null, band = NIFTY_PARITY_BAND): number | null {
  if (forward == null || !(forward > 0) || !strikes.length) return current;
  const sorted = [...new Set(strikes)].sort((a, b) => a - b);
  let nearest = sorted[0]!;
  for (const s of sorted) if (Math.abs(s - forward) < Math.abs(nearest - forward)) nearest = s;
  if (current == null || !sorted.includes(current) || nearest === current) return nearest;
  const gain = Math.abs(forward - current) - Math.abs(forward - nearest);
  return gain >= band * stepOf(sorted) ? nearest : current;
}

/**
 * Strikes NIFTY should subscribe: the desk's future-anchored ATM±2 (unchanged, so the old desk keeps its
 * legs) plus parity ATM±4. Legs are only ever added by the watcher, so the set grows as the centre drifts.
 */
export function niftyWindow(strikes: number[], futureAnchor: number, parity: number | null, deskWing = 2, parityWing = NIFTY_PARITY_WING): number[] {
  const want = new Set(windowStrikes(strikes, futureAnchor, deskWing));
  if (parity != null && parity > 0) for (const s of windowStrikes(strikes, parity, parityWing)) want.add(s);
  return [...want].sort((a, b) => a - b);
}

export type ChainRow = { strike: number; ce: string; pe: string };

/**
 * Strike -> CE/PE ids from the option legs a run already follows. Used when the run has no full chain
 * (the Dhan option-chain call gave none): the watcher can still centre a window on what it holds, and the
 * desk's own ATM±2 keeps working. A strike needs both legs.
 */
export function chainFromLegs(legs: Iterable<[string, { kind: string; strike: number }]>): ChainRow[] {
  const by = new Map<number, { ce?: string; pe?: string }>();
  for (const [id, leg] of legs) {
    if (leg.kind !== "CE" && leg.kind !== "PE") continue;
    const row = by.get(leg.strike) ?? {};
    if (leg.kind === "CE") row.ce = id; else row.pe = id;
    by.set(leg.strike, row);
  }
  return [...by].filter(([, r]) => r.ce && r.pe).map(([strike, r]) => ({ strike, ce: r.ce!, pe: r.pe! })).sort((a, b) => a.strike - b.strike);
}

/** NIFTY weekly option ids of one expiry from Dhan's instrument-master rows (OPTIDX, underlying exactly NIFTY). */
export function niftyChainFromRows(rows: ((name: string) => string)[], expiry: string): ChainRow[] {
  const by = new Map<number, { ce?: string; pe?: string }>();
  for (const col of rows) {
    if (col("SEM_EXM_EXCH_ID") !== "NSE" || col("SEM_INSTRUMENT_NAME") !== "OPTIDX") continue;
    if ((col("SEM_TRADING_SYMBOL").split("-")[0] ?? "") !== "NIFTY") continue;
    if (col("SEM_EXPIRY_DATE").slice(0, 10) !== expiry) continue;
    const id = col("SEM_SMST_SECURITY_ID"), type = col("SEM_OPTION_TYPE"), strike = Number(col("SEM_STRIKE_PRICE"));
    if (!/^\d+$/.test(id) || (type !== "CE" && type !== "PE") || !(strike > 0)) continue;
    const row = by.get(strike) ?? {};
    if (type === "CE") row.ce = id; else row.pe = id;
    by.set(strike, row);
  }
  return [...by].filter(([, r]) => r.ce && r.pe).map(([strike, r]) => ({ strike, ce: r.ce!, pe: r.pe! })).sort((a, b) => a.strike - b.strike);
}

/** The once-a-minute line that says why the parity window is (or is not) where it is. */
export function parityCheckLine(d: { symbol: string; chain: number; pairs: number; forward: number | null; centre: number | null; subscribed: number[]; anchor: number; source: string }): string {
  const f = d.forward == null ? "n/a" : d.forward.toFixed(2);
  return `[cycle-speed] ${d.symbol} parity check: chain ${d.chain} strikes (${d.source}), priced pairs ${d.pairs}, forward ${f}, centre ${d.centre ?? "n/a"}, future ${d.anchor > 0 ? d.anchor.toFixed(2) : "0 (no price yet)"}, subscribed strikes [${d.subscribed.join(",")}]`;
}
