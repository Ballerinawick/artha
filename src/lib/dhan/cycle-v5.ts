/**
 * cycle-speed v5 "point 3 -> next point 2" (PAPER ONLY; the owner's hand drawing of 2026-12-14).
 *
 * One CE/PE pair, gap = top leg − bottom leg (always ≥ 0 inside a cycle, by definition of "top").
 *   1   = a real CE/PE cross (sign change of CE − PE beyond the dead band). Nothing is bought here.
 *   2/3 = the cycle's maximum expansion. Top leg = point 2, bottom leg = point 3.
 *         ENTRY at 3: buy the bottom (cheaper) leg.
 *   4/1 = the next cross. The bought leg is held through it and becomes the next cycle's TOP leg.
 *   next 2 = EXIT: sell it at the next cycle's maximum expansion, and in the same step buy that cycle's
 *         bottom leg (its point 3). So from the first point 3 of the day it switches once per cycle.
 *
 * LIVE MAX-EXPANSION DETECTION (causal, no history, no hindsight):
 *   - per cycle: running max of the gap and its time, reset at every cross of the pair;
 *   - noise of the pair, live: EWMA (α = NOISE_ALPHA) of |Δgap| between consecutive observations that carry new
 *     information (a newer tick or quote on either leg; a frozen feed never lowers it), seeded at the cycle start from the same EWMA of today's earlier observations (never
 *     another day). Bid/ask noise = (spread CE + spread PE) / 2 from the CURRENT quotes;
 *   - θ = max(k × max(noise, bid/ask noise), floorTicks × ₹0.05);
 *   - the peak is confirmed at the first observation where (running max − gap) ≥ θ, and only once the gap
 *     really expanded after the cross (running max − gap at the cross ≥ θ). A decision at time t reads
 *     only observations ≤ t (tested: a prefix of a series gives the same decisions).
 *   - one action set per cycle: after the confirmation nothing happens until the next cross.
 *
 * GUARD (the only filter): the point-3 entry is skipped when the cycle's max gap is smaller than the live
 * round-trip cost of the switch on the bottom leg: (ask − bid) + charges(₹20/order, STT, NSE, SEBI, stamp, GST)
 * per share. The exit at point 2 is never skipped. Counted in stats.costSkips.
 *
 * EDGE CASES (decisions):
 *   - ATM change: a cycle stays on its own pair (an ATM move never ends it); a real cross on the new ATM
 *     pair ends it and starts the next cycle there. A held leg keeps its own contract until its exit:
 *     it is sold at the first confirmed max expansion where its kind (CE/PE) is the top kind. If after an
 *     ATM change the held kind is the BOTTOM kind of the new cycle, it is held (it already is "the bottom
 *     leg"); no second leg is bought.
 *   - stale quotes: nothing is decided on a contract whose last tick/quote is older than staleMs (5 s);
 *     a confirmed action waiting on a stale leg is retried on the next fresh observation of the same cycle.
 *   - both legs moving the same way: only the gap matters (no cross, no peak while the gap is flat).
 *   - a cross exactly at equal prices (gap 0) is inside the dead band: the side changes only beyond it.
 *   - duplicate or out-of-order observations (same or older t) are ignored.
 *   - 15:15 IST square-off (flat at the first fresh quote from 15:15; forced at the last known price,
 *     marked est, at 15:29); entries 09:30–15:00 IST, 13:30 on an expiry day; after the last entry a peak still
 *     sells the held leg but buys nothing.
 *   - restart: the server restores today's open v5 paper row into engine.open before the first step
 *     (restoreOpen), so nothing is bought twice; its exit is the next qualifying point 2.
 *   - optional disaster stop (stopPct, OFF by default): sell when the held leg's LTP ≤ entry × (1 − stopPct %).
 *
 * ANGLE OF EXPANSION (information only; it never changes an entry or exit): see CycleShape.
 */
import {
  APP_BROKERAGE, CYCLE_TUNE, STRATEGY_ID, dayProfile, deadBand, fillPrice, quoteFresh, statutory,
  type Cycle, type CycleTrade, type DayProfile, type ExitPoint, type LegQuote, type Obs, type Quote,
} from "./cycle-speed.ts";
import { VolumeForceTracker, type VolumeForceSnap } from "./volume-force.ts";

export const RULE_VER_V5 = "v5";

export type V5Params = {
  /** Confirmation threshold θ = max(k × noise, floorTicks × tick). */
  k: number;
  floorTicks: number;
  tick: number;
  /** Skip the point-3 entry when max gap < live round-trip cost of the switch (true = on). */
  costGuard: boolean;
  /** Never act on a contract whose newest tick/quote is older than this. */
  staleMs: number;
  /** Optional disaster stop in % of the entry LTP (null = off). */
  stopPct: number | null;
  /** Separation band of a cross: the side of a pair flips only when the other leg leads by
   *  max(dead band, sepK × max(live gap noise, live bid/ask noise)). Re-touches inside the band never start a cycle. 0 = dead band only. */
  sepK: number;
  /** Peak confirmation also needs the pull-back to hold this many seconds with no new max (0 = at the first tick). */
  confHoldSec: number;
  /** Pull-back must also be ≥ this share of the cycle's widening so far (maxGap − gap at the cross); 0 = off. */
  confRetrace: number;
  /** Pull-back must also be ≥ this multiple of the deepest dip this cycle already recovered from; 0 = off. */
  confSwing: number;
};
/** k chosen on the recorded 1 s ticks (TRAIN 2026-12-07/08, see scripts/v5-replay.ts and the report). */
export const V5_K = 6;
export const V5_PARAMS: V5Params = { k: V5_K, floorTicks: 2, tick: 0.05, costGuard: true, staleMs: 5_000, stopPct: null, sepK: 0, confHoldSec: 0, confRetrace: 0, confSwing: 0 };
/** Per instrument defaults over V5_PARAMS. NIFTY (chosen on TRAIN 2026-12-02..04, checked on 12-07..15 and the 30-day bars,
 *  see scripts/v5b-study.ts): the cross needs a separation band of 6 × live noise (no cycles from wiggles around CE = PE),
 *  and the peak needs a pull-back of ≥ θ and ≥ 40 % of the widening that holds 10 s. Stocks: unchanged (no consistent gain). */
export const V5_SYMBOL_PARAMS: Record<string, Partial<V5Params>> = { NIFTY: { sepK: 6, confHoldSec: 10, confRetrace: 0.4 } };
export const NOISE_ALPHA = 0.1;
const FORCE_FLAT_MIN = 15 * 60 + 29;

/** Angle of expansion, all causal (known at the confirmation tick; the closing part at the cycle's end).
 *  Degrees are zoom-free: the gap is measured in % of the cycle's premium at the cross (average of CE and PE),
 *  time in minutes, and ANGLE_UNIT (10) % of premium per minute = 45°: angle = atan((Δgap% / Δmin) / 10). */
export type CycleShape = {
  /** Prices of the top and bottom legs at the cross, at the peak; the average premium at the cross. */
  top0: number; bot0: number; mid0: number;
  topPeak: number | null; botPeak: number | null;
  /** The top and bottom prices at the confirmed peak (point 2 / point 3), frozen at confirmation. topPeak / botPeak keep following later, wider gaps of the same cycle. */
  p23Top: number | null; p23Bot: number | null;
  /** Seconds from the cross to the peak. */
  tPeakSec: number | null;
  /** ₹ per second, cross -> peak (bottom usually negative). */
  topSlope: number | null; botSlope: number | null;
  /** % of the premium at the cross per minute. */
  topSlopePctMin: number | null; botSlopePctMin: number | null;
  /** d|CE − PE|/dt cross -> peak, ₹ per second, and its angle in degrees. */
  gapRate: number | null; riseAngleDeg: number | null;
  /** Peak -> end of the cycle (next cross / end): ₹ per second of narrowing, and its angle. */
  closeRate: number | null; closeAngleDeg: number | null;
  /** Opening angle (information only), see openingAngles(): CE and PE each from the cross to the peak at a fixed 1 ₹ = 1 minute,
   *  signed (CE up = +, PE down = −), and the total opening |CE| + |PE|. */
  ceAngleDeg: number | null; peAngleDeg: number | null; openAngleDeg: number | null;
  /** Where the lines really met: the last sign change of CE − PE before this cycle started (time, average price). */
  crossTs: number; crossPx: number;
  /** Live causal Volume-as-Force bounce & weight metrics frozen at 2/3 confirmation (null when volume is absent). */
  volForce?: number | null; bounceWeight?: number | null; predBouncePx?: number | null; volLabel?: string | null;
};

export type V5Info = {
  pairKey: string;
  theta: number | null;
  noise: number;
  /** Live gap noise at the confirmation. */
  confGap: number | null;
  /** The v5 actions of this cycle (point 3 entry, the exit of the held leg at this cycle's point 2). */
  entry: { tradeId: string; ts: number; kind: "CE" | "PE"; ltp: number; fill: number } | null;
  exit: { tradeId: string; ts: number; kind: "CE" | "PE"; ltp: number; fill: number; pnlReal: number; pnlApp: number } | null;
  /** The action set found at the confirmation is not done yet (a stale leg). */
  pending: boolean;
  /** Last gap seen on the pair (for the closing rate). */
  lastGap: number;
  lastT: number;
  /** The gap pulled back by θ before it had widened by θ after the cross (counted once; not a peak). */
  noExpansion?: boolean;
  /** Smart confirmation state: since when the pull-back holds, the dip since the last new max, the deepest recovered dip. */
  pullSince?: number | null;
  dipNow?: number;
  dipRecovered?: number;
};
export type V5Cycle = Cycle & { shape: CycleShape; v5: V5Info };

export type V5Stats = { cycles: number; peaks: number; entries: number; exits: number; costSkips: number; windowSkips: number; staleDefers: number; heldBottom: number; noExpansion: number };

const keyOf = (ce: string, pe: string) => ce + "|" + pe;
/** Angle scale: ANGLE_UNIT % of the premium per minute = 45° (zoom-free). 10 keeps typical ATM cycles (5–30 %/min) mid-scale. */
export const ANGLE_UNIT = 10;
export const deg = (pctPerMin: number) => (Math.atan(pctPerMin / ANGLE_UNIT) * 180) / Math.PI;

/** Fixed scale of the opening angle: ₹ of price that count as 1 minute of time (independent of any zoom). Stocks 1 ₹ = 1 min;
 *  NIFTY ₹30 = 1 min (at 1 ₹ = 1 min every NIFTY leg sat near 85°: legs move ~₹11/min at the peak). */
export const OPEN_ANGLE_RS_PER_MIN = 1;
export const OPEN_ANGLE_RS_PER_MIN_NIFTY = 30;
export const angleScaleOf = (symbol: string) => (symbol === "NIFTY" ? OPEN_ANGLE_RS_PER_MIN_NIFTY : OPEN_ANGLE_RS_PER_MIN);
/**
 * The opening angle of a cycle, measured from the cross (point 1) with the horizontal to the right = 0°.
 * Each leg: angle = atan(Δprice ₹ / Δtime min) from the cross price/time to that leg's price at the peak, at the fixed
 * scale 1 ₹ = 1 min. Signed: a leg that rose is positive, one that fell is negative (the top leg goes up, the bottom one down).
 * open = |CE| + |PE|. Pure and causal: it reads only the cross and the peak the engine already holds. Null for a zero time span.
 */
export function openingAngles(crossPx: number, crossT: number, peakT: number, cePeak: number, pePeak: number, rsPerMin = OPEN_ANGLE_RS_PER_MIN): { ce: number; pe: number; open: number } | null {
  const min = (peakT - crossT) / 60_000;
  if (!(min > 0) || !(crossPx > 0) || !(cePeak > 0) || !(pePeak > 0)) return null;
  const a = (px: number) => (Math.atan(((px - crossPx) / rsPerMin) / min) * 180) / Math.PI;
  const ce = a(cePeak), pe = a(pePeak);
  return { ce, pe, open: Math.abs(ce) + Math.abs(pe) };
}

/** Newest time we heard about a contract (tick or quote). */
export function seenAt(q: LegQuote | undefined): number {
  if (!q) return -Infinity;
  return Math.max(q.t ?? -Infinity, q.quote?.t ?? -Infinity);
}
export function legFresh(q: LegQuote | undefined, now: number, staleMs: number): q is LegQuote {
  return !!q && q.ltp > 0 && now - seenAt(q) <= staleMs;
}
/** Live round-trip cost per share of buying this leg now and selling it later: spread + charges. */
export function switchCost(q: LegQuote, lot: number, now: number, typicalHalfPct: number | null): number {
  const ltp = q.ltp;
  const spread = quoteFresh(q.quote, now) ? Math.max(0, q.quote!.ask - q.quote!.bid) : 2 * ltp * ((typicalHalfPct ?? CYCLE_TUNE.fallbackHalfSpreadPct) / 100);
  return spread + statutory(ltp * lot, ltp * lot) / lot;
}

/** Per-symbol v5 engine. Same surface as CycleEngine where the server, the cycle log and the replays read it. */
export class V5Engine {
  readonly symbol: string;
  readonly lot: number;
  readonly params: V5Params;
  readonly ruleVer = RULE_VER_V5;
  cyc: V5Cycle | null = null;
  open: CycleTrade | null = null;
  trades: CycleTrade[] = [];
  /** Finished cycles' max gap % (read by the cycle log's "small" flag only; never by a v5 rule). */
  hist: number[] = [];
  profile: DayProfile = dayProfile(99);
  stats: V5Stats = { cycles: 0, peaks: 0, entries: 0, exits: 0, costSkips: 0, windowSkips: 0, staleDefers: 0, heldBottom: 0, noExpansion: 0 };
  /** False until the server has restored today's open row (no entry before that: no double buy after a restart). */
  entriesReady = true;
  private sides = new Map<string, number>();
  private noise = new Map<string, { n: number; last: number; seen: number }>();
  private halfSpread = new Map<string, number>();
  /** Per pair: the sign of CE − PE and where it last changed (time, average price). */
  private zero = new Map<string, { sgn: number; t: number; mid: number }>();
  private volForce = new VolumeForceTracker();
  private lastT = -Infinity;
  private seq = 0;
  constructor(symbol: string, lot: number, params: Partial<V5Params> = {}) {
    this.symbol = symbol; this.lot = lot; this.params = { ...V5_PARAMS, ...(V5_SYMBOL_PARAMS[symbol] ?? {}), ...params };
  }
  setProfile(p: DayProfile) { this.profile = p; }
  /** A new trading day: no cycle, side or noise carries over (an open trade is closed by the 15:15 square-off before). */
  newDay() { this.cyc = null; this.open = null; this.sides.clear(); this.noise.clear(); this.zero.clear(); this.volForce.resetDay(); this.lastT = -Infinity; }
  seedHistory(pcts: number[]) { this.hist = pcts.filter((x) => Number.isFinite(x) && x > 0).slice(-CYCLE_TUNE.histMax); }
  typicalHalfPct(id: string): number | null { return this.halfSpread.get(id) ?? null; }
  /** After a restart: today's open v5 paper trade becomes the held leg again (its row id is kept). */
  restoreOpen(tr: CycleTrade) {
    if (this.open) return;
    this.open = { ...tr, status: "open" };
    this.trades.push(this.open);
  }

  step(o: Obs, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    if (!(o.t > this.lastT)) return []; // duplicate / out of order
    this.lastT = o.t;
    const T = CYCLE_TUNE, P = this.params;
    const out: CycleTrade[] = [];
    for (const q of [o.ce, o.pe]) this.learn(q, o.t);
    // square-off and the optional disaster stop
    if (this.open) {
      const held = priceOf(this.open.securityId);
      if (o.minute >= T.flatMin) {
        if (legFresh(held, o.t, P.staleMs)) out.push(this.close(this.open, held, o.t, "flat 15:15", "flat"));
        else if (o.minute >= FORCE_FLAT_MIN && (priceOf(this.open.securityId)?.ltp ?? 0) > 0) out.push(this.close(this.open, priceOf(this.open.securityId)!, o.t, "flat (forced at the last known price, quote stale)", "flat", true));
      } else if (P.stopPct != null && legFresh(held, o.t, P.staleMs) && held.ltp <= this.open.entryLtp * (1 - P.stopPct / 100)) {
        out.push(this.close(this.open, held, o.t, "disaster stop " + P.stopPct + "%", "stop"));
      }
    }
    const atmKey = o.ce.id && o.pe.id ? keyOf(o.ce.id, o.pe.id) : "";
    const cy = this.cyc;
    if (cy) {
      const ce = priceOf(cy.ceId), pe = priceOf(cy.peId);
      if (legFresh(ce, o.t, P.staleMs) && legFresh(pe, o.t, P.staleMs)) {
        const d = ce.ltp - pe.ltp;
        this.zeroObs(cy.v5.pairKey, ce.ltp, pe.ltp, o.t);
        this.noiseObs(cy.v5.pairKey, cy.side * d, Math.max(seenAt(ce), seenAt(pe)));
        const db = this.band(cy.v5.pairKey, ce, pe, o.t);
        const crossed = (cy.side > 0 && d <= -db) || (cy.side < 0 && d >= db);
        if (crossed) {
          this.finish(cy, o.t, cy.side * d);
          this.sides.set(cy.v5.pairKey, -cy.side);
          if (cy.v5.pairKey === atmKey) this.begin(o, ce, pe);
        } else {
          const gap = cy.side * d;
          cy.v5.lastGap = gap; cy.v5.lastT = o.t;
          if (gap > cy.maxGap) {
            if (cy.p23Ts == null) { cy.v5.dipRecovered = Math.max(cy.v5.dipRecovered ?? 0, cy.v5.dipNow ?? 0); cy.v5.dipNow = 0; cy.v5.pullSince = null; }
            cy.maxGap = gap; cy.tMax = o.t; cy.midAtMax = (ce.ltp + pe.ltp) / 2;
            cy.shape.topPeak = cy.side > 0 ? ce.ltp : pe.ltp; cy.shape.botPeak = cy.side > 0 ? pe.ltp : ce.ltp;
          }
          const vf = this.volForce.observe({ pairKey: cy.v5.pairKey, side: cy.side, ceId: cy.ceId, peId: cy.peId, ceVol: ce.volume, peVol: pe.volume, gap, maxGap: cy.maxGap, t: o.t });
          if (cy.p23Ts == null) {
            const theta = this.theta(cy.v5.pairKey, ce, pe, o.t);
            const pull = cy.maxGap - gap;
            cy.v5.dipNow = Math.max(cy.v5.dipNow ?? 0, pull);
            // smart threshold: causal live volume-force multiplier (strictly 1.0 when volume is absent; bounded [0.80, 1.20] when live)
            const need = Math.max(theta * vf.thetaMult, P.confRetrace * (cy.maxGap - cy.gap0), P.confSwing * (cy.v5.dipRecovered ?? 0));
            cy.v5.theta = need;
            if (pull >= need && o.t > cy.tMax) {
              if (cy.maxGap - cy.gap0 >= theta) {
                if (cy.v5.pullSince == null) cy.v5.pullSince = o.t;
                if (o.t - cy.v5.pullSince >= P.confHoldSec * 1000) this.confirm(cy, o, gap, vf);
              } else if (!cy.v5.noExpansion) { cy.v5.noExpansion = true; this.stats.noExpansion++; } // not a peak yet: the gap never widened
            } else cy.v5.pullSince = null;
          }
          if (cy.v5.pending) out.push(...this.act(cy, o, priceOf));
        }
      } else if (cy.v5.pending) this.stats.staleDefers++;
      // The ATM moved away from the cycle's pair: a real cross on the current ATM pair ends this cycle and starts the next.
      if (this.cyc === cy && atmKey && atmKey !== cy.v5.pairKey && legFresh(o.ce, o.t, P.staleMs) && legFresh(o.pe, o.t, P.staleMs)) {
        this.zeroObs(atmKey, o.ce.ltp, o.pe.ltp, o.t);
        this.noiseObs(atmKey, o.ce.ltp - o.pe.ltp, Math.max(seenAt(o.ce), seenAt(o.pe)));
        if (this.sideCross(atmKey, o.ce, o.pe, o.t)) {
          this.finish(cy, o.t, cy.v5.lastGap);
          this.begin(o, o.ce, o.pe);
        }
      }
      return out;
    }
    if (!atmKey || !legFresh(o.ce, o.t, P.staleMs) || !legFresh(o.pe, o.t, P.staleMs)) return out;
    this.zeroObs(atmKey, o.ce.ltp, o.pe.ltp, o.t);
    this.noiseObs(atmKey, o.ce.ltp - o.pe.ltp, Math.max(seenAt(o.ce), seenAt(o.pe)));
    if (this.sideCross(atmKey, o.ce, o.pe, o.t)) this.begin(o, o.ce, o.pe);
    return out;
  }

  /** Watches a pair's side; true on a real sign change (beyond the dead band) after a known side. */
  private sideCross(key: string, ceQ: LegQuote, peQ: LegQuote, now: number): boolean {
    const ce = ceQ.ltp, pe = peQ.ltp;
    const side = this.sides.get(key) ?? 0, d = ce - pe, db = this.band(key, ceQ, peQ, now);
    if (side === 0) { if (Math.abs(d) >= db) this.sides.set(key, Math.sign(d)); return false; }
    if ((side > 0 && d <= -db) || (side < 0 && d >= db)) { this.sides.set(key, -side); return true; }
    return false;
  }

  /** Live |Δgap| EWMA of a pair (today only), updated only when one of its legs brought new information (a tick or
   *  quote newer than the last update), so a frozen feed never shrinks θ. x = CE − PE (or the gap; only |x| is used). */
  private noiseObs(key: string, x: number, seen: number) {
    const z = this.noise.get(key);
    const ax = Math.abs(x);
    if (!z) { this.noise.set(key, { n: 0, last: ax, seen }); return; }
    if (!(seen > z.seen)) return;
    z.seen = seen;
    const dlt = Math.abs(ax - z.last);
    z.n = z.n === 0 ? dlt : z.n * (1 - NOISE_ALPHA) + dlt * NOISE_ALPHA;
    z.last = ax;
  }
  /** Cross band of a pair now: max(dead band, sepK × max(gap noise, bid/ask noise)). sepK 0 = the plain dead band. */
  band(key: string, ce: LegQuote, pe: LegQuote, now: number): number {
    const db = deadBand(ce.ltp, pe.ltp), P = this.params;
    if (!(P.sepK > 0)) return db;
    const n = this.noise.get(key)?.n ?? 0;
    const ba = quoteFresh(ce.quote, now) && quoteFresh(pe.quote, now) ? ((ce.quote!.ask - ce.quote!.bid) + (pe.quote!.ask - pe.quote!.bid)) / 2 : 0;
    return Math.max(db, P.sepK * Math.max(n, ba));
  }
  /** Remembers where CE − PE last changed sign on a pair (the point where the lines met). */
  private zeroObs(key: string, ce: number, pe: number, t: number) {
    const d = ce - pe, sgn = d > 0 ? 1 : d < 0 ? -1 : 0, z = this.zero.get(key);
    if (!z) { this.zero.set(key, { sgn, t, mid: (ce + pe) / 2 }); return; }
    if (sgn !== z.sgn && sgn !== 0) { z.t = t; z.mid = (ce + pe) / 2; z.sgn = sgn; }
    else if (sgn === 0) { z.t = t; z.mid = (ce + pe) / 2; }
  }
  private theta(key: string, ce: LegQuote, pe: LegQuote, now: number): number {
    const P = this.params;
    const n = this.noise.get(key)?.n ?? 0;
    const ba = quoteFresh(ce.quote, now) && quoteFresh(pe.quote, now) ? ((ce.quote!.ask - ce.quote!.bid) + (pe.quote!.ask - pe.quote!.bid)) / 2 : 0;
    return Math.max(P.k * Math.max(n, ba), P.floorTicks * P.tick);
  }

  /** Point 1 on the pair of (ce, pe). */
  private begin(o: Obs, ce: LegQuote, pe: LegQuote) {
    const d = ce.ltp - pe.ltp, topIsCe = d > 0, mid = (ce.ltp + pe.ltp) / 2;
    const key = keyOf(ce.id, pe.id);
    this.sides.set(key, topIsCe ? 1 : -1);
    const z = this.zero.get(key);
    const crossTs = z && z.t <= o.t ? z.t : o.t, crossPx = z && z.t <= o.t ? z.mid : mid;
    const strike = key === keyOf(o.ce.id, o.pe.id) ? o.strike : (this.cyc?.strike ?? o.strike);
    const cy: V5Cycle = {
      t0: o.t, k0: o.t, strike, ceId: ce.id, peId: pe.id,
      topId: topIsCe ? ce.id : pe.id, botId: topIsCe ? pe.id : ce.id, topKind: topIsCe ? "CE" : "PE", side: topIsCe ? 1 : -1,
      gap0: Math.abs(d), maxGap: Math.abs(d), tMax: o.t, midAtMax: mid,
      p23Ts: null, p23PeakTs: null, p23Gap: null, gapPctile: null, prevGapPct: null, prevDurSec: null, endTs: null,
      decided: true, fut0: o.future, botLow: topIsCe ? pe.ltp : ce.ltp, aDone: false, bDone: false,
      shape: {
        top0: topIsCe ? ce.ltp : pe.ltp, bot0: topIsCe ? pe.ltp : ce.ltp, mid0: mid, topPeak: topIsCe ? ce.ltp : pe.ltp, botPeak: topIsCe ? pe.ltp : ce.ltp,
        tPeakSec: null, topSlope: null, botSlope: null, topSlopePctMin: null, botSlopePctMin: null, gapRate: null, riseAngleDeg: null, closeRate: null, closeAngleDeg: null,
        ceAngleDeg: null, peAngleDeg: null, openAngleDeg: null, p23Top: null, p23Bot: null, crossTs, crossPx,
        volForce: null, bounceWeight: null, predBouncePx: null, volLabel: null,
      },
      v5: { pairKey: key, theta: null, noise: this.noise.get(key)?.n ?? 0, confGap: null, entry: null, exit: null, pending: false, lastGap: Math.abs(d), lastT: o.t },
    };
    this.cyc = cy;
    this.volForce.startCycle(key, cy.side, cy.gap0, o.t);
    this.stats.cycles++;
  }

  /** The max expansion of this cycle is confirmed: freeze the shape and queue the action set. */
  private confirm(cy: V5Cycle, o: Obs, gap: number, vf?: VolumeForceSnap) {
    cy.p23Ts = o.t; cy.p23PeakTs = cy.tMax; cy.p23Gap = cy.maxGap; cy.v5.confGap = gap; cy.v5.pending = true;
    this.stats.peaks++;
    const s = cy.shape, sec = (cy.tMax - cy.t0) / 1000;
    s.tPeakSec = sec;
    if (sec > 0 && s.mid0 > 0) {
      s.topSlope = ((s.topPeak ?? s.top0) - s.top0) / sec;
      s.botSlope = ((s.botPeak ?? s.bot0) - s.bot0) / sec;
      s.topSlopePctMin = (100 * 60 * s.topSlope) / s.mid0;
      s.botSlopePctMin = (100 * 60 * s.botSlope) / s.mid0;
      s.gapRate = (cy.maxGap - cy.gap0) / sec;
      s.riseAngleDeg = deg((100 * 60 * s.gapRate) / s.mid0);
    }
    // Opening angle (NIFTY ₹30 = 1 min, stocks ₹1 = 1 min), from where the lines met to the peak: known at this tick, never changes afterwards.
    const topPk = s.topPeak ?? s.top0, botPk = s.botPeak ?? s.bot0;
    s.p23Top = topPk; s.p23Bot = botPk;
    const oa = openingAngles(s.crossPx, s.crossTs, cy.tMax, cy.topKind === "CE" ? topPk : botPk, cy.topKind === "CE" ? botPk : topPk, angleScaleOf(this.symbol));
    if (oa) { s.ceAngleDeg = oa.ce; s.peAngleDeg = oa.pe; s.openAngleDeg = oa.open; }
    if (vf && vf.hasVolume) {
      s.volForce = vf.volForce;
      s.bounceWeight = vf.bounceWeight;
      s.predBouncePx = vf.predBouncePx;
      s.volLabel = vf.volLabel;
    }
  }

  /** Point 2 exit of the held leg and the point 3 entry, as far as the quotes allow now. */
  private act(cy: V5Cycle, o: Obs, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    const P = this.params, T = CYCLE_TUNE;
    const out: CycleTrade[] = [];
    if (this.open) {
      if (this.open.kind !== cy.topKind) {
        // After an ATM change the held kind can be the new cycle's bottom kind: keep holding it.
        if (!cy.skipped) { cy.skipped = "holding " + this.open.kind + " (it is this cycle's bottom kind)"; this.stats.heldBottom++; }
        cy.v5.pending = false;
        return out;
      }
      const held = priceOf(this.open.securityId);
      if (!legFresh(held, o.t, P.staleMs)) { this.stats.staleDefers++; return out; }
      const tr = this.open;
      out.push(this.close(tr, held, o.t, "point 2: max expansion of cycle " + clockOf(cy.t0) + " (gap " + cy.maxGap.toFixed(2) + ")", "2"));
      cy.v5.exit = { tradeId: tr.id, ts: o.t, kind: tr.kind, ltp: tr.exitLtp!, fill: tr.exitFill!, pnlReal: tr.pnlReal!, pnlApp: tr.pnlApp! };
    }
    // point 3 entry
    const canEnter = o.minute >= T.firstEntryMin && o.minute < Math.min(this.profile.lastEntryMin, T.flatMin);
    if (!canEnter) { cy.v5.pending = false; if (!cy.skipped) { cy.skipped = "outside entry window"; this.stats.windowSkips++; } return out; }
    if (!this.entriesReady) { cy.v5.pending = false; if (!cy.skipped) cy.skipped = "waiting for the restart restore"; return out; }
    const bot = priceOf(cy.botId);
    if (!legFresh(bot, o.t, P.staleMs)) { this.stats.staleDefers++; return out; }
    cy.v5.pending = false;
    if (P.costGuard) {
      const cost = switchCost(bot, this.lot, o.t, this.typicalHalfPct(cy.botId));
      if (cy.maxGap < cost) { cy.skipped = "cost guard: max gap " + cy.maxGap.toFixed(2) + " < round trip " + cost.toFixed(2); this.stats.costSkips++; return out; }
    }
    const botKind: "CE" | "PE" = cy.topKind === "CE" ? "PE" : "CE";
    const tr = this.openTrade(cy, botKind, bot, o.t, "point 3: bottom leg at max expansion (gap " + cy.maxGap.toFixed(2) + ", θ " + (cy.v5.theta ?? 0).toFixed(2) + ")");
    cy.v5.entry = { tradeId: tr.id, ts: o.t, kind: botKind, ltp: tr.entryLtp, fill: tr.entryFill };
    out.push(tr);
    return out;
  }

  private finish(cy: V5Cycle, t: number, gapEnd: number) {
    cy.endTs = t;
    cy.v5.pending = false;
    const s = cy.shape;
    const sec = (t - cy.tMax) / 1000;
    if (sec > 0 && cy.p23Ts != null) {
      s.closeRate = (cy.maxGap - gapEnd) / sec;
      s.closeAngleDeg = s.mid0 > 0 ? deg((100 * 60 * s.closeRate) / s.mid0) : null;
    }
    const pct = cy.midAtMax > 0 ? (100 * cy.maxGap) / cy.midAtMax : 0;
    if (pct > 0) { this.hist.push(pct); if (this.hist.length > CYCLE_TUNE.histMax) this.hist.shift(); }
    this.volForce.endCycle();
    this.cyc = null;
  }

  private learn(q: LegQuote, now: number) {
    if (!q.id || !quoteFresh(q.quote, now) || !(q.ltp > 0)) return;
    const half = (50 * (q.quote!.ask - q.quote!.bid)) / ((q.quote!.ask + q.quote!.bid) / 2);
    if (!(half >= 0 && half < 10)) return;
    const prev = this.halfSpread.get(q.id);
    this.halfSpread.set(q.id, prev == null ? half : prev * 0.95 + half * 0.05);
  }
  private openTrade(cy: V5Cycle, kind: "CE" | "PE", q: LegQuote, t: number, reason: string): CycleTrade {
    const id = cy.botId;
    const tr: CycleTrade = {
      id: STRATEGY_ID + "|" + this.symbol + "|" + t + "|B|" + ++this.seq,
      strategy: STRATEGY_ID, ruleVer: RULE_VER_V5, symbol: this.symbol, leg: "B", kind, securityId: id, strike: cy.strike, lot: this.lot,
      circleTs: cy.t0, entryTs: t, entryLtp: q.ltp, entryFill: fillPrice(q.ltp, "buy", q.quote, t, this.typicalHalfPct(id)), entryPoint: "3",
      fillEst: !quoteFresh(q.quote, t), status: "open", reason, dte: this.profile.dte, dayType: this.profile.dayType,
    };
    cy.bDone = true;
    this.open = tr; this.trades.push(tr);
    this.stats.entries++;
    return tr;
  }
  /** Close a trade (also used by replays at the data's end). */
  close(tr: CycleTrade, q: LegQuote, t: number, why: string, point: ExitPoint, est = false): CycleTrade {
    tr.exitTs = t; tr.exitLtp = q.ltp; tr.exitFill = fillPrice(q.ltp, "sell", q.quote, t, this.typicalHalfPct(tr.securityId)); tr.exitWhy = why; tr.exitPoint = point; tr.status = "closed";
    if (est || !quoteFresh(q.quote, t)) tr.fillEst = true;
    tr.pnlApp = (tr.exitLtp - tr.entryLtp) * tr.lot - APP_BROKERAGE;
    tr.costReal = statutory(tr.entryFill * tr.lot, tr.exitFill * tr.lot);
    tr.pnlReal = (tr.exitFill - tr.entryFill) * tr.lot - tr.costReal;
    if (this.open === tr) this.open = null;
    this.stats.exits++;
    return tr;
  }
}

function clockOf(ts: number): string {
  return new Date(ts + 330 * 60_000).toISOString().slice(11, 19);
}

export type { Quote };
