import { windowStrikes } from "./atm-follow.ts";
/**
 * cycle-speed: a SEPARATE, PAPER-ONLY strategy that runs beside the circle desk. It never creates
 * order intents, never touches the desk's books, and has no code path to the broker. Every number
 * below is UNTUNED: copied from the leg2 research (NB-16/17/18), not fitted for this build.
 * That research found this cycle idea LOSES after realistic costs; it runs so the user can watch it.
 *
 * Cycle on one CE/PE pair (1 s LTPs), gap = top leg − bottom leg:
 *   1. circle (time 0): the legs swap sides with hysteresis h = 1.5 % of the average premium
 *      (the NB-16 walk-forward setting). The leg now ahead is "top" (the one starting to rise).
 *   Speed filter at +60 s (NB-17 frozen rule "c60"): enter only if
 *      gap ≤ 4.27 round-trip costs (gapCost)  AND  future moved the circle's way ≥ 8.44e-6 /s (futSpd).
 *   Memory filter ("no small cycle"): skip when the previous finished cycle on this pair lasted
 *      < 180 s AND its max gap was < 2 round-trip costs (the NB-16 "fake start" + "sideways" labels).
 *   Trade A: buy the top leg at +60 s. Exit at the dynamic max expansion (point 2): once the gap has
 *      widened ≥ 1 round-trip cost above the entry gap (armed), sell when the gap gives back 35 % of
 *      that widening (NB-18 exit grid middle). Before arming: stop if the top leg falls 5 % below
 *      entry (NB-16 fake stop) or at the next circle.
 *   Trade B (point 3): after A exits, buy the BOTTOM leg once it has turned up ≥ 3 % from its low
 *      AND the gap has shrunk to ≤ 75 % of the cycle's max gap. Exit at the next circle (point 4,
 *      which is also the next entry candidate), or a 5 % stop, or the square-off.
 *   Entries 09:30–15:00 IST, flat at 15:15. One open trade per symbol.
 * Fills: buy at ask / sell at bid of the latest quote (≤ 30 s old), else LTP ± 0.5 %. Two P&Ls per trade:
 *   pnlReal = (exitFill − entryFill) × qty − statutory(…)   (₹20/order, STT 0.15 % sells, NSE, SEBI, stamp, GST)
 *   pnlApp  = (exitLtp − entryLtp) × qty − ₹60             (the desk's own paper style)
 */

export const STRATEGY_ID = "cycle-speed";

export const CYCLE_TUNE = {
  hystPct: 1.5,
  decideSec: 60,
  maxGapCost: 4.27,
  minFutSpd: 8.44e-6,
  memMinDurSec: 180,
  memMinGapCost: 2,
  armCost: 1,
  givePct: 35,
  stopPct: 5,
  turnPct: 3,
  shrinkTo: 0.75,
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
  /** Trail give-back, % of the widening above the entry gap. */
  givePct: number;
  /** Longest a trade (A or B) may stay open; null = no limit. */
  maxHoldMs: number | null;
  /** No new A or B entry at or after this IST minute-of-day. */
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

/**
 * The rules cycle-speed uses on a day, by trading days left to the instrument's option expiry (cycle-speed only;
 * the circle desk never reads this). UNTUNED: values as the owner asked, not fitted.
 *   normal      (DTE >= 3): CYCLE_TUNE as is (give-back 35 %, last entry 15:00, no max hold)
 *   expiry-week (DTE 1-2) : give-back 30 %
 *   expiry-day  (DTE 0)   : give-back 25 %, max hold 10 min per trade ("dte-maxhold"), no new entry from 13:30 IST
 * Square-off stays at 15:15 on every day type.
 */
export function dayProfile(dte: number): DayProfile {
  const d = Number.isFinite(dte) ? Math.max(0, Math.floor(dte)) : 99;
  const type = dayTypeOf(d);
  if (type === "expiry-day") return { dte: d, dayType: type, givePct: 25, maxHoldMs: 10 * 60_000, lastEntryMin: 13 * 60 + 30 };
  if (type === "expiry-week") return { dte: d, dayType: type, givePct: 30, maxHoldMs: null, lastEntryMin: CYCLE_TUNE.lastEntryMin };
  return { dte: d, dayType: type, givePct: CYCLE_TUNE.givePct, maxHoldMs: null, lastEntryMin: CYCLE_TUNE.lastEntryMin };
}

/** Dhan ₹20/order + statutory, the same model as the leg2 research. buy/sell values in ₹. */
export function statutory(buyVal: number, sellVal: number): number {
  const brok = 40, txn = 0.0003503 * (buyVal + sellVal), sebi = 1e-6 * (buyVal + sellVal);
  return brok + txn + sebi + 0.18 * (brok + txn + sebi) + 0.0015 * sellVal + 0.00003 * buyVal;
}
export const APP_BROKERAGE = 60;

export type Quote = { bid: number; ask: number; t: number };
export type LegQuote = { id: string; ltp: number; quote?: Quote };
/** One 1-second observation of the pair this strategy watches (ids may change when the ATM moves). */
export type Obs = { t: number; minute: number; ce: LegQuote; pe: LegQuote; strike: number; future: number };

export type CycleTrade = {
  id: string;
  strategy: typeof STRATEGY_ID;
  symbol: string;
  leg: "A" | "B";
  kind: "CE" | "PE";
  securityId: string;
  strike: number;
  lot: number;
  circleTs: number;
  entryTs: number;
  entryLtp: number;
  entryFill: number;
  exitTs?: number;
  exitLtp?: number;
  exitFill?: number;
  exitWhy?: string;
  status: "open" | "closed";
  pnlApp?: number;
  pnlReal?: number;
  costReal?: number;
  reason: string;
  /** Trading days to the option expiry when the trade was opened, and the day type that picked its rules. */
  dte?: number;
  dayType?: DayType;
};

type Cycle = {
  k0: number; t0: number; topId: string; botId: string; topKind: "CE" | "PE"; strike: number;
  gap0: number; fut0: number; maxGap: number; decided: boolean; skipped?: string;
  botLow: number; aDone: boolean; bDone: boolean;
};
type Prev = { dur: number; maxGapCost: number } | null;

export function fillPrice(ltp: number, side: "buy" | "sell", q: Quote | undefined, now: number): number {
  const T = CYCLE_TUNE;
  if (q && q.bid > 0 && q.ask >= q.bid && now - q.t <= T.quoteMaxAgeMs) {
    const half = Math.min(q.ask - q.bid, 0.1 * ltp) / 2;
    const mid = (q.ask + q.bid) / 2;
    const base = ltp > 0 && Math.abs(mid - ltp) / ltp >= 0.05 ? ltp : mid; // stale quote: LTP ± its half-spread
    return side === "buy" ? base + half : Math.max(0.05, base - half);
  }
  const h = T.fallbackHalfSpreadPct / 100;
  return side === "buy" ? ltp * (1 + h) : Math.max(0.05, ltp * (1 - h));
}
/** Round-trip cost per share for a premium (used for the arm level and the gapCost / memory filters). */
export function costPerShare(prem: number, lot: number): number {
  return statutory(prem * lot, prem * lot) / lot + prem * (CYCLE_TUNE.fallbackHalfSpreadPct / 100) * 2;
}

/** Per-symbol cycle engine. Feed one Obs per second; it returns trades that changed this step. */
export class CycleEngine {
  readonly symbol: string;
  readonly lot: number;
  side = 0;
  pairKey = "";
  cyc: Cycle | null = null;
  prev: Prev = null;
  open: CycleTrade | null = null;
  peakGap = 0;
  entryGap = 0;
  trades: CycleTrade[] = [];
  profile: DayProfile = dayProfile(99);
  private seq = 0;
  constructor(symbol: string, lot: number) { this.symbol = symbol; this.lot = lot; }
  setProfile(p: DayProfile) { this.profile = p; }

  step(o: Obs, priceOf: (id: string) => LegQuote | undefined): CycleTrade[] {
    const T = CYCLE_TUNE;
    const changed: CycleTrade[] = [];
    const c = o.ce.ltp, p = o.pe.ltp;
    // 1) manage an open trade on its own contract (even if the ATM pair moved)
    if (this.open) {
      const tr = this.open;
      const held = priceOf(tr.securityId);
      if (held && held.ltp > 0) {
        let why: string | null = null;
        if (o.minute >= T.flatMin) why = "flat";
        else if (this.profile.maxHoldMs != null && o.t - tr.entryTs >= this.profile.maxHoldMs) why = "dte-maxhold";
        else if (held.ltp <= tr.entryLtp * (1 - T.stopPct / 100) && (tr.leg === "B" || !this.armed(tr))) why = "stopped";
        else if (tr.leg === "A" && this.cyc && this.cyc.topId === tr.securityId) {
          const top = priceOf(this.cyc.topId)?.ltp ?? 0, bot = priceOf(this.cyc.botId)?.ltp ?? 0;
          if (top > 0 && bot > 0) {
            const gap = top - bot;
            this.peakGap = Math.max(this.peakGap, gap);
            const widen = this.peakGap - this.entryGap;
            if (this.armed(tr) && gap <= this.peakGap - (this.profile.givePct / 100) * widen) why = "max-expansion";
          }
        }
        if (why) { this.close(tr, held, o.t, why); changed.push(tr); }
      }
    }
    if (!(c > 0 && p > 0)) return changed;
    // 2) pair change (ATM moved): no circle from the switch itself
    const key = `${o.ce.id}|${o.pe.id}`;
    const d = c - p, thr = (T.hystPct / 100) * ((c + p) / 2);
    if (key !== this.pairKey) {
      this.pairKey = key;
      this.side = Math.abs(d) >= thr ? Math.sign(d) : 0;
      // An open trade keeps its cycle for its exit; no point-3 entry on a pair that is no longer watched.
      if (this.cyc && !this.open) this.cyc = null;
      else if (this.cyc) this.cyc.bDone = true;
      return changed;
    }
    // 3) circle?
    let circled = false;
    if (this.side === 0) { if (Math.abs(d) >= thr) this.side = Math.sign(d); }
    else if ((this.side > 0 && d <= -thr) || (this.side < 0 && d >= thr)) { this.side = -this.side; circled = true; }
    if (circled) {
      // point 4: the next circle closes an open A/B trade on the old cycle, then becomes the next entry
      if (this.open && (!this.cyc || this.open.securityId === this.cyc.topId || this.open.securityId === this.cyc.botId)) {
        const held = priceOf(this.open.securityId);
        if (held && held.ltp > 0) { const tr = this.open; this.close(tr, held, o.t, "next-circle"); changed.push(tr); }
      }
      if (this.cyc) this.prev = { dur: (o.t - this.cyc.t0) / 1000, maxGapCost: this.cyc.maxGap / costPerShare((c + p) / 2, this.lot) };
      const topIsCe = d > 0;
      this.cyc = {
        k0: o.t, t0: o.t, strike: o.strike,
        topId: topIsCe ? o.ce.id : o.pe.id, botId: topIsCe ? o.pe.id : o.ce.id, topKind: topIsCe ? "CE" : "PE",
        gap0: Math.abs(d), fut0: o.future, maxGap: Math.abs(d), decided: false,
        botLow: topIsCe ? p : c, aDone: false, bDone: false,
      };
      return changed;
    }
    const cy = this.cyc;
    if (!cy || (cy.topId !== o.ce.id && cy.topId !== o.pe.id)) return changed;
    const top = cy.topKind === "CE" ? c : p, bot = cy.topKind === "CE" ? p : c;
    const gap = top - bot;
    cy.maxGap = Math.max(cy.maxGap, gap);
    cy.botLow = Math.min(cy.botLow, bot);
    const canEnter = o.minute >= T.firstEntryMin && o.minute < this.profile.lastEntryMin;
    // 4) Trade A at +decideSec after the filters
    if (!cy.decided && o.t - cy.t0 >= T.decideSec * 1000) {
      cy.decided = true;
      const cps = costPerShare((c + p) / 2, this.lot);
      const gapCost = gap / cps;
      const dir = cy.topKind === "CE" ? 1 : -1;
      const futSpd = cy.fut0 > 0 && o.future > 0 ? (dir * (o.future - cy.fut0)) / o.future / ((o.t - cy.t0) / 1000) : NaN;
      const small = this.prev != null && this.prev.dur < T.memMinDurSec && this.prev.maxGapCost < T.memMinGapCost;
      if (gap <= 0) cy.skipped = "re-crossed";
      else if (!(gapCost <= T.maxGapCost)) cy.skipped = `gapCost ${gapCost.toFixed(2)} > ${T.maxGapCost}`;
      else if (!(futSpd >= T.minFutSpd)) cy.skipped = `futSpd ${Number.isFinite(futSpd) ? futSpd.toExponential(2) : "n/a"} < ${T.minFutSpd}`;
      else if (small) cy.skipped = "previous cycle small (<180 s and < 2 costs)";
      else if (!canEnter) cy.skipped = "outside entry window";
      else if (this.open) cy.skipped = "already in a trade";
      if (!cy.skipped) {
        const q = priceOf(cy.topId);
        if (q && q.ltp > 0) {
          const tr = this.openTrade("A", cy, cy.topKind, cy.topId, q, o.t, `circle ${new Date(cy.t0).toISOString()} speed ok (gapCost ${gapCost.toFixed(2)}, futSpd ${futSpd.toExponential(2)})`);
          this.entryGap = gap; this.peakGap = gap;
          changed.push(tr);
        }
      }
    }
    // 5) Trade B (point 3): bottom leg turned up after A has exited
    if (cy.aDone && !cy.bDone && !this.open && canEnter && gap > 0 && cy.maxGap > 0) {
      if (bot >= cy.botLow * (1 + T.turnPct / 100) && gap <= T.shrinkTo * cy.maxGap) {
        cy.bDone = true;
        const q = priceOf(cy.botId);
        const kind = cy.topKind === "CE" ? "PE" : "CE";
        if (q && q.ltp > 0) changed.push(this.openTrade("B", cy, kind, cy.botId, q, o.t, `point 3: ${kind} up ${(100 * (bot / cy.botLow - 1)).toFixed(1)}% from low, gap ${(100 * gap / cy.maxGap).toFixed(0)}% of max`));
      }
    }
    return changed;
  }

  private armed(tr: CycleTrade): boolean {
    return tr.leg === "A" && this.peakGap - this.entryGap >= CYCLE_TUNE.armCost * costPerShare(tr.entryLtp, this.lot);
  }
  private openTrade(leg: "A" | "B", cy: Cycle, kind: "CE" | "PE", id: string, q: LegQuote, t: number, reason: string): CycleTrade {
    const tr: CycleTrade = {
      id: `${STRATEGY_ID}|${this.symbol}|${t}|${leg}|${++this.seq}`,
      strategy: STRATEGY_ID, symbol: this.symbol, leg, kind, securityId: id, strike: cy.strike, lot: this.lot,
      circleTs: cy.t0, entryTs: t, entryLtp: q.ltp, entryFill: fillPrice(q.ltp, "buy", q.quote, t), status: "open", reason,
      dte: this.profile.dte, dayType: this.profile.dayType,
    };
    this.open = tr; this.trades.push(tr);
    return tr;
  }
  private close(tr: CycleTrade, q: LegQuote, t: number, why: string) {
    tr.exitTs = t; tr.exitLtp = q.ltp; tr.exitFill = fillPrice(q.ltp, "sell", q.quote, t); tr.exitWhy = why; tr.status = "closed";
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
