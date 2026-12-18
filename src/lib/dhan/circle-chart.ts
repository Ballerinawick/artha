/** Circle chart: replays a stored day through the desk's own reduceAtm() ("close" frame) and marks the
 *  circles, so what the chart shows is what the desk would have done with the same candles.
 *  Pure: used by the page (live) and by tests. Nothing here places or changes an order. */

import { followStep, type FollowState } from "./atm-follow.ts";
import { crossPnl, EMPTY_BOOK, type BookSnap, type CrossTrade, type CrossTune, type EntryGate, type SessionCut, type WaveLeg } from "./cross-math.ts";
import { SERVER_CUT } from "./session-clock.ts";
import { istClock } from "../market/hours.ts";
import type { LegKind } from "./tick-history.ts";
import { parityStrike } from "./cycle-speed.ts";

const MINUTE = 60_000;
const GAP_MS = 6 * 60 * 1000;
const OPEN = 9 * 60 + 15;

/** px: last price per second; bid/ask: best bid/ask per second (recorded from ten1 on, null before). */
export type TapeMinute = { t: number; close: number; px?: (number | null)[] | null; bid?: (number | null)[] | null; ask?: (number | null)[] | null };
/** `watch`: a neighbour strike recorded for the chart only; the desk never had it, so the replay skips it. */
export type TapeLeg = { securityId: string; kind: LegKind; strike: number; minutes: TapeMinute[]; watch?: boolean };

/** The ATM pair the desk would pick at one candle close, with both closes. */
export type Step = {
  t: number;
  strike: number;
  ceId: string;
  peId: string;
  ce: number | null;
  pe: number | null;
  anchor: number;
  /** The desk counts circles on this strike only from this time (it became ATM then). */
  since?: number;
};

export type CircleStatus = "entered" | "confirmed" | "weak" | "faded" | "mixed";

export type Circle = {
  id: string;
  /** Where the two close lines meet (interpolated), for drawing. */
  t: number;
  price: number;
  /** The candle close where the legs were first seen on the new sides. */
  crossT: number;
  strike: number;
  ceId: string;
  peId: string;
  side: "CE" | "PE" | null;
  status: CircleStatus;
  /** Why it was not bought, in words. */
  note: string;
  confirmT?: number;
  confirmCe?: number;
  confirmPe?: number;
  tradeId?: string;
};

type Quote = { t: number; ce: number; pe: number };

/** Value at `at` from a leg's 1 s slots, else the last close at or before it. */
export function priceAt(leg: TapeLeg | undefined, at: number): number | null {
  if (!leg?.minutes.length) return null;
  const m = Math.floor(at / MINUTE) * MINUTE;
  let best: number | null = null;
  for (const row of leg.minutes) {
    if (row.t > m) break;
    if (row.t < m) {
      best = row.close;
      continue;
    }
    const slot = Math.floor((at - m) / 1000);
    if (row.px) {
      for (let i = Math.min(slot, 59); i >= 0; i--) {
        const value = row.px[i];
        if (value != null && value > 0) return value;
      }
    } else if (slot >= 59) return row.close;
  }
  return best;
}

function sorted(legs: TapeLeg[]): TapeLeg[] {
  return legs.map((leg) => ({ ...leg, minutes: [...leg.minutes].sort((a, b) => a.t - b.t) }));
}

/** Minute closes as bars, and the stored 1 s prices (when loaded) as prints for the exit watcher.
 *  reduceAtm only reads bars and prints up to its `now`, so later minutes never leak into a step. */
function waveLegs(legs: TapeLeg[]): WaveLeg[] {
  return legs.map((leg) => {
    const prints: { t: number; c: number }[] = [];
    for (const row of leg.minutes) {
      if (!row.px) continue;
      for (let i = 0; i < row.px.length; i++) {
        const value = row.px[i];
        if (value != null && value > 0) prints.push({ t: row.t + i * 1000, c: value });
      }
    }
    return {
      contract: { securityId: leg.securityId, type: leg.kind, strike: leg.strike },
      ltp: leg.minutes[leg.minutes.length - 1]?.close ?? 0,
      bars: leg.minutes.map((row) => ({ t: row.t, c: row.close })),
      prints,
    };
  });
}

/**
 * Step the desk's reduceAtm once per candle close (1 s after it, when the desk first acts), with the
 * future's price at that moment as the ATM anchor, exactly like watcher step() in the "close" frame.
 * Entries only happen at closes. With 1 s prices in the legs (px), the exit watcher finds the first
 * second the lead gave back enough, as the live desk does tick by tick; without them it sees closes only.
 * From cut.flat (15:15) an open trade is squared at the current price ("flat"), like clampFlat().
 */
export function replayDay(
  input: TapeLeg[],
  opts: { lot: number; expiry: string; tune: CrossTune; until?: number; cut?: SessionCut; gate?: EntryGate },
): { book: BookSnap; steps: Step[] } {
  // Only what the desk itself followed: chart-only neighbour strikes must not change the replay.
  const legs = sorted(input.filter((leg) => !leg.watch));
  const fut = legs.find((leg) => leg.kind === "FUT");
  const options = legs.filter((leg) => leg.kind !== "FUT");
  const waves = waveLegs(options);
  const byId = new Map(legs.map((leg) => [leg.securityId, leg]));
  // The desk can pick a strike once it has a price: here, from the leg's first stored minute on.
  const firstAt = new Map(options.map((leg) => [leg.securityId, leg.minutes[0]?.t ?? Number.POSITIVE_INFINITY]));
  const minutes = [...new Set(options.flatMap((leg) => leg.minutes.map((row) => row.t)))].sort((a, b) => a - b);
  const until = opts.until ?? Number.POSITIVE_INFINITY;
  const cut = opts.cut ?? SERVER_CUT;
  let book: BookSnap = EMPTY_BOOK;
  let state: FollowState | null = null;
  const steps: Step[] = [];
  for (const m of minutes) {
    const now = m + MINUTE + 1000;
    if (now > until) break;
    state ??= { strike: null, since: Number.NEGATIVE_INFINITY };
    const anchor = priceAt(fut, now) ?? 0;
    const out = followStep({
      book,
      state,
      legs: waves,
      anchor,
      now,
      lot: opts.lot,
      expiry: opts.expiry,
      cut,
      frame: "close",
      tune: opts.tune,
      ready: (leg) => (firstAt.get(leg.contract.securityId) ?? Number.POSITIVE_INFINITY) <= m,
      gate: opts.gate,
    });
    book = out.book;
    state = out.state;
    if (state.strike != null) {
      const ce = options.find((leg) => leg.kind === "CE" && leg.strike === state!.strike);
      const pe = options.find((leg) => leg.kind === "PE" && leg.strike === state!.strike);
      if (ce && pe) {
        steps.push({
          t: m + MINUTE,
          strike: state.strike,
          ceId: ce.securityId,
          peId: pe.securityId,
          ce: ce.minutes.find((row) => row.t === m)?.close ?? null,
          pe: pe.minutes.find((row) => row.t === m)?.close ?? null,
          anchor,
          since: state.since,
        });
      }
    }
    if (istClock(new Date(now)).minutes >= cut.flat) book = flat(book, byId, now);
  }
  return { book, steps };
}

/**
 * For drawing only: at each candle close, the strike nearest the future's price among every recorded
 * strike (desk and neighbour), shifted `offset` strikes (-1 = one lower, +1 = one higher). Unlike
 * replayDay this follows the market's ATM all day, so the history stays continuous when the future moves.
 */
export function marketSteps(input: TapeLeg[], offset = 0, until = Number.POSITIVE_INFINITY): Step[] {
  const legs = sorted(input);
  const fut = legs.find((leg) => leg.kind === "FUT");
  const closes = new Map(legs.map((leg) => [leg.securityId, new Map(leg.minutes.map((row) => [row.t, row.close]))]));
  const byStrike = new Map<number, { ce?: TapeLeg; pe?: TapeLeg }>();
  for (const leg of legs) {
    if (leg.kind === "FUT") continue;
    const slot = byStrike.get(leg.strike) ?? {};
    // Two ids for one strike and side (a new expiry mid-day): keep the one with the most minutes.
    const key = leg.kind === "CE" ? "ce" : "pe";
    if (!slot[key] || slot[key]!.minutes.length < leg.minutes.length) slot[key] = leg;
    byStrike.set(leg.strike, slot);
  }
  const pairs = [...byStrike.entries()]
    .filter(([, slot]) => slot.ce && slot.pe)
    .map(([strike, slot]) => ({ strike, ce: slot.ce!, pe: slot.pe! }))
    .sort((a, b) => a.strike - b.strike);
  const minutes = [...new Set(pairs.flatMap((pair) => [...pair.ce.minutes, ...pair.pe.minutes].map((row) => row.t)))].sort((a, b) => a - b);
  const steps: Step[] = [];
  for (const m of minutes) {
    const now = m + MINUTE + 1000;
    if (now > until) break;
    const anchor = priceAt(fut, now) ?? 0;
    if (!(anchor > 0)) continue;
    const live = pairs.filter((pair) => closes.get(pair.ce.securityId)!.has(m) && closes.get(pair.pe.securityId)!.has(m));
    if (!live.length) continue;
    let at = 0;
    for (let i = 1; i < live.length; i++) if (Math.abs(live[i]!.strike - anchor) < Math.abs(live[at]!.strike - anchor)) at = i;
    // Shift on the full strike list, so a quiet neighbour leaves a gap instead of a wrong strike.
    const pair = pairs[pairs.indexOf(live[at]!) + offset];
    if (!pair || !closes.get(pair.ce.securityId)!.has(m) || !closes.get(pair.pe.securityId)!.has(m)) continue;
    steps.push({
      t: m + MINUTE,
      strike: pair.strike,
      ceId: pair.ce.securityId,
      peId: pair.pe.securityId,
      ce: closes.get(pair.ce.securityId)!.get(m) ?? null,
      pe: closes.get(pair.pe.securityId)!.get(m) ?? null,
      anchor,
    });
  }
  return steps;
}

/**
 * For drawing: the pair the paper strategy watches. NIFTY: the WEEKLY parity ATM (the strike with the smallest
 * |CE − PE| of the weekly options, with the same hysteresis as cycle-speed's parityStrike), not the strike nearest the
 * monthly future. One step per candle close, from the stored closes. Stocks keep the desk ATM (pass their desk steps).
 */
export function paritySteps(input: TapeLeg[], until = Number.POSITIVE_INFINITY): Step[] {
  const legs = sorted(input);
  const closes = new Map(legs.map((leg) => [leg.securityId, new Map(leg.minutes.map((row) => [row.t, row.close]))]));
  const fut = legs.find((leg) => leg.kind === "FUT");
  const byStrike = new Map<number, { ce?: TapeLeg; pe?: TapeLeg }>();
  for (const leg of legs) {
    if (leg.kind === "FUT") continue;
    const slot = byStrike.get(leg.strike) ?? {};
    const key = leg.kind === "CE" ? "ce" : "pe";
    if (!slot[key] || slot[key]!.minutes.length < leg.minutes.length) slot[key] = leg;
    byStrike.set(leg.strike, slot);
  }
  const pairs = [...byStrike.entries()].filter(([, s]) => s.ce && s.pe).map(([strike, s]) => ({ strike, ce: s.ce!, pe: s.pe! })).sort((a, b) => a.strike - b.strike);
  const minutes = [...new Set(pairs.flatMap((p) => [...p.ce.minutes, ...p.pe.minutes].map((row) => row.t)))].sort((a, b) => a - b);
  const last = new Map<string, number>();
  const steps: Step[] = [];
  let cur: number | null = null;
  for (const m of minutes) {
    if (m + MINUTE + 1000 > until) break;
    for (const p of pairs) for (const leg of [p.ce, p.pe]) { const c = closes.get(leg.securityId)!.get(m); if (c != null && c > 0) last.set(leg.securityId, c); }
    const priced = pairs.filter((p) => last.has(p.ce.securityId) && last.has(p.pe.securityId));
    cur = parityStrike(priced.map((p) => ({ strike: p.strike, ce: last.get(p.ce.securityId)!, pe: last.get(p.pe.securityId)! })), cur);
    const pair = pairs.find((p) => p.strike === cur);
    if (!pair) continue;
    const ce = closes.get(pair.ce.securityId)!.get(m) ?? null, pe = closes.get(pair.pe.securityId)!.get(m) ?? null;
    if (ce == null || pe == null) continue;
    steps.push({ t: m + MINUTE, strike: pair.strike, ceId: pair.ce.securityId, peId: pair.pe.securityId, ce, pe, anchor: priceAt(fut, m + MINUTE) ?? 0 });
  }
  return steps;
}

/** Every strike that has both a CE and a PE leg with at least one recorded minute, sorted ascending. */
export function availableStrikes(legs: TapeLeg[]): number[] {
  const by = new Map<number, { ce: boolean; pe: boolean }>();
  for (const leg of legs) {
    if ((leg.kind !== "CE" && leg.kind !== "PE") || !(leg.strike > 0) || !leg.minutes.length) continue;
    const row = by.get(leg.strike) ?? { ce: false, pe: false };
    if (leg.kind === "CE") row.ce = true; else row.pe = true;
    by.set(leg.strike, row);
  }
  return [...by.entries()].filter(([, r]) => r.ce && r.pe).map(([s]) => s).sort((a, b) => a - b);
}

/**
 * Single-strike end-to-end steps: ONLY one strike's CE and PE for the whole day (never mixed or stitched
 * with ITM/OTM strikes). Includes every minute where CE or PE has a recorded close.
 */
export function singleStrikeSteps(legs: TapeLeg[], strike: number, until?: number): Step[] {
  if (!(strike > 0)) return [];
  const fut = legs.find((leg) => leg.kind === "FUT");
  const ceLeg = legs.find((leg) => leg.kind === "CE" && leg.strike === strike);
  const peLeg = legs.find((leg) => leg.kind === "PE" && leg.strike === strike);
  if (!ceLeg || !peLeg) return [];
  const ceMap = new Map(ceLeg.minutes.map((row) => [row.t, row.close]));
  const peMap = new Map(peLeg.minutes.map((row) => [row.t, row.close]));
  const mins = [...new Set([...ceMap.keys(), ...peMap.keys()])].sort((a, b) => a - b);
  const steps: Step[] = [];
  for (const m of mins) {
    if (until != null && m + MINUTE > until) break;
    const ce = ceMap.get(m) ?? null;
    const pe = peMap.get(m) ?? null;
    if (ce == null && pe == null) continue;
    steps.push({ t: m + MINUTE, strike, ceId: ceLeg.securityId, peId: peLeg.securityId, ce, pe, anchor: priceAt(fut, m + MINUTE) ?? 0 });
  }
  return steps;
}

function flat(book: BookSnap, byId: Map<string, TapeLeg>, now: number): BookSnap {
  const open = book.trades.find((trade) => trade.status === "open");
  if (!open) return book;
  const px = priceAt(byId.get(open.buy.securityId), now);
  if (!(px && px > 0)) return book;
  const closed: CrossTrade = { ...open, status: "closed", exitTs: now, exitWhy: "flat", buy: { ...open.buy, exit: px, mark: px } };
  return {
    ...book,
    trades: book.trades.map((trade) => (trade.id === closed.id ? closed : trade)),
    closedPnl: book.closedPnl + crossPnl(closed, px, true),
  };
}

/** Candle closes of one pair, stamped at the close (minute start + 60 s), on common times. */
function quotesOf(ce: TapeLeg, pe: TapeLeg): Quote[] {
  const put = new Map(pe.minutes.map((row) => [row.t, row.close]));
  const out: Quote[] = [];
  for (const row of ce.minutes) {
    const p = put.get(row.t);
    if (p != null && row.close > 0 && p > 0) out.push({ t: row.t + MINUTE, ce: row.close, pe: p });
  }
  return out;
}

/**
 * Every circle (consecutive ATM closes on opposite sides) and what became of it, with the desk's
 * confirmation rule: the new leg stays ahead for confirmBars closes and leads by
 * max(minGap, minGapPct% of premium) within maxWaitBars closes of the crossing close.
 */
export function circlesOf(input: TapeLeg[], steps: Step[], tune: CrossTune, trades: CrossTrade[], cut: SessionCut = SERVER_CUT): Circle[] {
  const legs = new Map(sorted(input).map((leg) => [leg.securityId, leg]));
  const atmAt = new Map(steps.map((step) => [step.t, step]));
  const pairs = [...new Set(steps.map((step) => `${step.ceId}|${step.peId}`))];
  const circles: Circle[] = [];
  for (const key of pairs) {
    const [ceId, peId] = key.split("|") as [string, string];
    const ce = legs.get(ceId);
    const pe = legs.get(peId);
    if (!ce || !pe) continue;
    const quotes = quotesOf(ce, pe);
    for (let i = 1; i < quotes.length; i++) {
      const prev = quotes[i - 1]!;
      const cur = quotes[i]!;
      if (cur.t - prev.t > GAP_MS) continue;
      const step = atmAt.get(cur.t);
      if (!step || step.ceId !== ceId || step.peId !== peId) continue; // not the ATM pair at that close
      if (step.since != null && prev.t < step.since) continue; // the earlier close was before this strike became ATM
      const d0 = prev.ce - prev.pe;
      const d1 = cur.ce - cur.pe;
      if (!(d0 * d1 < 0)) continue;
      const u = d0 / (d0 - d1);
      const ceDelta = cur.ce - prev.ce;
      const peDelta = cur.pe - prev.pe;
      const side = ceDelta < 0 && peDelta > 0 ? "PE" : ceDelta > 0 && peDelta < 0 ? "CE" : null;
      const circle: Circle = {
        id: `${key}|${cur.t}`,
        t: prev.t + u * (cur.t - prev.t),
        price: prev.ce + u * (cur.ce - prev.ce),
        crossT: cur.t,
        strike: ce.strike,
        ceId,
        peId,
        side,
        status: "mixed",
        note: "Both legs moved the same way at this close, so neither is 'rising'. No entry.",
      };
      if (side) classify(circle, quotes, i, tune);
      circles.push(circle);
    }
  }
  circles.sort((a, b) => a.crossT - b.crossT);
  linkTrades(circles, trades, cut);
  return circles;
}

function classify(circle: Circle, quotes: Quote[], index: number, tune: CrossTune) {
  for (let k = index; k < quotes.length; k++) {
    const cur = quotes[k]!;
    if (k > index && cur.t - quotes[k - 1]!.t > GAP_MS) break;
    const d = cur.ce - cur.pe;
    const lead = circle.side === "CE" ? d : -d;
    if (lead <= 0) {
      circle.status = "faded";
      circle.note = `Swapped back at the ${clock(cur.t)} close before it confirmed. No entry.`;
      return;
    }
    const bars = k - index + 1;
    const need = Math.max(tune.minGap, (tune.minGapPct / 100) * ((cur.ce + cur.pe) / 2));
    if (bars >= tune.confirmBars && lead >= need) {
      circle.status = "confirmed";
      circle.confirmT = cur.t;
      circle.confirmCe = cur.ce;
      circle.confirmPe = cur.pe;
      circle.note = `Confirmed at the ${clock(cur.t)} close (${circle.side} ahead by ₹${lead.toFixed(2)}, needed ₹${need.toFixed(2)}).`;
      return;
    }
    if (bars >= tune.maxWaitBars) {
      circle.status = "weak";
      circle.note = `Gap stayed under ₹${need.toFixed(2)} for ${tune.maxWaitBars} closes. No entry.`;
      return;
    }
  }
  circle.status = "weak";
  circle.note = "Waiting for the next close to confirm.";
}

function hhmm(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function linkTrades(circles: Circle[], trades: CrossTrade[], cut: SessionCut) {
  const ordered = [...trades].sort((a, b) => a.entryTs - b.entryTs);
  for (const circle of circles) {
    if (circle.status !== "confirmed" || circle.confirmT == null) continue;
    const taken = ordered.find((trade) => trade.entryTs === circle.confirmT && trade.ceId === circle.ceId && trade.peId === circle.peId);
    if (taken) {
      circle.status = "entered";
      circle.tradeId = taken.id;
      circle.note = `Bought ${taken.buy.type} at the ${clock(circle.confirmT)} close @ ${taken.buy.entry.toFixed(2)}.`;
      continue;
    }
    const at = circle.confirmT;
    // A trade that exits on this very close is not "still open": it was closed by this circle.
    const open = ordered.find((trade) => trade.entryTs < at && (trade.exitTs ?? Number.POSITIVE_INFINITY) > at);
    const lastExit = ordered.reduce((last, trade) => (trade.exitTs != null && trade.exitTs <= at ? Math.max(last, trade.exitTs) : last), 0);
    const ended = ordered.find((trade) => trade.exitTs === circle.crossT);
    const minute = istClock(new Date(at)).minutes;
    circle.note = open
      ? `Confirmed at ${clock(at)}, not bought: the ${open.buy.type} trade from ${clock(open.entryTs)} was still open.`
      : ended
        ? `Confirmed at ${clock(at)}, not bought: this circle is the cross that closed the ${ended.buy.type} trade at ${clock(ended.exitTs!)} (${ended.exitWhy ?? "exit"}); stop-and-reverse is off (ARTHA_CROSS_REVERSE=0) or it was on another pair.`
      : circle.crossT <= lastExit
        ? `Confirmed at ${clock(at)}, not bought: the circle formed before the last exit (${clock(lastExit)}). No re-entry on the same cross.`
        : minute < (cut.firstEntry ?? OPEN) || minute >= cut.lastEntry
          ? `Confirmed at ${clock(at)}, not bought: outside the entry window ${hhmm(cut.firstEntry ?? OPEN)}–${hhmm(cut.lastEntry)}.`
          : `Confirmed at ${clock(at)}, not bought.`;
  }
}

// ---------- validation: paper vs real ----------

export type PaperTrade = {
  id: string;
  kind: "CE" | "PE";
  strike: number;
  securityId: string;
  entryTs: number;
  exitTs: number | null;
  entry: number;
  exit: number | null;
  status: string;
  exitWhy: string | null;
  buyOrderId: string | null;
  sellOrderId: string | null;
  /** When the circle that triggered it formed (null for trades saved before this was recorded). */
  circleTs?: number | null;
  symbol?: string;
  pnl?: number | null;
  lot?: number;
  /** Highest 1 s LTP of the bought leg from entry to exit (or now), from the stored prices; null if unknown. */
  peak?: number | null;
};

/** Highest 1 s price in (entryTs, end] from per-minute px arrays (px[s] is second s of minute t). */
export function peakFromMinutes(entryTs: number, end: number, minutes: { t: number; px?: (number | null)[] | null }[], start: number | null = null): number | null {
  let best = start;
  for (const m of minutes) {
    if (!m.px || m.t + 60_000 <= entryTs || m.t > end) continue;
    m.px.forEach((v, sec) => {
      const t = m.t + sec * 1000;
      if (v != null && v > 0 && t > entryTs && t <= end && (best == null || v > best)) best = v;
    });
  }
  return best;
}

export type CircleGroup = { key: string; symbol: string; circleTs: number; strike: number; trades: PaperTrade[]; pnl: number };

/** Trades grouped by the circle that triggered them (symbol, strike, circle time), newest circle first. */
export function groupByCircle(trades: PaperTrade[]): CircleGroup[] {
  const groups = new Map<string, CircleGroup>();
  for (const trade of trades) {
    const symbol = trade.symbol ?? "";
    const circleTs = trade.circleTs ?? trade.entryTs;
    const key = `${symbol}|${trade.strike}|${circleTs}`;
    const group = groups.get(key) ?? { key, symbol, circleTs, strike: trade.strike, trades: [], pnl: 0 };
    group.trades.push(trade);
    group.pnl += trade.pnl ?? 0;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.circleTs - a.circleTs);
}

export type LiveFill = {
  orderId: string;
  side: "BUY" | "SELL";
  securityId: string;
  tradeId: string | null;
  qty: number;
  filledQty: number;
  avgPrice: number | null;
  status: string;
  placedTs: number | null;
  fillTs: number | null;
  /** live_order.created_at: when the desk saw the fill (the only time known for older orders). */
  seenTs: number | null;
};

export type Check = {
  trade: PaperTrade;
  circle: Circle | null;
  replayed: boolean;
  buy: LiveFill | null;
  sell: LiveFill | null;
  buyLagS: number | null;
  sellLagS: number | null;
  buySlip: number | null;
  sellSlip: number | null;
  verdict: "ok" | "late" | "no-live" | "no-circle";
  note: string;
};

function fillTime(fill: LiveFill | null): number | null {
  return fill ? (fill.fillTs ?? fill.seenTs ?? fill.placedTs) : null;
}

/** One row per paper trade: its circle, the replay, and the matching Dhan buy and sell. */
export function checkTrades(paper: PaperTrade[], circles: Circle[], replay: CrossTrade[], fills: LiveFill[], lateS = 15): Check[] {
  const used = new Set<string>();
  const pick = (trade: PaperTrade, side: "BUY" | "SELL", orderId: string | null, from: number, to: number) => {
    const exact = fills.find((fill) => fill.side === side && ((orderId && fill.orderId === orderId) || fill.tradeId === trade.id));
    if (exact) return exact;
    return (
      fills
        .filter((fill) => fill.side === side && fill.securityId === trade.securityId && !used.has(fill.orderId))
        .map((fill) => ({ fill, at: fillTime(fill) ?? 0 }))
        .filter((row) => row.at >= from && row.at <= to)
        .sort((a, b) => a.at - b.at)[0]?.fill ?? null
    );
  };
  return [...paper]
    .sort((a, b) => a.entryTs - b.entryTs)
    .map((trade) => {
      const circle = circles.find((row) => row.confirmT === trade.entryTs && (row.ceId === trade.securityId || row.peId === trade.securityId)) ?? null;
      const replayed = replay.some((row) => row.id === trade.id || (row.entryTs === trade.entryTs && row.buy.securityId === trade.securityId));
      const buy = pick(trade, "BUY", trade.buyOrderId, trade.entryTs - 60_000, trade.entryTs + 5 * 60_000);
      if (buy) used.add(buy.orderId);
      const exitAt = trade.exitTs ?? Number.POSITIVE_INFINITY;
      const sell = trade.exitTs == null ? null : pick(trade, "SELL", trade.sellOrderId, trade.entryTs, exitAt + 5 * 60_000);
      if (sell) used.add(sell.orderId);
      const buyAt = fillTime(buy);
      const sellAt = fillTime(sell);
      const buyLagS = buyAt != null ? Math.round((buyAt - trade.entryTs) / 1000) : null;
      const sellLagS = sellAt != null && trade.exitTs != null ? Math.round((sellAt - trade.exitTs) / 1000) : null;
      const buySlip = buy?.avgPrice != null ? buy.avgPrice - trade.entry : null;
      const sellSlip = sell?.avgPrice != null && trade.exit != null ? sell.avgPrice - trade.exit : null;
      const late = (buyLagS != null && Math.abs(buyLagS) > lateS) || (sellLagS != null && Math.abs(sellLagS) > lateS);
      const verdict: Check["verdict"] = !circle ? "no-circle" : !buy ? "no-live" : late ? "late" : "ok";
      const note =
        verdict === "no-circle"
          ? "No confirmed circle on the stored candles matches this paper entry (the ATM changed, or candles are missing for that time)."
          : verdict === "no-live"
            ? "No Dhan buy found for this paper trade (orders paused, stale entry skipped, or before fills were recorded)."
            : verdict === "late"
              ? `Dhan filled more than ${lateS} s away from the paper time.`
              : "Entered on the circle's confirming close; Dhan followed within seconds.";
      return { trade, circle, replayed, buy, sell, buyLagS, sellLagS, buySlip, sellSlip, verdict, note };
    });
}

/** HH:MM:SS IST. */
export function clock(ts: number): string {
  return new Date(ts + (5 * 60 + 30) * 60_000).toISOString().slice(11, 19);
}

// ---------- drawing the ATM lines ----------

export type LinePt = { t: number; v: number };

/**
 * ATM CE and PE close lines, one segment per ATM pair. When BANKNIFTY sits between two strikes the
 * ATM flips back and forth every minute; each flip used to start a new one-point segment, which an
 * SVG path does not draw, so the lines showed gaps. Now a strike change is bridged by a dashed join
 * (different contracts, so not one solid line), one-point segments are drawn as dots, and only a real
 * hole in the data (no close for more than 3 minutes) is left as a gap. Strike labels are spaced out.
 */
export function atmLines(steps: Step[], labelGapMs = 10 * MINUTE) {
  const ce: LinePt[][] = [];
  const pe: LinePt[][] = [];
  const joins: { ce: [LinePt, LinePt][]; pe: [LinePt, LinePt][] } = { ce: [], pe: [] };
  const marks: { t: number; strike: number; label: boolean }[] = [];
  let lastKey = "";
  let lastT = 0;
  let lastLabel = Number.NEGATIVE_INFINITY;
  let bridge = false;
  for (const step of steps) {
    const key = `${step.ceId}|${step.peId}`;
    const hole = lastT > 0 && step.t - lastT > 3 * MINUTE;
    if (key !== lastKey || hole) {
      bridge = !hole && lastKey !== "";
      if (lastKey && key !== lastKey) {
        const label = step.t - lastLabel >= labelGapMs;
        if (label) lastLabel = step.t;
        marks.push({ t: step.t, strike: step.strike, label });
      }
      ce.push([]);
      pe.push([]);
      lastKey = key;
    }
    lastT = step.t;
    for (const [value, lines, join] of [[step.ce, ce, joins.ce], [step.pe, pe, joins.pe]] as const) {
      if (value == null) continue;
      const seg = lines[lines.length - 1]!;
      const point = { t: step.t, v: value };
      if (!seg.length && bridge) {
        const prev = lines.length > 1 ? lines[lines.length - 2]!.at(-1) : undefined;
        if (prev) join.push([prev, point]);
      }
      seg.push(point);
    }
    bridge = false;
  }
  return { ce: ce.filter((seg) => seg.length), pe: pe.filter((seg) => seg.length), joins, marks };
}
