/**
 * cycle-speed v5 "point 3 -> next point 2" (PAPER ONLY; the owner's hand drawing of 2026-12-14 & 2026-12-30).
 *
 * One CE/PE pair per strike, gap = top leg − bottom leg (always ≥ 0 inside a cycle, by definition of "top").
 *   1   = a real CE/PE cross (sign change of CE − PE beyond the separation band). Nothing is bought here.
 *   2/3 = the cycle's first confirmed wide expansion. Top leg = point 2, bottom leg = point 3.
 *         ENTRY at 3: buy 1 lot of the bottom (cheaper) leg (current ATM strike only when flat).
 *   2.1/3.1, 2.2/3.2 = if the gap later widens meaningfully beyond the previous confirmed wide before the next cross
 *         (by ≥ max(addStepMult × θ, round-trip cost)) and pulls back causally, mark 2.1/3.1 (etc.) and add 1 lot
 *         of the SAME leg on the SAME strike up to maxLotsPerPos (paper only), averaging the entry price.
 *   4/1 = the next real cross on that strike.
 *   next 2 = EXIT: sell ALL lots at the new cycle's confirmed point 2, and if this strike is still the current ATM,
 *         buy 1 lot of its point 3 at the same moment.
 *
 * LIVE MAX-EXPANSION DETECTION (strictly causal, no history, no hindsight):
 *   - per strike & cycle: running max of the gap and its time, exposed live as "forming" ②/③ on every tick;
 *   - noise of the pair, live: EWMA (α = NOISE_ALPHA) of |Δgap| between consecutive observations that carry new
 *     information; bid/ask noise = (spread CE + spread PE) / 2 from current quotes;
 *   - θ = max(k × max(noise, bid/ask noise), floorTicks × ₹0.05);
 *   - confirmation at the first observation where pull-back ≥ max(θ × volMult, confRetrace × widening) holds for
 *     confHoldSec seconds. A decision at time t reads only observations ≤ t (prefix invariant).
 */
import {
  APP_BROKERAGE, CYCLE_TUNE, STRATEGY_ID, dayProfile, deadBand, envNum, fillPrice, parityStrike, quoteFresh, statutory,
  type Cycle, type CycleTrade, type DayProfile, type ExitPoint, type LegQuote, type Obs, type Quote, type TradeAdd,
} from "./cycle-speed.ts";
import { VolumeForceTracker, type VolumeForceSnap } from "./volume-force.ts";

export const RULE_VER_V5 = "v5";
/** Extra brokerage + 18% GST per additional averaging buy order (statutory() already counts 1 buy + 1 sell). */
export const EXTRA_ORDER_FEE = 20 * 1.18;

export type StrikePair = { strike: number; ceId: string; peId: string };

export type SubPeak = {
  /** 1 for 2.1/3.1, 2 for 2.2/3.2, etc. */
  index: number;
  label2: string;
  label3: string;
  peakTs: number;
  confTs: number;
  gap: number;
  topPx: number;
  botPx: number;
  fillTs?: number | null;
  fillPx?: number | null;
  addDone?: boolean;
};

export type LiveGapSnap = {
  strike: number;
  ceId: string;
  peId: string;
  topKind: "CE" | "PE" | null;
  currentGap: number;
  maxGap: number;
  tMax: number | null;
  topPeak: number | null;
  botPeak: number | null;
  /** idle = no active cycle yet; forming = before 2/3 lock; locked = 2/3 confirmed; forming_sub = wider than last confirmed peak. */
  status: "idle" | "forming" | "locked" | "forming_sub";
  subIndex: number;
  p23PeakTs: number | null;
  p23ConfTs: number | null;
  p23Gap: number | null;
  subPeaks: SubPeak[];
  t: number;
};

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
  /** Separation band of a cross: sepK × max(live gap noise, live bid/ask noise). 0 = dead band only. */
  sepK: number;
  /** Peak confirmation also needs the pull-back to hold this many seconds with no new max (0 = at the first tick). */
  confHoldSec: number;
  /** Pull-back must also be ≥ this share of the cycle's widening so far (maxGap − gap at the cross); 0 = off. */
  confRetrace: number;
  /** Pull-back must also be ≥ this multiple of the deepest dip this cycle already recovered from; 0 = off. */
  confSwing: number;
  /** Max total lots per paper position (1 = no averaging adds; 2..4 = allow 2.1/3.1 averaging adds). */
  maxLotsPerPos: number;
  /** Max loss in ₹ per paper position (after estimated exit costs). Null = off. After a max-loss exit, no re-entry on that same cycle. */
  maxLossInr: number | null;
  /** Minimum new gap widening above last confirmed peak for 2.1/3.1: max(addStepMult × θ, round-trip cost). */
  addStepMult: number;
  /** Keep an open position locked to its own strike until its own strike's exit, and only open new positions on the current ATM strike. */
  strikeLocked: boolean;
};

/** k chosen on the recorded 1 s ticks (TRAIN 2026-12-07/08, see scripts/v5-replay.ts and the report). */
export const V5_K = 6;
export const V5_PARAMS: V5Params = {
  k: V5_K, floorTicks: 2, tick: 0.05, costGuard: true, staleMs: 5_000, stopPct: null,
  sepK: 0, confHoldSec: 0, confRetrace: 0, confSwing: 0,
  maxLotsPerPos: 1, maxLossInr: null, addStepMult: 1.5, strikeLocked: false,
};

/** Conservative NIFTY paper defaults chosen from the 9-day 1s replay (Dec 2..30):
 *  - maxLotsPerPos: 2 (smallest drawdown among averaging caps 2/3/4; configurable via ARTHA_V5_MAX_LOTS)
 *  - maxLossInr: 3000 (caps worst single position at ~₹3,100 vs -₹13,262 uncapped; configurable via ARTHA_V5_MAX_LOSS_INR)
 *  - strikeLocked: true (open new positions only on current ATM, keep open position on its own strike until its own exit)
 *  Stocks: unchanged (1 lot, no averaging, no maxLossInr). */
export const V5_NIFTY_DEFAULT_MAX_LOTS = 2;
export const V5_NIFTY_DEFAULT_MAX_LOSS_INR = 3000;

export const V5_SYMBOL_PARAMS: Record<string, Partial<V5Params>> = {
  NIFTY: {
    sepK: 6, confHoldSec: 10, confRetrace: 0.4,
    maxLotsPerPos: V5_NIFTY_DEFAULT_MAX_LOTS,
    maxLossInr: V5_NIFTY_DEFAULT_MAX_LOSS_INR,
    addStepMult: 1.5,
    strikeLocked: true,
  },
};

/** Read optional env overrides for NIFTY paper averaging cap and max loss. Stocks ignore these. */
export function v5EnvParams(symbol: string, env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {}): Partial<V5Params> {
  if (symbol !== "NIFTY") return {};
  const out: Partial<V5Params> = {};
  const cap = envNum("ARTHA_V5_MAX_LOTS", env);
  if (cap != null) out.maxLotsPerPos = Math.max(1, Math.min(4, Math.floor(cap)));
  const loss = envNum("ARTHA_V5_MAX_LOSS_INR", env);
  if (loss != null) out.maxLossInr = loss > 0 ? Math.round(loss) : null;
  return out;
}

export const NOISE_ALPHA = 0.1;
const FORCE_FLAT_MIN = 15 * 60 + 29;

export type CycleShape = {
  top0: number; bot0: number; mid0: number;
  topPeak: number | null; botPeak: number | null;
  p23Top: number | null; p23Bot: number | null;
  tPeakSec: number | null;
  topSlope: number | null; botSlope: number | null;
  topSlopePctMin: number | null; botSlopePctMin: number | null;
  gapRate: number | null; riseAngleDeg: number | null;
  closeRate: number | null; closeAngleDeg: number | null;
  ceAngleDeg: number | null; peAngleDeg: number | null; openAngleDeg: number | null;
  crossTs: number; crossPx: number;
  volForce?: number | null; bounceWeight?: number | null; predBouncePx?: number | null; volLabel?: string | null;
};

export type V5Info = {
  pairKey: string;
  theta: number | null;
  noise: number;
  confGap: number | null;
  entry: { tradeId: string; ts: number; kind: "CE" | "PE"; ltp: number; fill: number } | null;
  exit: { tradeId: string; ts: number; kind: "CE" | "PE"; strike?: number; ltp: number; fill: number; pnlReal: number; pnlApp: number } | null;
  pending: boolean;
  lastGap: number;
  lastT: number;
  noExpansion?: boolean;
  pullSince?: number | null;
  dipNow?: number;
  dipRecovered?: number;
  /** Sub-peaks (2.1/3.1, 2.2/3.2, ...) confirmed after the initial 2/3 inside this same cycle. */
  subPeaks?: SubPeak[];
  lastConfGap?: number;
  subMaxGap?: number;
  subTMax?: number;
  subTopPeak?: number | null;
  subBotPeak?: number | null;
  subPullSince?: number | null;
  /** True once a max-loss exit fired on this cycle; blocks any re-entry or add on this same cycle. */
  maxLossHit?: boolean;
};
export type V5Cycle = Cycle & { shape: CycleShape; v5: V5Info };

export type V5Stats = {
  cycles: number; peaks: number; entries: number; adds: number; exits: number;
  costSkips: number; windowSkips: number; staleDefers: number; heldBottom: number; noExpansion: number; maxLossExits: number;
};

const keyOf = (ce: string, pe: string) => ce + "|" + pe;
export const ANGLE_UNIT = 10;
export const deg = (pctPerMin: number) => (Math.atan(pctPerMin / ANGLE_UNIT) * 180) / Math.PI;

export const OPEN_ANGLE_RS_PER_MIN = 1;
export const OPEN_ANGLE_RS_PER_MIN_NIFTY = 30;
export const angleScaleOf = (symbol: string) => (symbol === "NIFTY" ? OPEN_ANGLE_RS_PER_MIN_NIFTY : OPEN_ANGLE_RS_PER_MIN);

export function openingAngles(crossPx: number, crossT: number, peakT: number, cePeak: number, pePeak: number, rsPerMin = OPEN_ANGLE_RS_PER_MIN): { ce: number; pe: number; open: number } | null {
  const min = (peakT - crossT) / 60_000;
  if (!(min > 0) || !(crossPx > 0) || !(cePeak > 0) || !(pePeak > 0)) return null;
  const a = (px: number) => (Math.atan(((px - crossPx) / rsPerMin) / min) * 180) / Math.PI;
  const ce = a(cePeak), pe = a(pePeak);
  return { ce, pe, open: Math.abs(ce) + Math.abs(pe) };
}

export function seenAt(q: LegQuote | undefined): number {
  if (!q) return -Infinity;
  return Math.max(q.t ?? -Infinity, q.quote?.t ?? -Infinity);
}
export function legFresh(q: LegQuote | undefined, now: number, staleMs: number): q is LegQuote {
  return !!q && q.ltp > 0 && now - seenAt(q) <= staleMs;
}
export function switchCost(q: LegQuote, lot: number, now: number, typicalHalfPct: number | null): number {
  const ltp = q.ltp;
  const spread = quoteFresh(q.quote, now) ? Math.max(0, q.quote!.ask - q.quote!.bid) : 2 * ltp * ((typicalHalfPct ?? CYCLE_TUNE.fallbackHalfSpreadPct) / 100);
  return spread + statutory(ltp * lot, ltp * lot) / lot;
}

/** Real-cost P&L of a multi-lot position (includes ₹20+GST per extra averaging buy order). */
export function positionCostReal(avgEntryFill: number, exitFill: number, lots: number, lot: number, orderCount = lots): { costReal: number; pnlReal: number } {
  const qty = Math.max(1, lots) * lot;
  const base = statutory(avgEntryFill * qty, exitFill * qty);
  const extra = Math.max(0, orderCount - 1) * EXTRA_ORDER_FEE;
  const costReal = base + extra;
  return { costReal, pnlReal: (exitFill - avgEntryFill) * qty - costReal };
}

/** Per-symbol v5 engine. Supports single-pair mode (stocks & legacy callers) and multi-strike mode (NIFTY ATM±4). */
export class V5Engine {
  readonly symbol: string;
  readonly lot: number;
  readonly params: V5Params;
  readonly ruleVer = RULE_VER_V5;
  /** Active cycle of the current ATM strike (or the single tracked pair in single-pair mode). */
  cyc: V5Cycle | null = null;
  /** Active cycle per monitored strike (used when allPairs is passed to step). */
  strikeCycles = new Map<number, V5Cycle>();
  open: CycleTrade | null = null;
  trades: CycleTrade[] = [];
  hist: number[] = [];
  profile: DayProfile = dayProfile(99);
  stats: V5Stats = { cycles: 0, peaks: 0, entries: 0, adds: 0, exits: 0, costSkips: 0, windowSkips: 0, staleDefers: 0, heldBottom: 0, noExpansion: 0, maxLossExits: 0 };
  entriesReady = true;
  private sides = new Map<string, number>();
  private noise = new Map<string, { n: number; last: number; seen: number }>();
  private halfSpread = new Map<string, number>();
  private zero = new Map<string, { sgn: number; t: number; mid: number }>();
  private volForce = new VolumeForceTracker();
  private lastT = -Infinity;
  private seq = 0;
  private replaying = false;

  constructor(symbol: string, lot: number, params: Partial<V5Params> = {}) {
    this.symbol = symbol;
    this.lot = lot;
    this.params = { ...V5_PARAMS, ...(V5_SYMBOL_PARAMS[symbol] ?? {}), ...params };
  }

  setProfile(p: DayProfile) { this.profile = p; }
  newDay() {
    this.cyc = null;
    this.strikeCycles.clear();
    this.open = null;
    this.sides.clear();
    this.noise.clear();
    this.zero.clear();
    this.volForce.resetDay();
    this.lastT = -Infinity;
  }
  seedHistory(pcts: number[]) { this.hist = pcts.filter((x) => Number.isFinite(x) && x > 0).slice(-CYCLE_TUNE.histMax); }
  typicalHalfPct(id: string): number | null { return this.halfSpread.get(id) ?? null; }

  /** After a restart: today's open v5 paper trade (including multi-lot adds) becomes the held position again
   *  and attaches to its rebuilt cycle when present so 2.1/3.1 averaging and point-2 exit continue seamlessly. */
  restoreOpen(tr: CycleTrade) {
    if (this.open) return;
    const lots = Math.max(1, Math.floor(tr.lots ?? 1));
    const adds = Array.isArray(tr.adds) ? tr.adds.map((a) => ({ ...a })) : [];
    const orderCount = Math.max(lots, tr.orderCount ?? (1 + adds.length));
    this.open = { ...tr, lots, orderCount, adds, status: "open" };
    this.trades.push(this.open);
    const cy = this.strikeCycles.get(tr.strike) ?? (this.cyc?.strike === tr.strike ? this.cyc : null);
    if (cy && Math.abs(cy.t0 - tr.circleTs) <= 60_000 && cy.topKind !== tr.kind) {
      cy.bDone = true;
      cy.v5.pending = false;
      cy.v5.entry = { tradeId: tr.id, ts: tr.entryTs, kind: tr.kind, ltp: tr.entryLtp, fill: tr.entryFill };
      const sps = cy.v5.subPeaks ?? [];
      for (const add of adds) {
        const sp = sps.find((x) => x.index === add.index)
          ?? sps.find((x) => Math.abs(x.confTs - add.ts) <= 10_000);
        if (sp) {
          sp.addDone = true;
          sp.fillTs = add.ts;
          sp.fillPx = add.ltp;
        }
      }
    }
  }

  /** After a restart replay: mark a rebuilt cycle that already hit maxLossInr earlier today so it will not re-enter or add. */
  markMaxLossHit(strike: number, circleTs: number) {
    const cy = this.strikeCycles.get(strike) ?? (this.cyc?.strike === strike ? this.cyc : null);
    if (cy && Math.abs(cy.t0 - circleTs) <= 60_000) {
      cy.v5.maxLossHit = true;
      cy.v5.pending = false;
    }
  }

  /** Clear any pending action flag on rebuilt cycles so live ticks never fire late on an old pre-restart signal. */
  clearPending() {
    for (const cy of this.strikeCycles.values()) cy.v5.pending = false;
    if (this.cyc) this.cyc.v5.pending = false;
  }

  /** Hand volume over from saved per-second deltas to Dhan's live day total without a false surge. */
  rebaseVolume() { this.volForce.rebaseCumulative(); }

  /** Causal replay step (restart recovery only): runs the exact same cycle/peak/sub-peak logic with trading actions disabled. */
  replayStep(o: Obs, priceOf: (id: string) => LegQuote | undefined, allPairs?: readonly StrikePair[]): void {
    const prev = this.replaying;
    this.replaying = true;
    try {
      this.step(o, priceOf, allPairs);
    } finally {
      this.replaying = prev;
    }
  }

  /** Live gap snapshot for one monitored strike (for the live chart gap monitor and forming 2/3 badges). */
  liveGapOf(strike: number, priceOf: (id: string) => LegQuote | undefined, now = this.lastT): LiveGapSnap | null {
    const cy = this.strikeCycles.get(strike) ?? (this.cyc?.strike === strike ? this.cyc : null);
    if (!cy) return null;
    const ce = priceOf(cy.ceId), pe = priceOf(cy.peId);
    const currentGap = ce && pe && ce.ltp > 0 && pe.ltp > 0 ? cy.side * (ce.ltp - pe.ltp) : cy.v5.lastGap;
    const subPeaks = cy.v5.subPeaks ? cy.v5.subPeaks.map((sp) => ({ ...sp })) : [];
    if (cy.p23Ts == null) {
      return {
        strike, ceId: cy.ceId, peId: cy.peId, topKind: cy.topKind,
        currentGap: Math.max(0, currentGap), maxGap: cy.maxGap, tMax: cy.tMax,
        topPeak: cy.shape.topPeak, botPeak: cy.shape.botPeak,
        status: "forming", subIndex: 0, p23PeakTs: null, p23ConfTs: null, p23Gap: null, subPeaks, t: now,
      };
    }
    const lastConf = cy.v5.lastConfGap ?? cy.p23Gap ?? cy.maxGap;
    const subMax = cy.v5.subMaxGap ?? lastConf;
    const formingSub = subMax > lastConf;
    return {
      strike, ceId: cy.ceId, peId: cy.peId, topKind: cy.topKind,
      currentGap: Math.max(0, currentGap),
      maxGap: formingSub ? subMax : cy.maxGap,
      tMax: formingSub ? (cy.v5.subTMax ?? cy.tMax) : cy.p23PeakTs,
      topPeak: formingSub ? (cy.v5.subTopPeak ?? cy.shape.topPeak) : cy.shape.p23Top,
      botPeak: formingSub ? (cy.v5.subBotPeak ?? cy.shape.botPeak) : cy.shape.p23Bot,
      status: formingSub ? "forming_sub" : "locked",
      subIndex: subPeaks.length + (formingSub ? 1 : 0),
      p23PeakTs: cy.p23PeakTs, p23ConfTs: cy.p23Ts, p23Gap: cy.p23Gap, subPeaks, t: now,
    };
  }

  /** Step the engine by one second. Pass allPairs (NIFTY ATM±4) to monitor every strike live in parallel. */
  step(o: Obs, priceOf: (id: string) => LegQuote | undefined, allPairs?: readonly StrikePair[]): CycleTrade[] {
    if (!(o.t > this.lastT)) return [];
    this.lastT = o.t;
    const T = CYCLE_TUNE, P = this.params;
    const out: CycleTrade[] = [];
    for (const q of [o.ce, o.pe]) this.learn(q, o.t);

    // 1. Square-off (15:15 / forced 15:29), disaster stopPct, and maxLossInr guard
    if (this.open && !this.replaying) {
      const held = priceOf(this.open.securityId);
      if (o.minute >= T.flatMin) {
        if (legFresh(held, o.t, P.staleMs)) out.push(this.close(this.open, held, o.t, "flat 15:15", "flat"));
        else if (o.minute >= FORCE_FLAT_MIN && (priceOf(this.open.securityId)?.ltp ?? 0) > 0) {
          out.push(this.close(this.open, priceOf(this.open.securityId)!, o.t, "flat (forced at the last known price, quote stale)", "flat", true));
        }
      } else if (legFresh(held, o.t, P.staleMs)) {
        if (P.maxLossInr != null && P.maxLossInr > 0) {
          const lots = this.open.lots ?? 1;
          const orders = this.open.orderCount ?? lots;
          const sellFill = fillPrice(held.ltp, "sell", held.quote, o.t, this.typicalHalfPct(this.open.securityId));
          const { pnlReal } = positionCostReal(this.open.entryFill, sellFill, lots, this.lot, orders);
          if (pnlReal <= -P.maxLossInr) {
            const active = this.strikeCycles.get(this.open.strike) ?? (this.cyc?.strike === this.open.strike ? this.cyc : null);
            if (active) active.v5.maxLossHit = true;
            this.stats.maxLossExits++;
            out.push(this.close(this.open, held, o.t, `max loss ₹${P.maxLossInr} (${lots} lot${lots > 1 ? "s" : ""})`, "stop"));
          }
        }
        if (this.open && P.stopPct != null && held.ltp <= this.open.entryLtp * (1 - P.stopPct / 100)) {
          out.push(this.close(this.open, held, o.t, "disaster stop " + P.stopPct + "%", "stop"));
        }
      }
    }

    // 2. Multi-strike mode (NIFTY ATM±4): monitor every recorded strike independently
    if (allPairs && allPairs.length > 0) {
      for (const pair of allPairs) {
        const ce = priceOf(pair.ceId), pe = priceOf(pair.peId);
        if (ce) this.learn(ce, o.t);
        if (pe) this.learn(pe, o.t);
        const strikeOut = this.stepStrike(pair.strike, pair.ceId, pair.peId, ce, pe, o, priceOf);
        if (strikeOut.length) out.push(...strikeOut);
      }
      // Keep this.cyc pointed at current ATM strike's cycle (or open position's strike if ATM has none yet)
      this.cyc = (o.strike > 0 ? this.strikeCycles.get(o.strike) : undefined)
        ?? (this.open ? this.strikeCycles.get(this.open.strike) : undefined)
        ?? this.cyc;
      return out;
    }

    // 3. Single-pair mode (stocks & legacy callers/tests)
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
          if (cy.v5.pairKey === atmKey) this.cyc = this.begin(o, ce, pe, o.strike);
        } else {
          out.push(...this.updateCycle(cy, ce, pe, o, priceOf));
        }
      } else if (cy.v5.pending) this.stats.staleDefers++;
      if (this.cyc === cy && atmKey && atmKey !== cy.v5.pairKey && legFresh(o.ce, o.t, P.staleMs) && legFresh(o.pe, o.t, P.staleMs)) {
        this.zeroObs(atmKey, o.ce.ltp, o.pe.ltp, o.t);
        this.noiseObs(atmKey, o.ce.ltp - o.pe.ltp, Math.max(seenAt(o.ce), seenAt(o.pe)));
        if (this.sideCross(atmKey, o.ce, o.pe, o.t)) {
          this.finish(cy, o.t, cy.v5.lastGap);
          this.cyc = this.begin(o, o.ce, o.pe, o.strike);
        }
      }
      return out;
    }
    if (!atmKey || !legFresh(o.ce, o.t, P.staleMs) || !legFresh(o.pe, o.t, P.staleMs)) return out;
    this.zeroObs(atmKey, o.ce.ltp, o.pe.ltp, o.t);
    this.noiseObs(atmKey, o.ce.ltp - o.pe.ltp, Math.max(seenAt(o.ce), seenAt(o.pe)));
    if (this.sideCross(atmKey, o.ce, o.pe, o.t)) this.cyc = this.begin(o, o.ce, o.pe, o.strike);
    return out;
  }

  /** Step one strike independently in multi-strike mode. */
  private stepStrike(
    strike: number, ceId: string, peId: string,
    ce: LegQuote | undefined, pe: LegQuote | undefined,
    o: Obs, priceOf: (id: string) => LegQuote | undefined,
  ): CycleTrade[] {
    const P = this.params;
    const out: CycleTrade[] = [];
    const cy = this.strikeCycles.get(strike) ?? null;
    if (!legFresh(ce, o.t, P.staleMs) || !legFresh(pe, o.t, P.staleMs)) {
      if (cy?.v5.pending) this.stats.staleDefers++;
      return out;
    }
    const key = keyOf(ceId, peId);
    const d = ce.ltp - pe.ltp;
    this.zeroObs(key, ce.ltp, pe.ltp, o.t);
    this.noiseObs(key, cy ? cy.side * d : d, Math.max(seenAt(ce), seenAt(pe)));
    if (!cy) {
      if (this.sideCross(key, ce, pe, o.t)) {
        const next = this.begin(o, ce, pe, strike);
        this.strikeCycles.set(strike, next);
      }
      return out;
    }
    const db = this.band(key, ce, pe, o.t);
    const crossed = (cy.side > 0 && d <= -db) || (cy.side < 0 && d >= db);
    if (crossed) {
      this.finish(cy, o.t, cy.side * d);
      this.sides.set(key, -cy.side);
      const next = this.begin(o, ce, pe, strike);
      this.strikeCycles.set(strike, next);
      return out;
    }
    out.push(...this.updateCycle(cy, ce, pe, o, priceOf));
    return out;
  }

  /** Update an active cycle on fresh CE/PE quotes: running max, 2/3 confirmation, 2.1/3.1 sub-peaks, and actions. */
  private updateCycle(cy: V5Cycle, ce: LegQuote, pe: LegQuote, o: Obs, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    const P = this.params, T = CYCLE_TUNE;
    const out: CycleTrade[] = [];
    const d = ce.ltp - pe.ltp;
    const gap = cy.side * d;
    cy.v5.lastGap = gap;
    cy.v5.lastT = o.t;
    if (gap > cy.maxGap) {
      if (cy.p23Ts == null) {
        cy.v5.dipRecovered = Math.max(cy.v5.dipRecovered ?? 0, cy.v5.dipNow ?? 0);
        cy.v5.dipNow = 0;
        cy.v5.pullSince = null;
      }
      cy.maxGap = gap; cy.tMax = o.t; cy.midAtMax = (ce.ltp + pe.ltp) / 2;
      cy.shape.topPeak = cy.side > 0 ? ce.ltp : pe.ltp;
      cy.shape.botPeak = cy.side > 0 ? pe.ltp : ce.ltp;
    }
    const vf = this.volForce.observe({
      pairKey: cy.v5.pairKey, side: cy.side, ceId: cy.ceId, peId: cy.peId,
      ceVol: ce.volume, peVol: pe.volume, gap, maxGap: cy.maxGap, t: o.t,
    });
    const theta = this.theta(cy.v5.pairKey, ce, pe, o.t);

    if (cy.p23Ts == null) {
      const pull = cy.maxGap - gap;
      cy.v5.dipNow = Math.max(cy.v5.dipNow ?? 0, pull);
      const need = Math.max(theta * vf.thetaMult, P.confRetrace * (cy.maxGap - cy.gap0), P.confSwing * (cy.v5.dipRecovered ?? 0));
      cy.v5.theta = need;
      if (pull >= need && o.t > cy.tMax) {
        if (cy.maxGap - cy.gap0 >= theta) {
          if (cy.v5.pullSince == null) cy.v5.pullSince = o.t;
          if (o.t - cy.v5.pullSince >= P.confHoldSec * 1000) this.confirm(cy, o, gap, vf);
        } else if (!cy.v5.noExpansion) {
          cy.v5.noExpansion = true;
          this.stats.noExpansion++;
        }
      } else cy.v5.pullSince = null;
    } else {
      // Track 2.1/3.1, 2.2/3.2 sub-peaks after the initial 2/3 has locked
      const lastConf = cy.v5.lastConfGap ?? cy.p23Gap ?? cy.maxGap;
      if (cy.v5.subMaxGap == null || cy.v5.subMaxGap < lastConf) {
        cy.v5.subMaxGap = lastConf;
        cy.v5.subTMax = o.t;
      }
      if (gap > cy.v5.subMaxGap) {
        cy.v5.subMaxGap = gap;
        cy.v5.subTMax = o.t;
        cy.v5.subTopPeak = cy.side > 0 ? ce.ltp : pe.ltp;
        cy.v5.subBotPeak = cy.side > 0 ? pe.ltp : ce.ltp;
        cy.v5.subPullSince = null;
      }
      const newWiden = cy.v5.subMaxGap - lastConf;
      const botQ = cy.topKind === "CE" ? pe : ce;
      const cost = switchCost(botQ, this.lot, o.t, this.typicalHalfPct(botQ.id));
      const minStep = Math.max(P.addStepMult * theta, cost);
      const subPull = cy.v5.subMaxGap - gap;
      const subNeed = Math.max(theta * vf.thetaMult, P.confRetrace * newWiden);
      if (newWiden >= minStep && subPull >= subNeed && o.t > (cy.v5.subTMax ?? o.t)) {
        if (cy.v5.subPullSince == null) cy.v5.subPullSince = o.t;
        if (o.t - cy.v5.subPullSince >= P.confHoldSec * 1000) {
          const list = cy.v5.subPeaks ?? (cy.v5.subPeaks = []);
          const idx = list.length + 1;
          const sp: SubPeak = {
            index: idx,
            label2: `2.${idx}`,
            label3: `3.${idx}`,
            peakTs: cy.v5.subTMax ?? o.t,
            confTs: o.t,
            gap: cy.v5.subMaxGap,
            topPx: cy.v5.subTopPeak ?? (cy.side > 0 ? ce.ltp : pe.ltp),
            botPx: cy.v5.subBotPeak ?? (cy.side > 0 ? pe.ltp : ce.ltp),
            fillTs: null,
            fillPx: null,
            addDone: false,
          };
          list.push(sp);
          cy.v5.lastConfGap = cy.v5.subMaxGap;
          cy.v5.subPullSince = null;
          // Averaging add (PAPER ONLY): same strike, same leg, under cap, not maxLossHit, inside entry window
          const botKind: "CE" | "PE" = cy.topKind === "CE" ? "PE" : "CE";
          const canEnter = o.minute >= T.firstEntryMin && o.minute < Math.min(this.profile.lastEntryMin, T.flatMin);
          if (
            !this.replaying &&
            P.maxLotsPerPos > 1 &&
            this.entriesReady &&
            canEnter &&
            !cy.v5.maxLossHit &&
            this.open &&
            this.open.strike === cy.strike &&
            this.open.kind === botKind &&
            (this.open.lots ?? 1) < P.maxLotsPerPos &&
            legFresh(botQ, o.t, P.staleMs)
          ) {
            const tr = this.addLot(this.open, sp, botQ, o.t);
            sp.fillTs = o.t;
            sp.fillPx = botQ.ltp;
            sp.addDone = true;
            out.push(tr);
          }
        }
      } else cy.v5.subPullSince = null;
    }

    if (cy.v5.pending) out.push(...this.act(cy, o, priceOf));
    return out;
  }

  private sideCross(key: string, ceQ: LegQuote, peQ: LegQuote, now: number): boolean {
    const ce = ceQ.ltp, pe = peQ.ltp;
    const side = this.sides.get(key) ?? 0, d = ce - pe, db = this.band(key, ceQ, peQ, now);
    if (side === 0) { if (Math.abs(d) >= db) this.sides.set(key, Math.sign(d)); return false; }
    if ((side > 0 && d <= -db) || (side < 0 && d >= db)) { this.sides.set(key, -side); return true; }
    return false;
  }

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

  band(key: string, ce: LegQuote, pe: LegQuote, now: number): number {
    const db = deadBand(ce.ltp, pe.ltp), P = this.params;
    if (!(P.sepK > 0)) return db;
    const n = this.noise.get(key)?.n ?? 0;
    const ba = quoteFresh(ce.quote, now) && quoteFresh(pe.quote, now) ? ((ce.quote!.ask - ce.quote!.bid) + (pe.quote!.ask - pe.quote!.bid)) / 2 : 0;
    return Math.max(db, P.sepK * Math.max(n, ba));
  }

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

  private begin(o: Obs, ce: LegQuote, pe: LegQuote, strike: number): V5Cycle {
    const d = ce.ltp - pe.ltp, topIsCe = d > 0, mid = (ce.ltp + pe.ltp) / 2;
    const key = keyOf(ce.id, pe.id);
    this.sides.set(key, topIsCe ? 1 : -1);
    const z = this.zero.get(key);
    const crossTs = z && z.t <= o.t ? z.t : o.t, crossPx = z && z.t <= o.t ? z.mid : mid;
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
      v5: {
        pairKey: key, theta: null, noise: this.noise.get(key)?.n ?? 0, confGap: null,
        entry: null, exit: null, pending: false, lastGap: Math.abs(d), lastT: o.t, subPeaks: [],
      },
    };
    this.volForce.startCycle(key, cy.side, cy.gap0, o.t);
    this.stats.cycles++;
    return cy;
  }

  private confirm(cy: V5Cycle, o: Obs, gap: number, vf?: VolumeForceSnap) {
    cy.p23Ts = o.t; cy.p23PeakTs = cy.tMax; cy.p23Gap = cy.maxGap; cy.v5.confGap = gap; cy.v5.pending = true;
    cy.v5.lastConfGap = cy.maxGap; cy.v5.subMaxGap = cy.maxGap; cy.v5.subTMax = o.t;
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

  private act(cy: V5Cycle, o: Obs, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    if (this.replaying) { cy.v5.pending = false; return []; }
    const P = this.params, T = CYCLE_TUNE;
    const out: CycleTrade[] = [];
    if (this.open) {
      if (P.strikeLocked && this.open.strike !== cy.strike) {
        // Open position belongs to another strike: do not exit it on this strike's cycle, and do not open overlapping positions.
        cy.v5.pending = false;
        return out;
      }
      if (this.open.kind !== cy.topKind) {
        if (!cy.skipped) { cy.skipped = "holding " + this.open.kind + " (it is this cycle's bottom kind)"; this.stats.heldBottom++; }
        cy.v5.pending = false;
        return out;
      }
      const held = priceOf(this.open.securityId);
      if (!legFresh(held, o.t, P.staleMs)) { this.stats.staleDefers++; return out; }
      const closed = this.close(this.open, held, o.t, "point 2: max expansion of cycle " + clockOf(cy.t0) + " (gap " + cy.maxGap.toFixed(2) + ")", "2");
      cy.v5.exit = { tradeId: closed.id, ts: o.t, kind: closed.kind, strike: closed.strike, ltp: closed.exitLtp!, fill: closed.exitFill!, pnlReal: closed.pnlReal!, pnlApp: closed.pnlApp! };
      out.push(closed);
    }
    // New entry: only on current ATM strike when strikeLocked, and never on a cycle that already hit maxLoss
    if (P.strikeLocked && o.strike > 0 && cy.strike !== o.strike) {
      cy.v5.pending = false;
      return out;
    }
    if (cy.v5.maxLossHit) {
      cy.v5.pending = false;
      if (!cy.skipped) cy.skipped = "max-loss hit on this cycle";
      return out;
    }
    const canEnter = o.minute >= T.firstEntryMin && o.minute < Math.min(this.profile.lastEntryMin, T.flatMin);
    if (!canEnter) { cy.v5.pending = false; if (!cy.skipped) cy.skipped = "outside entry window"; this.stats.windowSkips++; return out; }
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
    if (this.cyc === cy) this.cyc = null;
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
      lots: 1, orderCount: 1, adds: [],
      circleTs: cy.t0, entryTs: t, entryLtp: q.ltp, entryFill: fillPrice(q.ltp, "buy", q.quote, t, this.typicalHalfPct(id)), entryPoint: "3",
      fillEst: !quoteFresh(q.quote, t), status: "open", reason, dte: this.profile.dte, dayType: this.profile.dayType,
    };
    cy.bDone = true;
    this.open = tr; this.trades.push(tr);
    this.stats.entries++;
    return tr;
  }

  /** Add 1 paper lot to the open position at a confirmed 3.1/3.2 sub-peak, averaging the price. */
  private addLot(tr: CycleTrade, sp: SubPeak, q: LegQuote, t: number): CycleTrade {
    const prevLots = Math.max(1, tr.lots ?? 1);
    const fill = fillPrice(q.ltp, "buy", q.quote, t, this.typicalHalfPct(tr.securityId));
    if (!quoteFresh(q.quote, t)) tr.fillEst = true;
    tr.entryLtp = (tr.entryLtp * prevLots + q.ltp) / (prevLots + 1);
    tr.entryFill = (tr.entryFill * prevLots + fill) / (prevLots + 1);
    tr.lots = prevLots + 1;
    tr.orderCount = (tr.orderCount ?? prevLots) + 1;
    const add: TradeAdd = { index: sp.index, label: sp.label3, ts: t, ltp: q.ltp, fill, peakTs: sp.peakTs, peakPx: sp.botPx, gap: sp.gap };
    tr.adds = [...(tr.adds ?? []), add];
    tr.reason = `${tr.reason}; +${sp.label3} @ ${q.ltp.toFixed(2)} (avg ${tr.entryLtp.toFixed(2)}, ${tr.lots} lots)`;
    this.stats.adds++;
    return tr;
  }

  /** Close ALL lots of a trade (also used by replays at the data's end). */
  close(tr: CycleTrade, q: LegQuote, t: number, why: string, point: ExitPoint, est = false): CycleTrade {
    const lots = Math.max(1, tr.lots ?? 1);
    const orders = Math.max(lots, tr.orderCount ?? lots);
    const qty = lots * tr.lot;
    tr.exitTs = t; tr.exitLtp = q.ltp;
    tr.exitFill = fillPrice(q.ltp, "sell", q.quote, t, this.typicalHalfPct(tr.securityId));
    tr.exitWhy = why; tr.exitPoint = point; tr.status = "closed";
    if (est || !quoteFresh(q.quote, t)) tr.fillEst = true;
    tr.pnlApp = (tr.exitLtp - tr.entryLtp) * qty - APP_BROKERAGE * lots;
    const { costReal, pnlReal } = positionCostReal(tr.entryFill, tr.exitFill, lots, tr.lot, orders);
    tr.costReal = costReal;
    tr.pnlReal = pnlReal;
    if (this.open === tr) this.open = null;
    this.stats.exits++;
    return tr;
  }
}

function clockOf(ts: number): string {
  return new Date(ts + 330 * 60_000).toISOString().slice(11, 19);
}

/** One saved 1-second tick_minute row from Neon (used for causal restart recovery). */
export type TickMinuteRow = {
  security_id: string | number;
  kind: string;
  strike: number;
  t: number;
  px: number[];
  bid?: number[] | null;
  ask?: number[] | null;
  vol?: number[] | null;
};

/**
 * Causally replay today's saved 1-second tick_minute rows through a V5Engine with trading actions disabled.
 * Rebuilds every monitored strike's active cycle, 2/3 peak, 2.1/3.1 sub-peaks, noise, sides, and volume force
 * without creating, modifying, or duplicating any trade.
 */
export function replayTickMinutes(eng: V5Engine, rows: readonly TickMinuteRow[], maxTs?: number): { seconds: number; strikes: number } {
  if (!rows.length) return { seconds: 0, strikes: 0 };
  const byMin = new Map<number, TickMinuteRow[]>();
  for (const r of rows) {
    if (r.kind !== "CE" && r.kind !== "PE") continue;
    const mt = Number(r.t);
    if (!Number.isFinite(mt)) continue;
    let bucket = byMin.get(mt);
    if (!bucket) { bucket = []; byMin.set(mt, bucket); }
    bucket.push(r);
  }
  const mins = [...byMin.keys()].sort((a, b) => a - b);
  const byStrike = new Map<number, { ceId?: string; peId?: string }>();
  let allPairs: StrikePair[] = [];
  let pairsDirty = false;
  const last = new Map<string, LegQuote>();
  const cumVol = new Map<string, number>();
  const priceOf = (id: string) => last.get(id);
  let curStrike: number | null = null;
  let seconds = 0;
  const emptyLeg: LegQuote = { id: "", ltp: 0 };

  for (const mt of mins) {
    if (maxTs != null && mt > maxTs) break;
    const minRows = byMin.get(mt)!;
    for (const r of minRows) {
      const k = Number(r.strike);
      const id = String(r.security_id);
      if (!(k > 0) || !id) continue;
      const entry = byStrike.get(k) ?? {};
      if (r.kind === "CE" && entry.ceId !== id) { entry.ceId = id; pairsDirty = true; }
      else if (r.kind === "PE" && entry.peId !== id) { entry.peId = id; pairsDirty = true; }
      byStrike.set(k, entry);
    }
    if (pairsDirty) {
      allPairs = [];
      for (const [strike, e] of byStrike) {
        if (e.ceId && e.peId) allPairs.push({ strike, ceId: e.ceId, peId: e.peId });
      }
      allPairs.sort((a, b) => a.strike - b.strike);
      pairsDirty = false;
    }
    for (let s = 0; s < 60; s++) {
      const t = mt + s * 1000;
      if (maxTs != null && t > maxTs) break;
      let any = false;
      for (const r of minRows) {
        const v = r.px?.[s];
        const b = r.bid?.[s];
        const a = r.ask?.[s];
        const dv = r.vol?.[s];
        const hasPx = typeof v === "number" && v > 0;
        const hasBa = typeof b === "number" && typeof a === "number" && b > 0 && a >= b;
        if (!hasPx && !hasBa) continue;
        any = true;
        const id = String(r.security_id);
        const prev = last.get(id);
        if (typeof dv === "number" && dv > 0 && Number.isFinite(dv)) {
          cumVol.set(id, (cumVol.get(id) ?? 0) + dv);
        }
        last.set(id, {
          id,
          ltp: hasPx ? v : (prev?.ltp ?? 0),
          t,
          quote: hasBa ? { bid: b, ask: a, t } : prev?.quote,
          volume: cumVol.get(id),
        });
      }
      if (!any || !allPairs.length) continue;
      seconds++;
      const ready = allPairs.filter((p) => (last.get(p.ceId)?.ltp ?? 0) > 0 && (last.get(p.peId)?.ltp ?? 0) > 0);
      curStrike = parityStrike(
        ready.map((p) => ({ strike: p.strike, ce: last.get(p.ceId)!.ltp, pe: last.get(p.peId)!.ltp })),
        curStrike,
      );
      const atm = ready.find((p) => p.strike === curStrike);
      const o: Obs = {
        t,
        minute: Math.floor(t / 60_000 + 330) % 1440,
        ce: atm ? last.get(atm.ceId)! : emptyLeg,
        pe: atm ? last.get(atm.peId)! : emptyLeg,
        strike: atm ? atm.strike : 0,
        future: 0,
      };
      eng.replayStep(o, priceOf, allPairs);
    }
  }
  eng.clearPending();
  eng.rebaseVolume();
  return { seconds, strikes: eng.strikeCycles.size };
}

export type { Quote };
