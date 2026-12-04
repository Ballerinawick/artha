/**
 * The desk follows the live ATM (the strike nearest the future), without touching the circle rules.
 *
 * cross-math's reduceAtm is unchanged. This module only decides which CE/PE pair it is shown:
 * - The ATM is re-picked from the live future at every step, with a small band (hysteresis) so a
 *   future sitting on the midpoint does not flip the strike every minute.
 * - After a switch to a new strike, that strike's candles are only shown from the switch on. A circle
 *   is two closes on opposite sides of ONE strike's CE and PE, so it can only form after the switch;
 *   a cross that happened on that strike before it was ATM is never bought late. No circle is ever
 *   built from one strike's close and another strike's close.
 * - An open trade keeps being managed on its own contract, with its full history, until it exits,
 *   whatever the ATM does meanwhile.
 * Shared by the Lightsail desk (watcher.server.ts) and the chart replay (circle-chart.ts), so the
 * /circles page replays exactly what the desk did.
 */
import { crossPnl, reduceAtm, type BookSnap, type CrossFrame, type CrossTune, type EntryGate, type SessionCut, type WaveLeg } from "./cross-math.ts";

const MINUTE = 60_000;

/** Band: switch only once the new strike is nearer by this share of one strike step. */
export const ATM_BAND = 0.2;
/** At session start the desk looks back this far for a circle, so a restart never replays the morning. */
export const START_LOOKBACK_MS = 3 * MINUTE;

export type FollowState = { strike: number | null; since: number };

export function startState(now: number): FollowState {
  return { strike: null, since: now - START_LOOKBACK_MS };
}

/** Smallest gap between neighbouring strikes (50 for Nifty, 100 for Bank Nifty, 10 or 20 for stocks). */
export function strikeStep(strikes: number[]): number {
  const sorted = [...new Set(strikes)].sort((a, b) => a - b);
  let step = Number.POSITIVE_INFINITY;
  for (let i = 1; i < sorted.length; i++) step = Math.min(step, sorted[i]! - sorted[i - 1]!);
  return Number.isFinite(step) && step > 0 ? step : 0;
}

/** Nearest strike to the anchor, but keep `current` until the nearest one is closer by band x step. */
export function pickAtm(strikes: number[], anchor: number, current: number | null, band = ATM_BAND): number | null {
  if (!(anchor > 0) || !strikes.length) return current;
  let nearest = strikes[0]!;
  for (const s of strikes) if (Math.abs(s - anchor) < Math.abs(nearest - anchor)) nearest = s;
  if (current == null || !strikes.includes(current) || nearest === current) return nearest;
  const step = strikeStep(strikes);
  const gain = Math.abs(anchor - current) - Math.abs(anchor - nearest);
  return gain >= band * step ? nearest : current;
}

/** Strikes that have both a CE and a PE leg that is ready (has a price). */
export function pairStrikes(legs: WaveLeg[], ready: (leg: WaveLeg) => boolean): number[] {
  const ce = new Set<number>();
  const pe = new Set<number>();
  for (const leg of legs) {
    if (!ready(leg)) continue;
    if (leg.contract.type === "CE") ce.add(leg.contract.strike);
    else if (leg.contract.type === "PE") pe.add(leg.contract.strike);
  }
  return [...ce].filter((s) => pe.has(s)).sort((a, b) => a - b);
}

/** The leg's candles and prints from `since` on: a close (bar start + 60 s) before `since` is dropped. */
export function trimFrom(leg: WaveLeg, since: number): WaveLeg {
  return {
    ...leg,
    bars: leg.bars.filter((bar) => bar.t + MINUTE >= since),
    prints: leg.prints.filter((print) => print.t >= since),
    seconds: leg.seconds?.filter((print) => print.t >= since),
  };
}

export type FollowInput = {
  book: BookSnap;
  state: FollowState;
  /** Every option leg the desk follows (FUT legs are ignored). */
  legs: WaveLeg[];
  /** The future's price now. */
  anchor: number;
  now: number;
  lot: number;
  expiry: string;
  cut: SessionCut;
  frame: CrossFrame;
  tune: CrossTune;
  ready?: (leg: WaveLeg) => boolean;
  /** Optional entry filter (breadth.ts); can only skip entries. */
  gate?: EntryGate;
};

export type FollowOutput = { book: BookSnap; state: FollowState; switched: boolean };

const hasPrice = (leg: WaveLeg) => leg.ltp > 0 || leg.bars.length > 0;

export function followStep(input: FollowInput): FollowOutput {
  const options = input.legs.filter((leg) => leg.contract.type === "CE" || leg.contract.type === "PE");
  const open = input.book.trades.find((trade) => trade.status === "open") ?? null;
  const strikes = pairStrikes(options, input.ready ?? hasPrice);
  const strike = pickAtm(strikes, input.anchor, input.state.strike);
  let state = input.state;
  let switched = false;
  if (strike != null && strike !== state.strike) {
    // The first pick of a session keeps the start look-back; every later switch starts clean.
    state = { strike, since: state.strike == null ? state.since : input.now };
    switched = state.strike !== input.state.strike && input.state.strike != null;
  }
  const byId = new Map(options.map((leg) => [leg.contract.securityId, leg]));
  const shown: WaveLeg[] = [];
  let anchor = 0;
  if (state.strike != null) {
    const ce = options.find((leg) => leg.contract.type === "CE" && leg.contract.strike === state.strike);
    const pe = options.find((leg) => leg.contract.type === "PE" && leg.contract.strike === state.strike);
    if (ce && pe) {
      const isOpenPair = !!open && open.ceId === ce.contract.securityId && open.peId === pe.contract.securityId;
      shown.push(isOpenPair ? ce : trimFrom(ce, state.since), isOpenPair ? pe : trimFrom(pe, state.since));
      // reduceAtm picks the strike nearest its anchor among the legs it is given: the ATM itself.
      anchor = state.strike;
    }
  }
  if (open) {
    for (const id of [open.ceId, open.peId]) {
      const leg = byId.get(id);
      if (leg && !shown.some((row) => row.contract.securityId === id)) shown.push(leg);
    }
  }
  let next = reduceAtm(input.book, shown, input.lot, input.expiry, anchor, input.now, input.cut, input.frame, input.tune, input.gate);
  // Belt and braces: an entry stamped before the current strike became ATM is never kept.
  const before = new Set(input.book.trades.map((trade) => trade.id));
  const late = next.trades.filter((trade) => !before.has(trade.id) && trade.entryTs < state.since);
  if (late.length) {
    const drop = new Set(late.map((trade) => trade.id));
    const lostPnl = late.filter((t) => t.status === "closed").reduce((sum, t) => sum + crossPnl(t, t.buy.exit ?? t.buy.entry, true), 0);
    next = { ...next, trades: next.trades.filter((trade) => !drop.has(trade.id)), total: next.total - late.length, closedPnl: next.closedPnl - lostPnl };
  }
  return { book: next, state, switched };
}

/**
 * When the circle that triggered a trade formed: the last candle close at or before the entry where
 * the trade's CE and PE closes changed sides. Falls back to the entry time.
 */
export function circleTimeOf(trade: { entryTs: number; ceId: string; peId: string }, legs: WaveLeg[]): number {
  const ce = legs.find((leg) => leg.contract.securityId === trade.ceId);
  const pe = legs.find((leg) => leg.contract.securityId === trade.peId);
  if (!ce || !pe) return trade.entryTs;
  const put = new Map(pe.bars.map((bar) => [bar.t, bar.c]));
  const closes = ce.bars
    .filter((bar) => put.has(bar.t) && bar.t + MINUTE <= trade.entryTs)
    .sort((a, b) => a.t - b.t)
    .map((bar) => ({ t: bar.t + MINUTE, d: bar.c - put.get(bar.t)! }));
  for (let i = closes.length - 1; i > 0; i--) {
    if (closes[i]!.d * closes[i - 1]!.d < 0) return closes[i]!.t;
  }
  return trade.entryTs;
}

/** Strikes to follow: the ATM and `wing` either side (ATM±2 = 1 ATM, 2 ITM, 2 OTM per side). */
export function windowStrikes(strikes: number[], anchor: number, wing = 2): number[] {
  if (!(anchor > 0) || !strikes.length) return [];
  const sorted = [...new Set(strikes)].sort((a, b) => a - b);
  let at = 0;
  for (let i = 1; i < sorted.length; i++) if (Math.abs(sorted[i]! - anchor) < Math.abs(sorted[at]! - anchor)) at = i;
  return sorted.slice(Math.max(0, at - wing), at + wing + 1);
}
