/** ATM only. Buy the rising leg at the circle, one lot.
 *  Hold while that leg stays ahead. A ₹5 lead that gives back ₹2 closes the buy.
 *  If the other leg is ahead by ₹2 after entry, the idea is dead: get out. In the "close" frame, if the
 *  legs swapped on that exit close and the new circle confirms, buy it (stop-and-reverse).
 *  Default flat is 15:29. The Lightsail desk passes its own cut; the circle rules do not change.
 *
 *  Three frames:
 *  - "1m" (default here, used by backtests): detect on closed 1-minute bars. The paper time is
 *    interpolated, and a "turned" exit is stamped at the peak, so both read 1–2 minutes earlier
 *    than the moment the desk can actually fire a live order.
 *  - "close" (the desk default): the same closed 1-minute candles you see on the chart, but every
 *    entry and exit is stamped at the candle close that confirms it, at that close's price. The desk
 *    acts on the first tick after that close, so paper, live and chart agree. An entry also needs the
 *    rising leg ahead by max(₹1, 0.1% of premium) at a close (ARTHA_CROSS_MIN_GAP / _PCT), within
 *    2 candles of the cross; ARTHA_CROSS_CONFIRM_BARS asks for more consecutive closes.
 *  - "live": detect on 1-second LTP prints. Fast, but it trades tick noise (scalping on fake crosses);
 *    kept behind ARTHA_CROSS_FRAME=live.
 */

import { istClock } from "../market/hours.ts";

export const CROSS_BROKERAGE = 60;
const GAP_MS = 6 * 60 * 1000;
const MINUTE = 60_000;
const OPEN = 9 * 60 + 15;
const CASH_LAST = 15 * 60 + 20;
const CASH_FLAT = 15 * 60 + 29;

export type SessionCut = { firstEntry?: number; lastEntry: number; flat: number };

export const CASH_CUT: SessionCut = { lastEntry: CASH_LAST, flat: CASH_FLAT };

export type CrossFrame = "1m" | "live" | "close";

/** The desk uses confirmed candle closes unless ARTHA_CROSS_FRAME is "live" or "1m". */
export function crossFrame(env: NodeJS.Dict<string> = process.env): CrossFrame {
  const raw = env.ARTHA_CROSS_FRAME?.trim();
  if (raw === "live" || raw === "1m") return raw;
  return "close";
}

/** Confirmation for the "close" frame. */
export type CrossTune = {
  /** The rising leg must lead by at least this many rupees at a confirming close. */
  minGap: number;
  /** ...and by at least this percent of the average premium of the two legs. */
  minGapPct: number;
  /** Consecutive closes on the new side, counting the crossing close itself. */
  confirmBars: number;
  /** Give up on a cross that has not confirmed within this many closes. */
  maxWaitBars: number;
  /** Stop-and-reverse: when a trade is closed by the opposite circle (the legs swap at the exit close),
   *  that circle is bought in the new rising leg once it confirms, instead of waiting for another one. */
  reverse: boolean;
  /** How an open trade is closed in the "close" frame (entries are unchanged). */
  exit?: ExitTune;
};

/** Optional entry filter (the desk adds it, see breadth.ts). It can only REMOVE an entry: false skips that
 *  circle. Exits, the open trade and orders are untouched. Kept out of CrossTune, which is sent to the browser. */
export type EntryGate = (hit: Hit) => boolean;

/**
 * Exit watcher ("watch", the default): from the moment of entry, on every 1-second print (and every
 * close), track the peak lead of the held leg over the other leg. Exit as soon as the lead has fallen
 * from that peak by
 *   giveback = max(giveMin ₹, giveMinPct % of the held leg's entry price, givePct % of the gain),
 * where gain = peak lead − lead at entry. No ₹5 arming. The flipped exit (other leg ahead by ₹2 at a
 * close) stays. giveMinPct scales the floor down for cheap stock options.
 * "turned" is the old rule: on 1-minute closes, a ₹5 lead that gives back ₹2.
 */
export type ExitTune = {
  mode: "watch" | "turned" | "dyn";
  giveMin: number;
  giveMinPct: number;
  givePct: number;
  /** "flipped" at a close when the other leg leads by min(₹2, max(₹0.5, flipPct% of the entry price)); 0 = always ₹2. */
  flipPct?: number;
  /** "dyn" only (see DynExit). Absent fields take DEFAULT_DYN. */
  dyn?: Partial<DynExit>;
};

/**
 * Dynamic exit ("dyn", the default since dyn1): a peak-LTP trailing exit on the HELD leg, scaled to that
 * contract's own movement. No fixed rupee thresholds anywhere in it.
 *
 *   noise = median |change of the held leg's 1-minute close| over the last `noiseMins` completed minutes
 *           before the entry (closes from 09:16; a missing minute breaks the chain), frozen at entry so the
 *           live desk and the history replay use the same number. Fewer than `minSamples` changes (a strike
 *           that just became ATM): noise = fallbackPct % of the entry price.
 *   Every distance below is clamped to [floorPct %, capPct %] of the entry price.
 *
 *   From the entry, on every 1 s print and every close, keep the highest LTP of the held leg since entry.
 *   1. Until that peak is armK × noise above the entry: exit only if the LTP falls kInit × noise below the
 *      entry ("stopped"). A confirmed entry often dips first; a tight trail here sold the AXISBANK 09:31
 *      trade at 09:32 before it ran to 37.
 *   2. After that: exit as soon as the LTP is k × noise back from the peak ("shrank"), i.e. close to the max.
 *   "flipped" (the other leg ahead by flipPct % of the entry price at a close) and the 15:15 square-off stay.
 *
 * Optional profit lock (lockAt > 0, off by default): costUnit = (CROSS_BROKERAGE + 2 ticks × qty) / qty,
 * this trade's own round-trip cost per unit. Once the LTP has been at entry + lockAt × costUnit, the trade
 * exits ("locked") when the LTP is back at entry + costUnit.
 */
export type DynExit = {
  /** Trailing giveback from the peak LTP once armed, in noise units. */
  k: number;
  /** Before it is armed: stop when the LTP is this many noise units below the entry. */
  kInit: number;
  /** Armed once the peak LTP is this many noise units above the entry. */
  armK: number;
  noiseMins: number;
  floorPct: number;
  capPct: number;
  minSamples: number;
  fallbackPct: number;
  lockAt: number;
};

// Tuned on 30 Nov + 1 Dec real ticks (ten1): ₹1.5 / 10% lost more than the old "turned" rule after costs;
// a ₹3 floor with 30% of the gain was the simplest setting ahead of it with both ATM anchors.
/** The ten1 rule (fixed ₹3 floor / 30% of gain), kept for ARTHA_EXIT_MODE=watch. */
export const WATCH_EXIT: ExitTune = { mode: "watch", giveMin: 3, giveMinPct: 0, givePct: 30, flipPct: 5 };
// dyn1 defaults, from 33 real trades on 11-30 … 12-03 (entries unchanged; see the dyn1 PR for the grids):
// a wide first stop (6× noise) survives the dip that usually follows a confirmed entry; once the LTP is
// 1× noise above the entry the exit trails 1× noise from the peak. kInit 4 cut too many winners early;
// k 0.5 or 1.25+ and armK 0.5 or 2+ were clearly worse. The profit lock cost money on this sample, so it
// is off by default (ARTHA_EXIT_LOCK_AT=2 turns it on).
export const DEFAULT_DYN: DynExit = { k: 1, kInit: 6, armK: 1, noiseMins: 15, floorPct: 0.5, capPct: 10, minSamples: 5, fallbackPct: 2, lockAt: 0 };
export const DEFAULT_EXIT: ExitTune = { ...WATCH_EXIT, mode: "dyn", dyn: DEFAULT_DYN };

// minGapPct 0.5: a BANKNIFTY ATM near ₹1,180 needs ~₹5.9, NIFTY near ₹100 still ₹1 (the floor).
// 0.1% (₹1.18 on BANKNIFTY) let one-minute noise confirm, then flip out a minute later.
export const DEFAULT_TUNE: CrossTune = { minGap: 1, minGapPct: 0.5, confirmBars: 1, maxWaitBars: 2, reverse: true, exit: DEFAULT_EXIT };

function exitMode(raw: string | undefined): ExitTune["mode"] {
  const mode = raw?.trim().toLowerCase();
  return mode === "turned" ? "turned" : mode === "watch" ? "watch" : "dyn";
}

export function crossTune(env: NodeJS.Dict<string> = process.env): CrossTune {
  const num = (key: string, fallback: number, min: number, max: number) => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  };
  const confirmBars = Math.round(num("ARTHA_CROSS_CONFIRM_BARS", DEFAULT_TUNE.confirmBars, 1, 5));
  return {
    minGap: num("ARTHA_CROSS_MIN_GAP", DEFAULT_TUNE.minGap, 0, 100),
    minGapPct: num("ARTHA_CROSS_MIN_GAP_PCT", DEFAULT_TUNE.minGapPct, 0, 10),
    confirmBars,
    maxWaitBars: Math.max(confirmBars + 1, DEFAULT_TUNE.maxWaitBars),
    reverse: !["0", "off", "false", "no"].includes(env.ARTHA_CROSS_REVERSE?.trim().toLowerCase() ?? ""),
    exit: {
      mode: exitMode(env.ARTHA_EXIT_MODE),
      giveMin: num("ARTHA_EXIT_GIVE_MIN", DEFAULT_EXIT.giveMin, 0.05, 100),
      giveMinPct: num("ARTHA_EXIT_GIVE_MIN_PCT", DEFAULT_EXIT.giveMinPct, 0, 50),
      givePct: num("ARTHA_EXIT_GIVE_PCT", DEFAULT_EXIT.givePct, 0, 90),
      flipPct: num("ARTHA_EXIT_FLIP_PCT", DEFAULT_EXIT.flipPct ?? 0, 0, 50),
      dyn: {
        k: num("ARTHA_EXIT_K", DEFAULT_DYN.k, 0.5, 10),
        kInit: num("ARTHA_EXIT_K_INIT", DEFAULT_DYN.kInit, 0.5, 50),
        armK: num("ARTHA_EXIT_ARM_K", DEFAULT_DYN.armK, 0, 20),
        noiseMins: Math.round(num("ARTHA_EXIT_NOISE_MINS", DEFAULT_DYN.noiseMins, 5, 60)),
        floorPct: num("ARTHA_EXIT_FLOOR_PCT", DEFAULT_DYN.floorPct, 0.1, 10),
        capPct: num("ARTHA_EXIT_CAP_PCT", DEFAULT_DYN.capPct, 1, 50),
        minSamples: DEFAULT_DYN.minSamples,
        fallbackPct: num("ARTHA_EXIT_FALLBACK_PCT", DEFAULT_DYN.fallbackPct, 0.1, 20),
        lockAt: num("ARTHA_EXIT_LOCK_AT", DEFAULT_DYN.lockAt, 0, 20),
      },
    },
  };
}

/** After a live cross, the rising leg must be at least this far ahead before we buy. */
export const LIVE_CROSS_LEAD = 1;
/** Ignore exit signals this long after a live entry, so a single noisy tick does not bounce us out. */
export const LIVE_HOLD_MS = 3_000;
/** After a live exit, do not buy the same idea again this soon. */
export const LIVE_COOLDOWN_MS = 15_000;

/** Our lead must open by at least this much before a turn is a real high. */
const REAL_EXPAND = 5;
/** Our lead must fall at least this far from that high before the buy is closed. */
const REAL_GIVE = 2;
/** The other leg this far ahead, on a minute after the entry, means the circle failed. */
const FLIP = 2;

export type ExitWhy = "turned" | "flipped" | "flat" | "shrank" | "locked" | "stopped";

export type WaveLeg = {
  contract: { securityId: string; type: string; strike: number };
  ltp: number;
  bars: { t: number; c: number }[];
  prints: { t: number; c: number }[];
  seconds?: { t: number; c: number }[];
};

export type Hit = {
  id: string;
  t: number;
  ceId: string;
  peId: string;
  ceStrike: number;
  peStrike: number;
  ce: number;
  pe: number;
  ceDelta: number;
  peDelta: number;
  /** "close": the candle close where the legs changed sides (the circle); `t` is the confirming close. */
  crossT?: number;
};

export type CrossSide = {
  type: "CE" | "PE";
  strike: number;
  securityId: string;
  entry: number;
  exit?: number;
  mark: number;
};

export type CrossTrade = {
  id: string;
  pair: string;
  ceId: string;
  peId: string;
  entryTs: number;
  exitTs?: number;
  lots: number;
  lot: number;
  expiry: string;
  frame: CrossFrame;
  reason: string;
  exitWhy?: ExitWhy;
  buy: CrossSide;
  status: "open" | "closed";
};

export type BookSnap = {
  trades: CrossTrade[];
  seen: string[];
  total: number;
  closedPnl: number;
};

export const EMPTY_BOOK: BookSnap = { trades: [], seen: [], total: 0, closedPnl: 0 };

type Point = { t: number; price: number };
type Quote = { t: number; ce: number; pe: number };

export function atmPair(legs: WaveLeg[], anchor: number): { ce: WaveLeg; pe: WaveLeg } | null {
  if (!(anchor > 0)) return null;
  const strikes = [...new Set(legs.map((leg) => leg.contract.strike))].filter((strike) => {
    return (
      legs.some((leg) => leg.contract.strike === strike && leg.contract.type === "CE") &&
      legs.some((leg) => leg.contract.strike === strike && leg.contract.type === "PE")
    );
  });
  if (!strikes.length) return null;
  const strike = strikes.reduce((best, next) => (Math.abs(next - anchor) < Math.abs(best - anchor) ? next : best));
  const ce = legs.find((leg) => leg.contract.type === "CE" && leg.contract.strike === strike);
  const pe = legs.find((leg) => leg.contract.type === "PE" && leg.contract.strike === strike);
  if (!ce || !pe) return null;
  return { ce, pe };
}

export function reduceAtm(
  book: BookSnap,
  legs: WaveLeg[],
  lot: number,
  expiry: string,
  anchor: number,
  now = Date.now(),
  cut: SessionCut = CASH_CUT,
  frame: CrossFrame = "1m",
  tune: CrossTune = DEFAULT_TUNE,
  gate?: EntryGate,
): BookSnap {
  const seen = new Set(book.seen);
  let trades = book.trades;
  let total = book.total;
  let closedPnl = book.closedPnl;
  let changed = false;
  let open = trades.find((trade) => trade.status === "open") ?? null;
  const pair = atmPair(legs, anchor);
  const cePts = pair ? samplesOf(pair.ce, now, frame) : [];
  const pePts = pair ? samplesOf(pair.pe, now, frame) : [];
  const hits = !pair
    ? []
    : frame === "live"
      ? liveHits(pair.ce, cePts, pair.pe, pePts)
      : frame === "close"
        ? closeHits(pair.ce, cePts, pair.pe, pePts, tune)
        : pairHits(pair.ce, cePts, pair.pe, pePts);

  const exitTune = tune.exit ?? DEFAULT_EXIT;
  const watching = frame === "close" && (exitTune.mode === "watch" || exitTune.mode === "dyn");
  const closeOpen = (at: Quote, why: ExitWhy) => {
    if (!open) return;
    const closed = closeAt(open, at, why);
    closedPnl += crossPnl(closed, closed.buy.exit ?? closed.buy.entry, true);
    trades = trades.map((trade) => (trade.id === closed.id ? closed : trade));
    open = null;
    changed = true;
  };

  for (const hit of hits) {
    if (open && hit.ceId === open.ceId && hit.peId === open.peId) {
      // "close": the exit close itself counts, so a circle that confirms on the close that ends the
      // trade is seen right after that exit (stop-and-reverse below), not one step later.
      const turn = watching
        ? watchOf(open, legs, now, hit.t + 1, exitTune)
        : turnOf(open, quotesOf(open, legs, now, frame), frame === "close" ? hit.t + 1 : hit.t, frame);
      if (turn) closeOpen(turn.at, turn.why);
    }
    if (seen.has(hit.id)) continue;
    if (open) continue;
    seen.add(hit.id);
    changed = true;
    const last = latestTs(trades);
    // "close": never on the same close as the last exit (a flip exit must not switch into the other leg).
    // "close": the circle itself must form after the last exit. A cross that happened while a trade was
    // open (or the flip that closed it) is never bought later, even if it confirms after the exit.
    // Stop-and-reverse ("close" only): the circle that formed on the very close that ended the last
    // trade, on the same pair, in the other leg, is that trade's opposite circle: buy it once confirmed.
    // With the exit watcher the exit is a 1 s print, not a close, so the opposite circle's crossing close
    // can be just before or just after it: any circle of the same pair, in the other leg, that crossed
    // while that trade was held and confirms after it ended, is its reversal.
    const reversal =
      frame === "close" &&
      tune.reverse !== false &&
      (watching ? hit.crossT != null && hit.crossT <= last && reversesHeld(trades, hit, last) : hit.crossT === last && reversesLast(trades, hit, last));
    const tooSoon = frame === "close" ? (hit.crossT ?? hit.t) <= last && !reversal : hit.t < last + (frame === "live" ? LIVE_COOLDOWN_MS : 0);
    if (!canEnter(hit.t, cut) || tooSoon) continue;
    if (gate && !gate(hit)) continue;
    const opened = openFrom(hit, lot, expiry, frame);
    if (!opened) continue;
    total += 1;
    trades = [opened, ...trades];
    open = opened;
  }

  if (open) {
    const path = quotesOf(open, legs, now, frame);
    const turn = watching ? watchOf(open, legs, now, Number.POSITIVE_INFINITY, exitTune) : turnOf(open, path, Number.POSITIVE_INFINITY, frame);
    if (turn) closeOpen(turn.at, turn.why);
    else if (mustFlat(now, cut)) {
      const last = [...path].reverse().find((point) => istClock(new Date(point.t)).minutes <= cut.flat);
      if (last) closeOpen(last, "flat");
    }
  }

  if (!changed) return book;
  return { trades: trimTrades(trades), seen: trimSeen(seen), total, closedPnl };
}

export function crossPnl(trade: CrossTrade, buyPx: number, charge: boolean): number {
  const qty = trade.lots * trade.lot;
  const gross = (buyPx - trade.buy.entry) * qty;
  return gross - (charge ? CROSS_BROKERAGE : 0);
}

export function markTrades(trades: CrossTrade[], priceOf: (id: string) => number | undefined): CrossTrade[] {
  let changed = false;
  const next = trades.map((trade) => {
    if (trade.status !== "open") return trade;
    const buyPx = priceOf(trade.buy.securityId);
    if (!(buyPx && buyPx > 0) || buyPx === trade.buy.mark) return trade;
    changed = true;
    return { ...trade, buy: { ...trade.buy, mark: buyPx } };
  });
  return changed ? next : trades;
}

function openFrom(hit: Hit, lot: number, expiry: string, frame: CrossFrame = "1m"): CrossTrade | null {
  const buyPut = hit.ceDelta < 0 && hit.peDelta > 0;
  const buyCall = hit.ceDelta > 0 && hit.peDelta < 0;
  if ((!buyPut && !buyCall) || !(lot > 0)) return null;
  const buyType = buyPut ? "PE" : "CE";
  return {
    id: hit.id,
    pair: `${hit.ceId}|${hit.peId}`,
    ceId: hit.ceId,
    peId: hit.peId,
    entryTs: hit.t,
    lots: 1,
    lot,
    expiry,
    frame,
    reason: buyCall ? "Call rising" : "Put rising",
    buy: side(buyType, hit),
    status: "open",
  };
}

function side(type: "CE" | "PE", hit: Hit): CrossSide {
  const call = type === "CE";
  const price = call ? hit.ce : hit.pe;
  return {
    type,
    strike: call ? hit.ceStrike : hit.peStrike,
    securityId: call ? hit.ceId : hit.peId,
    entry: price,
    mark: price,
  };
}

function closeAt(trade: CrossTrade, at: Quote, why: ExitWhy): CrossTrade {
  const buyExit = trade.buy.type === "CE" ? at.ce : at.pe;
  return {
    ...trade,
    status: "closed",
    exitTs: at.t,
    exitWhy: why,
    buy: { ...trade.buy, exit: buyExit, mark: buyExit },
  };
}

/** The trade that exited at `at` was on this hit's pair, in the other leg. */
function reversesLast(trades: CrossTrade[], hit: Hit, at: number): boolean {
  const side = hit.ceDelta > 0 && hit.peDelta < 0 ? "CE" : hit.ceDelta < 0 && hit.peDelta > 0 ? "PE" : null;
  if (!side) return false;
  return trades.some(
    (trade) => trade.status === "closed" && trade.exitTs === at && trade.ceId === hit.ceId && trade.peId === hit.peId && trade.buy.type !== side,
  );
}

/** The trade that ended at `at` was on this hit's pair, in the other leg, and the hit's circle formed while it was held. */
function reversesHeld(trades: CrossTrade[], hit: Hit, at: number): boolean {
  const side = hit.ceDelta > 0 && hit.peDelta < 0 ? "CE" : hit.ceDelta < 0 && hit.peDelta > 0 ? "PE" : null;
  if (!side || hit.crossT == null) return false;
  return trades.some(
    (trade) =>
      trade.status === "closed" &&
      trade.exitTs === at &&
      trade.ceId === hit.ceId &&
      trade.peId === hit.peId &&
      trade.buy.type !== side &&
      hit.crossT! > trade.entryTs &&
      hit.t >= at,
  );
}

function latestTs(trades: CrossTrade[]): number {
  let last = 0;
  for (const trade of trades) last = Math.max(last, trade.exitTs ?? trade.entryTs);
  return last;
}

function quotesOf(trade: CrossTrade, legs: WaveLeg[], now: number, frame: CrossFrame = "1m"): Quote[] {
  const ce = legs.find((leg) => leg.contract.securityId === trade.ceId);
  const pe = legs.find((leg) => leg.contract.securityId === trade.peId);
  if (!ce || !pe) return [];
  return align(samplesOf(ce, now, frame), samplesOf(pe, now, frame));
}

function leadOf(trade: CrossTrade, point: Quote): number {
  return trade.buy.type === "CE" ? point.ce - point.pe : point.pe - point.ce;
}

function turnOf(trade: CrossTrade, path: Quote[], until: number, frame: CrossFrame = "1m"): { at: Quote; why: ExitWhy } | null {
  let peak = 0;
  let at: Quote | null = null;
  const entryMinute = Math.floor(trade.entryTs / MINUTE);
  const holdUntil = frame === "live" ? trade.entryTs + LIVE_HOLD_MS : 0;
  for (const point of path) {
    if (point.t <= trade.entryTs || point.t >= until) continue;
    if (frame === "live") {
      if (point.t < holdUntil) continue;
    } else if (frame === "1m" && Math.floor(point.t / MINUTE) <= entryMinute) continue;
    const lead = leadOf(trade, point);
    if (lead > peak) {
      peak = lead;
      at = point;
      continue;
    }
    // 1m books the exit at the peak (known only after the next close). "close" and "live" book it
    // at the confirming quote, which is when and roughly where a market sell actually goes out.
    if (at && peak >= REAL_EXPAND && peak - lead >= REAL_GIVE) return { at: frame === "1m" ? at : point, why: "turned" };
    if (lead <= -FLIP) return { at: point, why: "flipped" };
  }
  return null;
}

/** The "flipped" distance for one trade: FLIP (₹2), scaled down for cheap premiums when flipPct > 0 (never under ₹0.5). */
export function flipOf(tune: ExitTune, entryPrice: number): number {
  const pct = tune.flipPct ?? 0;
  return pct > 0 ? Math.min(FLIP, Math.max(0.5, (pct / 100) * entryPrice)) : FLIP;
}

/** Giveback for one trade at a given gain (see ExitTune). */
export function givebackOf(tune: ExitTune, entryPrice: number, gain: number): number {
  return Math.max(tune.giveMin, (tune.giveMinPct / 100) * entryPrice, (tune.givePct / 100) * Math.max(0, gain));
}

/**
 * The exit watcher. Path: every 1-second print of either leg (the other leg at its last known price,
 * never interpolated, so nothing is read before it printed), plus every 1-minute close. Returns the
 * first point after entry where the lead fell from its peak by the giveback ("shrank"), or a close
 * where the other leg leads by FLIP ("flipped").
 */
function watchOf(trade: CrossTrade, legs: WaveLeg[], now: number, until: number, tune: ExitTune): { at: Quote; why: ExitWhy } | null {
  const ce = legs.find((leg) => leg.contract.securityId === trade.ceId);
  const pe = legs.find((leg) => leg.contract.securityId === trade.peId);
  if (!ce || !pe) return null;
  const closes = holdAlign(samplesOf(ce, now, "close"), samplesOf(pe, now, "close"));
  const ticks = holdAlign(printsOf(ce, now, trade.entryTs), printsOf(pe, now, trade.entryTs));
  const closeAtT = new Set(closes.map((q) => q.t));
  const path = [...ticks.map((q) => ({ q, close: false })), ...closes.map((q) => ({ q, close: true }))].sort((a, b) => a.q.t - b.q.t || Number(a.close) - Number(b.close));
  // Lead at entry: held leg's entry price minus the other leg then. Unknown (restored book, no quote) ->
  // the first point after entry is the reference.
  let start = trade.buy.entry - otherAt(trade, closes, ticks);
  const flip = flipOf(tune, trade.buy.entry);
  if (tune.mode === "dyn") return dynOf(trade, path, closes, closeAtT, until, tune);
  let peak = start;
  for (const { q, close } of path) {
    if (q.t <= trade.entryTs || q.t >= until) continue;
    const lead = leadOf(trade, q);
    if (!Number.isFinite(start)) start = peak = lead;
    if (lead > peak) peak = lead;
    if (peak - lead >= givebackOf(tune, trade.buy.entry, peak - start) - 1e-9) return { at: q, why: "shrank" };
    if (close && closeAtT.has(q.t) && lead <= -flip) return { at: q, why: "flipped" };
  }
  return null;
}

/** The "dyn" watcher (see DynExit): peak LTP of the held leg since entry, giveback from its own noise. */
function dynOf(
  trade: CrossTrade,
  path: { q: Quote; close: boolean }[],
  closes: Quote[],
  closeAtT: Set<number>,
  until: number,
  tune: ExitTune,
): { at: Quote; why: ExitWhy } | null {
  const plan = dynPlanFor(tune.dyn, trade.buy.type, trade.buy.entry, trade.entryTs, trade.lots, trade.lot, closes);
  const held = (q: Quote) => (trade.buy.type === "CE" ? q.ce : q.pe);
  const flip = ((tune.flipPct ?? 0) / 100) * trade.buy.entry;
  let peak = trade.buy.entry;
  let trailing = plan.arm <= trade.buy.entry;
  let locked = false;
  for (const { q, close } of path) {
    if (q.t <= trade.entryTs || q.t >= until) continue;
    const px = held(q);
    if (px > peak) peak = px;
    if (!trailing && peak >= plan.arm - 1e-9) trailing = true;
    if (trailing) {
      if (peak - px >= plan.give - 1e-9) return { at: q, why: "shrank" };
    } else if (px <= plan.stop + 1e-9) return { at: q, why: "stopped" };
    if (plan.lockArm > 0) {
      if (px >= plan.lockArm - 1e-9) locked = true;
      else if (locked && px <= plan.lockFloor + 1e-9) return { at: q, why: "locked" };
    }
    if (flip > 0 && close && closeAtT.has(q.t) && leadOf(trade, q) <= -flip) return { at: q, why: "flipped" };
  }
  return null;
}

/** Per-unit cost of one round trip for a trade: brokerage plus one tick of slippage on each side. */
export function costUnit(trade: Pick<CrossTrade, "lots" | "lot">): number {
  const qty = Math.max(1, trade.lots * trade.lot);
  return CROSS_BROKERAGE / qty + 2 * 0.05;
}

/**
 * Noise of one leg at an entry: median absolute change of its 1-minute close over the last `mins`
 * completed minutes at or before `entryTs` (closes stamped 09:16 onward; a missing minute breaks the
 * chain). NaN when fewer than `minSamples` changes exist.
 */
export function legNoise(closes: Quote[], side: "CE" | "PE", entryTs: number, mins: number, minSamples: number): number {
  const px = (q: Quote) => (side === "CE" ? q.ce : q.pe);
  const recent = closes.filter((q) => q.t <= entryTs && q.t > entryTs - (mins + 1) * MINUTE && istClock(new Date(q.t)).minutes >= OPEN + 1);
  const moves: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    const a = recent[i - 1]!;
    const b = recent[i]!;
    if (b.t - a.t !== MINUTE) continue;
    moves.push(Math.abs(px(b) - px(a)));
  }
  if (moves.length < minSamples) return Number.NaN;
  moves.sort((x, y) => x - y);
  const mid = moves.length >> 1;
  return moves.length % 2 ? moves[mid]! : (moves[mid - 1]! + moves[mid]!) / 2;
}

export type DynPlanOut = { noise: number; give: number; stop: number; arm: number; lockArm: number; lockFloor: number; fallback: boolean };

/** Everything the dynamic exit needs for one trade, fixed at its entry. */
export function dynPlanFor(
  dynIn: Partial<DynExit> | undefined,
  side: "CE" | "PE",
  entry: number,
  entryTs: number,
  lots: number,
  lot: number,
  closes: Quote[],
): DynPlanOut {
  const d: DynExit = { ...DEFAULT_DYN, ...dynIn };
  const measured = legNoise(closes, side, entryTs, d.noiseMins, d.minSamples);
  const fallback = !Number.isFinite(measured);
  const noise = fallback ? (d.fallbackPct / 100) * entry : measured;
  const floor = (d.floorPct / 100) * entry;
  const cap = Math.max(floor, (d.capPct / 100) * entry);
  const clamp = (v: number) => Math.min(cap, Math.max(floor, v));
  const give = clamp(d.k * noise);
  const unit = costUnit({ lots, lot });
  return {
    noise,
    give,
    stop: entry - clamp(d.kInit * noise),
    arm: entry + (d.armK > 0 ? clamp(d.armK * noise) : 0),
    lockArm: d.lockAt > 0 ? entry + d.lockAt * unit : 0,
    lockFloor: entry + unit,
    fallback,
  };
}


/** The other leg's price at the entry (from the entry close, else the last print at or before it). */
function otherAt(trade: CrossTrade, closes: Quote[], ticks: Quote[]): number {
  const pick = (q: Quote) => (trade.buy.type === "CE" ? q.pe : q.ce);
  const atClose = closes.find((q) => q.t === trade.entryTs);
  if (atClose) return pick(atClose);
  let best: Quote | null = null;
  for (const q of ticks) {
    if (q.t > trade.entryTs) break;
    best = q;
  }
  return best ? pick(best) : Number.NaN;
}

/** Today's 1 s prints of a leg up to now, from shortly before `from` (despiked). */
function printsOf(leg: WaveLeg, now: number, from: number): Point[] {
  const inDay = todaySession(now);
  const map = new Map<number, number>();
  const prints = leg.prints ?? [];
  // Prints arrive in time order (a late one can be a few seconds out): walk back from the newest and
  // stop well before `from`, so a long day does not cost a full scan on every tick.
  for (let i = prints.length - 1; i >= 0; i--) {
    const print = prints[i]!;
    if (print.t < from - 600_000) break;
    if (!(print.c > 0) || print.t > now || print.t < from - 120_000 || !inDay(print.t)) continue;
    if (!map.has(print.t)) map.set(print.t, print.c);
  }
  return despike([...map.entries()].sort((a, b) => a[0] - b[0]).map(([t, price]) => ({ t, price })));
}

/** Both series on the union of their print times, each at its last known price (no interpolation). */
function holdAlign(ce: Point[], pe: Point[]): Quote[] {
  const out: Quote[] = [];
  let i = 0;
  let j = 0;
  let c = Number.NaN;
  let p = Number.NaN;
  while (i < ce.length || j < pe.length) {
    const ti = i < ce.length ? ce[i]!.t : Number.POSITIVE_INFINITY;
    const tj = j < pe.length ? pe[j]!.t : Number.POSITIVE_INFINITY;
    const t = Math.min(ti, tj);
    if (ti === t) c = ce[i++]!.price;
    if (tj === t) p = pe[j++]!.price;
    if (Number.isFinite(c) && Number.isFinite(p)) out.push({ t, ce: c, pe: p });
  }
  return out;
}

function canEnter(ts: number, cut: SessionCut): boolean {
  const clock = istClock(new Date(ts));
  if (clock.weekday === 0 || clock.weekday === 6) return false;
  return clock.minutes >= (cut.firstEntry ?? OPEN) && clock.minutes < cut.lastEntry;
}

function mustFlat(now: number, cut: SessionCut): boolean {
  const clock = istClock(new Date(now));
  if (clock.weekday === 0 || clock.weekday === 6) return true;
  return clock.minutes >= cut.flat;
}

/** Both series on the union of their times (exact value or linear interpolation; nothing outside a
 *  series' range). Inputs are sorted by time, so this is one merge pass: O(n), not O(n²). */
function align(ce: Point[], pe: Point[]): Quote[] {
  if (!ce.length || !pe.length) return [];
  const out: Quote[] = [];
  let i = 0;
  let j = 0;
  let a = 0;
  let b = 0;
  while (i < ce.length || j < pe.length) {
    const ti = i < ce.length ? ce[i]!.t : Number.POSITIVE_INFINITY;
    const tj = j < pe.length ? pe[j]!.t : Number.POSITIVE_INFINITY;
    const t = Math.min(ti, tj);
    if (ti === t) i += 1;
    if (tj === t) j += 1;
    while (a + 1 < ce.length && ce[a + 1]!.t <= t) a += 1;
    while (b + 1 < pe.length && pe[b + 1]!.t <= t) b += 1;
    const call = interp(ce, a, t);
    const put = interp(pe, b, t);
    if (call == null || put == null) continue;
    out.push({ t, ce: call, pe: put });
  }
  return out;
}

/** Value of a sorted series at t, given k = last index with points[k].t <= t (or 0). */
function interp(points: Point[], k: number, t: number): number | null {
  const point = points[k]!;
  if (t < points[0]!.t || t > points[points.length - 1]!.t) return null;
  if (point.t === t) return point.price;
  const next = points[k + 1];
  if (next && point.t < t && t < next.t) return lerp(point.t, point.price, next.t, next.price, t);
  return null;
}

function trimTrades(trades: CrossTrade[]): CrossTrade[] {
  const open = trades.filter((trade) => trade.status === "open");
  const closed = trades.filter((trade) => trade.status === "closed").slice(0, 120);
  return [...open, ...closed];
}

function trimSeen(seen: Set<string>): string[] {
  const ids = [...seen];
  return ids.length > 8000 ? ids.slice(-8000) : ids;
}

function pairHits(call: WaveLeg, cePts: Point[], put: WaveLeg, pePts: Point[]): Hit[] {
  const hits: Hit[] = [];
  let i = 0;
  let j = 0;
  while (i < cePts.length - 1 && j < pePts.length - 1) {
    const hit = segmentHit(call, cePts[i]!, cePts[i + 1]!, put, pePts[j]!, pePts[j + 1]!);
    if (hit) hits.push(hit);
    if (cePts[i + 1]!.t <= pePts[j + 1]!.t) i += 1;
    else j += 1;
  }
  return hits;
}

function segmentHit(call: WaveLeg, a0: Point, a1: Point, put: WaveLeg, b0: Point, b1: Point): Hit | null {
  if (call.contract.strike !== put.contract.strike) return null;
  if (a1.t - a0.t > GAP_MS || b1.t - b0.t > GAP_MS) return null;
  const t0 = Math.max(a0.t, b0.t);
  const t1 = Math.min(a1.t, b1.t);
  if (!(t1 > t0) || t1 - t0 > GAP_MS) return null;
  const ya0 = lerp(a0.t, a0.price, a1.t, a1.price, t0);
  const ya1 = lerp(a0.t, a0.price, a1.t, a1.price, t1);
  const yb0 = lerp(b0.t, b0.price, b1.t, b1.price, t0);
  const yb1 = lerp(b0.t, b0.price, b1.t, b1.price, t1);
  const d0 = ya0 - yb0;
  const d1 = ya1 - yb1;
  if (!(d0 * d1 < 0)) return null;
  const u = d0 / (d0 - d1);
  const t = t0 + u * (t1 - t0);
  const ce = ya0 + u * (ya1 - ya0);
  const pe = yb0 + u * (yb1 - yb0);
  if (!(ce > 0) || !(pe > 0)) return null;
  const bucket = Math.floor(t / MINUTE) * MINUTE;
  return {
    id: `1m|${call.contract.securityId}|${put.contract.securityId}|${bucket}`,
    t,
    ceId: call.contract.securityId,
    peId: put.contract.securityId,
    ceStrike: call.contract.strike,
    peStrike: put.contract.strike,
    ce,
    pe,
    ceDelta: a1.price - a0.price,
    peDelta: b1.price - b0.price,
  };
}


/** 1-second prints (and the current LTP), with closed 1-minute closes only as a fallback
 *  for minutes before the feed was up. A 1m bar is stamped at the minute start but holds the
 *  close, so the fallback point is placed at the last second of that minute. */
function liveSamples(leg: WaveLeg, now: number): Point[] {
  const forming = Math.floor(now / 60_000) * 60_000;
  const inDay = todaySession(now);
  const map = new Map<number, number>();
  for (const bar of leg.bars) {
    if (!(bar.c > 0) || !inDay(bar.t)) continue;
    const closeT = bar.t + 59_000;
    if (closeT >= forming || closeT > now) continue;
    map.set(closeT, bar.c);
  }
  for (const print of leg.prints ?? []) {
    if (!(print.c > 0) || print.t > now || !inDay(print.t)) continue;
    map.set(print.t, print.c);
  }
  if (leg.ltp > 0 && inDay(now)) {
    map.set(Math.floor(now / 1000) * 1000, leg.ltp);
  }
  const points = despike(
    [...map.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([t, price]) => ({ t, price })),
  );
  if (points.length < 2) return points;
  const end = points[points.length - 1]!.t;
  return points.filter((point) => point.t >= end - 7 * 60 * 60 * 1000);
}

/** A live hit is stamped at the first quote where the rising leg is at least LIVE_CROSS_LEAD
 *  ahead, not at the interpolated equality. That is the price a market order can actually get. */
function liveHits(call: WaveLeg, cePts: Point[], put: WaveLeg, pePts: Point[]): Hit[] {
  if (call.contract.strike !== put.contract.strike) return [];
  const quotes = align(cePts, pePts);
  const hits: Hit[] = [];
  let pending: { side: "CE" | "PE"; ceDelta: number; peDelta: number } | null = null;
  for (let i = 1; i < quotes.length; i++) {
    const prev = quotes[i - 1]!;
    const cur = quotes[i]!;
    if (cur.t - prev.t > GAP_MS) {
      pending = null;
      continue;
    }
    const dPrev = prev.ce - prev.pe;
    const dCur = cur.ce - cur.pe;
    if (dPrev * dCur < 0) {
      const ceDelta = cur.ce - prev.ce;
      const peDelta = cur.pe - prev.pe;
      const buyPut = ceDelta < 0 && peDelta > 0;
      const buyCall = ceDelta > 0 && peDelta < 0;
      pending = buyPut ? { side: "PE", ceDelta, peDelta } : buyCall ? { side: "CE", ceDelta, peDelta } : null;
    }
    if (!pending) continue;
    const lead = pending.side === "CE" ? dCur : -dCur;
    if (lead >= LIVE_CROSS_LEAD) {
      const bucket = Math.floor(cur.t / MINUTE) * MINUTE;
      hits.push({
        id: `live|${call.contract.securityId}|${put.contract.securityId}|${bucket}`,
        t: cur.t,
        ceId: call.contract.securityId,
        peId: put.contract.securityId,
        ceStrike: call.contract.strike,
        peStrike: put.contract.strike,
        ce: cur.ce,
        pe: cur.pe,
        ceDelta: pending.ceDelta,
        peDelta: pending.peDelta,
      });
      pending = null;
    } else if (lead <= 0) {
      pending = null;
    }
  }
  return hits;
}

/** "close": a cross is two candle closes on opposite sides (what the chart shows). The entry is the
 *  first close, within maxWaitBars of the crossing close, where the new leg has stayed ahead for
 *  confirmBars closes and leads by max(minGap, minGapPct% of premium). Stamped at that close. */
function closeHits(call: WaveLeg, cePts: Point[], put: WaveLeg, pePts: Point[], tune: CrossTune): Hit[] {
  if (call.contract.strike !== put.contract.strike) return [];
  const quotes = align(cePts, pePts);
  const hits: Hit[] = [];
  let pending: { side: "CE" | "PE"; ceDelta: number; peDelta: number; index: number } | null = null;
  for (let i = 1; i < quotes.length; i++) {
    const prev = quotes[i - 1]!;
    const cur = quotes[i]!;
    if (cur.t - prev.t > GAP_MS) {
      pending = null;
      continue;
    }
    const dPrev = prev.ce - prev.pe;
    const dCur = cur.ce - cur.pe;
    if (dPrev * dCur < 0) {
      const ceDelta = cur.ce - prev.ce;
      const peDelta = cur.pe - prev.pe;
      const buyPut = ceDelta < 0 && peDelta > 0;
      const buyCall = ceDelta > 0 && peDelta < 0;
      pending = buyPut ? { side: "PE", ceDelta, peDelta, index: i } : buyCall ? { side: "CE", ceDelta, peDelta, index: i } : null;
    }
    if (!pending) continue;
    const lead = pending.side === "CE" ? dCur : -dCur;
    if (lead <= 0) {
      pending = null;
      continue;
    }
    const bars = i - pending.index + 1;
    const need = Math.max(tune.minGap, (tune.minGapPct / 100) * ((cur.ce + cur.pe) / 2));
    if (bars >= tune.confirmBars && lead >= need) {
      hits.push({
        id: `close|${call.contract.securityId}|${put.contract.securityId}|${cur.t}`,
        t: cur.t,
        ceId: call.contract.securityId,
        peId: put.contract.securityId,
        ceStrike: call.contract.strike,
        peStrike: put.contract.strike,
        ce: cur.ce,
        pe: cur.pe,
        ceDelta: pending.ceDelta,
        peDelta: pending.peDelta,
        crossT: quotes[pending.index]!.t,
      });
      pending = null;
    } else if (bars >= tune.maxWaitBars) {
      pending = null;
    }
  }
  return hits;
}

function samplesOf(leg: WaveLeg, now: number, frame: CrossFrame = "1m"): Point[] {
  if (frame === "live") return liveSamples(leg, now);
  // Bars are keyed by minute start but hold the minute's last price. "close" stamps them at the close
  // (start + 60 s), which is the first moment the desk can know them.
  const shift = frame === "close" ? MINUTE : 0;
  const forming = Math.floor(now / 60_000) * 60_000;
  const inDay = todaySession(now);
  const map = new Map<number, number>();
  for (const bar of leg.bars) {
    if (!(bar.c > 0) || bar.t >= forming || !inDay(bar.t)) continue;
    map.set(bar.t + shift, bar.c);
  }
  const points = despike(
    [...map.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([t, price]) => ({ t, price })),
  );
  if (points.length < 2) return points;
  const end = points[points.length - 1]!.t;
  return points.filter((point) => point.t >= end - 7 * 60 * 60 * 1000);
}

/** Same as day-tape inCashSession(t) plus "t is on now's IST date", without a Date per point. */
function todaySession(now: number): (t: number) => boolean {
  if (!inCashSessionDay(now)) return () => false;
  const IST = (5 * 60 + 30) * 60_000;
  const dayStart = Math.floor((now + IST) / 86_400_000) * 86_400_000 - IST;
  const lo = dayStart + (9 * 60 + 15) * 60_000;
  const hi = dayStart + (15 * 60 + 31) * 60_000;
  return (t) => t >= lo && t < hi;
}

function inCashSessionDay(now: number): boolean {
  const weekday = istClock(new Date(now)).weekday;
  return weekday !== 0 && weekday !== 6;
}

/** A print that leaves and comes straight back is not a price. The vertical line at 11:20 was one of these. */
function despike(points: Point[]): Point[] {
  if (points.length < 3) return points;
  const kept: Point[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = kept[kept.length - 1]!;
    const cur = points[i]!;
    const next = points[i + 1]!;
    const jump = Math.abs(cur.price - prev.price) / prev.price;
    const back = Math.abs(next.price - prev.price) / prev.price;
    if (jump > 0.4 && back < 0.15) continue;
    kept.push(cur);
  }
  kept.push(points[points.length - 1]!);
  return kept;
}

function lerp(t0: number, v0: number, t1: number, v1: number, t: number): number {
  if (t1 === t0) return v0;
  return v0 + ((t - t0) / (t1 - t0)) * (v1 - v0);
}
