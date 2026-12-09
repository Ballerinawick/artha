/** /positions page maths. Pure (no env, no DB), so the client and the tests share it.
 *  Two P&L figures for every paper trade:
 *   - "app": how the paper book counts today: LTP fills, minus a flat Rs 60 per trade.
 *   - "real": buy at the best ask, sell at the best bid, minus the statutory charges below.
 *  Where bid/ask was not recorded the row falls back to LTP and is marked "est.". Nothing here places an order. */

/** Rs 60 per trade, same as CROSS_BROKERAGE / the nifty_trade.pnl column. */
export const APP_COST_PER_TRADE = 60;

export const CHARGES = {
  /** Flat brokerage per order (buy and sell are two orders). */
  brokerage: 20,
  /** STT on the option SELL value. */
  stt: 0.0015,
  /** NSE exchange transaction charge on premium turnover (both legs). */
  exchange: 0.000355,
  /** SEBI turnover fee, Rs 10 per crore (both legs). */
  sebiPerCrore: 10,
  /** Stamp duty on the BUY value. */
  stamp: 0.00003,
  /** GST on brokerage + exchange + SEBI. */
  gst: 0.18,
} as const;

function sebi(value: number): number {
  return (value * CHARGES.sebiPerCrore) / 1e7;
}

/** All charges for one BUY order of `value` rupees of premium. */
export function buyCharges(value: number): number {
  if (!(value > 0)) return 0;
  const exchange = value * CHARGES.exchange;
  return CHARGES.brokerage + exchange + sebi(value) + CHARGES.gst * (CHARGES.brokerage + exchange + sebi(value)) + value * CHARGES.stamp;
}

/** All charges for one SELL order of `value` rupees of premium. */
export function sellCharges(value: number): number {
  if (!(value > 0)) return 0;
  const exchange = value * CHARGES.exchange;
  return CHARGES.brokerage + exchange + sebi(value) + CHARGES.gst * (CHARGES.brokerage + exchange + sebi(value)) + value * CHARGES.stt;
}

/** P&L of buying at `buyPx` and selling at `sellPx` for `qty` units, with all charges. */
export function realPnl(buyPx: number, sellPx: number, qty: number): number {
  return (sellPx - buyPx) * qty - buyCharges(buyPx * qty) - sellCharges(sellPx * qty);
}

/** The paper book's own number: (sell - buy) x qty - Rs 60. */
export function appPnl(entry: number, exit: number, qty: number): number {
  return (exit - entry) * qty - APP_COST_PER_TRADE;
}

type Slots = (number | null)[] | null | undefined;

/** A quote slot near second `slot` of a minute: the slot itself or the next 2 seconds, else up to 5 seconds before. */
export function slotValue(slots: Slots, slot: number): number | null {
  if (!slots?.length) return null;
  const at = Math.min(59, Math.max(0, slot));
  for (let i = at; i <= Math.min(slots.length - 1, at + 2); i++) {
    const v = slots[i];
    if (v != null && v > 0) return v;
  }
  for (let i = at - 1; i >= Math.max(0, at - 5); i--) {
    const v = slots[i];
    if (v != null && v > 0) return v;
  }
  return null;
}

/** The newest non-empty slot, with its index. */
export function lastSlot(slots: Slots): { value: number; slot: number } | null {
  if (!slots?.length) return null;
  for (let i = slots.length - 1; i >= 0; i--) {
    const v = slots[i];
    if (v != null && v > 0) return { value: v, slot: i };
  }
  return null;
}

export type MinuteQuote = { t: number; close?: number; px?: Slots; bid?: Slots; ask?: Slots };

export type TradeIn = {
  id: string;
  symbol: string;
  /** Missing strategy = "gate", the existing one. */
  strategy?: string | null;
  kind: "CE" | "PE";
  strike: number;
  lots: number;
  lot: number;
  entryTs: number;
  exitTs: number | null;
  entry: number;
  exit: number | null;
  status: string;
  exitWhy?: string | null;
  /** cycle-speed only: trading days to the option expiry when opened, and the day type (null for other strategies). */
  dte?: number | null;
  dayType?: string | null;
};

export type PositionRow = {
  id: string;
  symbol: string;
  strategy: string;
  kind: "CE" | "PE";
  strike: number;
  side: "BUY";
  lots: number;
  lot: number;
  qty: number;
  open: boolean;
  entryTs: number;
  exitTs: number | null;
  /** Paper fill (LTP). */
  entry: number;
  exit: number | null;
  /** Open only: last price and best bid/ask, and when that quote was recorded (epoch ms). */
  ltp: number | null;
  bid: number | null;
  ask: number | null;
  quoteTs: number | null;
  /** Real-cost fills: ask at entry, bid at exit (or now, for an open position). Equal to the paper fill when est. */
  realEntry: number;
  realExit: number | null;
  /** Some price came from LTP because no bid/ask was recorded. */
  est: boolean;
  exitWhy: string | null;
  /** The paper book's figure. Null for an open position with no price yet. */
  /** Trading days to expiry and day type (cycle-speed rows; null elsewhere). */
  dte: number | null;
  dayType: string | null;
  app: number | null;
  /** The real-cost figure (charges for both orders; an open one is "if sold now at the bid"). */
  real: number | null;
};

const MINUTE = 60_000;
export const DEFAULT_STRATEGY = "gate";

export function strategyOf(value: string | null | undefined): string {
  const s = String(value ?? "").trim();
  return s ? s : DEFAULT_STRATEGY;
}

/** How far back a recorded bid/ask may be used for a fill. The feed stamps a quote with the contract's last TRADE
 *  second, so on a thin stock option the newest quote sits on the last print, often a minute or two before the
 *  entry/exit second (that is why most stock rows were "est."). */
export const QUOTE_LOOKBACK_MS = 3 * MINUTE;

function quoteIn(at: (ts: number) => MinuteQuote | undefined, ts: number, field: "bid" | "ask"): number | null {
  const minute = at(ts);
  if (minute) {
    const near = slotValue(minute[field], Math.floor((ts - minute.t) / 1000));
    if (near != null) return near;
    // the newest earlier slot in the same minute
    const slots = minute[field];
    for (let i = Math.min(59, Math.floor((ts - minute.t) / 1000)); slots && i >= 0; i--) {
      const v = slots[i];
      if (v != null && v > 0) return v;
    }
  }
  // the newest slot of the previous minutes, up to QUOTE_LOOKBACK_MS
  const base = Math.floor(ts / MINUTE) * MINUTE;
  for (let m = base - MINUTE; m >= ts - QUOTE_LOOKBACK_MS - MINUTE; m -= MINUTE) {
    const prev = at(m);
    if (!prev || prev.t !== m) continue;
    const last = lastSlot(prev[field]);
    if (last && ts - (prev.t + last.slot * 1000) <= QUOTE_LOOKBACK_MS) return last.value;
  }
  return null;
}

/**
 * One row. `at(ts)` returns the stored minute containing ts (for that trade's contract); `latest` is the
 * newest recorded minute of the contract (used only for an open position).
 */
export function buildRow(trade: TradeIn, at: (ts: number) => MinuteQuote | undefined, latest: MinuteQuote | undefined): PositionRow {
  const qty = Math.max(0, trade.lots) * Math.max(0, trade.lot);
  const open = trade.exit == null || trade.status !== "closed";
  let est = false;

  // Entry: buy at the ask.
  const askIn = quoteIn(at, trade.entryTs, "ask");
  if (askIn == null) est = true;
  const realEntry = askIn ?? trade.entry;

  let ltp: number | null = null;
  let bid: number | null = null;
  let ask: number | null = null;
  let quoteTs: number | null = null;
  let realExit: number | null = null;
  let app: number | null = null;
  let real: number | null = null;

  if (!open && trade.exit != null && trade.exitTs != null) {
    const bidOut = quoteIn(at, trade.exitTs, "bid");
    if (bidOut == null) est = true;
    realExit = bidOut ?? trade.exit;
    app = appPnl(trade.entry, trade.exit, qty);
    real = realPnl(realEntry, realExit, qty);
  } else if (!open && trade.exit != null) {
    // Closed without an exit time: nothing to look up, price it at the paper exit.
    est = true;
    realExit = trade.exit;
    app = appPnl(trade.entry, trade.exit, qty);
    real = realPnl(realEntry, realExit, qty);
  } else if (latest) {
    const px = lastSlot(latest.px);
    const b = lastSlot(latest.bid);
    const a = lastSlot(latest.ask);
    ltp = px?.value ?? (latest.close != null && latest.close > 0 ? latest.close : null);
    bid = b?.value ?? null;
    ask = a?.value ?? null;
    const slot = Math.max(px?.slot ?? -1, b?.slot ?? -1, a?.slot ?? -1);
    quoteTs = slot >= 0 ? latest.t + slot * 1000 : latest.t + MINUTE - 1000;
    if (ltp != null) {
      app = appPnl(trade.entry, ltp, qty);
      // Marked at the bid (what a sell would get now).
      if (bid == null) est = true;
      realExit = bid ?? ltp;
      real = realPnl(realEntry, realExit, qty);
    }
  } else {
    est = true;
  }

  return {
    id: trade.id,
    symbol: trade.symbol,
    strategy: strategyOf(trade.strategy),
    kind: trade.kind,
    strike: trade.strike,
    side: "BUY",
    lots: trade.lots,
    lot: trade.lot,
    qty,
    open,
    entryTs: trade.entryTs,
    exitTs: trade.exitTs,
    entry: trade.entry,
    exit: trade.exit,
    ltp,
    bid,
    ask,
    quoteTs,
    realEntry,
    realExit,
    est,
    exitWhy: trade.exitWhy ?? null,
    dte: trade.dte == null ? null : Number(trade.dte),
    dayType: trade.dayType ? String(trade.dayType) : null,
    app,
    real,
  };
}

export type Summary = {
  trades: number;
  open: number;
  closed: number;
  /** Closed trades that made / lost money, by each figure. */
  winsApp: number;
  lossesApp: number;
  winsReal: number;
  lossesReal: number;
  realizedApp: number;
  unrealizedApp: number;
  totalApp: number;
  realizedReal: number;
  unrealizedReal: number;
  totalReal: number;
  /** Rows whose real figure uses LTP because bid/ask was not recorded. */
  est: number;
};

export function summarize(rows: PositionRow[]): Summary {
  const s: Summary = {
    trades: rows.length, open: 0, closed: 0, winsApp: 0, lossesApp: 0, winsReal: 0, lossesReal: 0,
    realizedApp: 0, unrealizedApp: 0, totalApp: 0, realizedReal: 0, unrealizedReal: 0, totalReal: 0, est: 0,
  };
  for (const row of rows) {
    if (row.est) s.est += 1;
    const app = row.app ?? 0;
    const real = row.real ?? 0;
    if (row.open) {
      s.open += 1;
      s.unrealizedApp += app;
      s.unrealizedReal += real;
    } else {
      s.closed += 1;
      s.realizedApp += app;
      s.realizedReal += real;
      if (app > 0) s.winsApp += 1;
      else if (app < 0) s.lossesApp += 1;
      if (real > 0) s.winsReal += 1;
      else if (real < 0) s.lossesReal += 1;
    }
  }
  s.totalApp = s.realizedApp + s.unrealizedApp;
  s.totalReal = s.realizedReal + s.unrealizedReal;
  return s;
}

export function groupSummary(rows: PositionRow[], key: (row: PositionRow) => string): { key: string; summary: Summary }[] {
  const groups = new Map<string, PositionRow[]>();
  for (const row of rows) {
    const k = key(row);
    const list = groups.get(k);
    if (list) list.push(row);
    else groups.set(k, [row]);
  }
  return [...groups.entries()]
    .map(([k, list]) => ({ key: k, summary: summarize(list) }))
    .sort((a, b) => a.key.localeCompare(b.key));
}
