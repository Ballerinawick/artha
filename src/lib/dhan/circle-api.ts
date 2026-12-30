import { createServerFn } from "@tanstack/react-start";
import type { CrossFrame, CrossTrade, CrossTune, SessionCut } from "./cross-math";
import { peakFromMinutes, type LiveFill, type PaperTrade, type TapeLeg } from "./circle-chart";
import { stockList } from "./stock-desk";
import type { BreadthConfig, BreadthSkip } from "./breadth";
import type { CycleMarks } from "./cycles-api";

export type CircleDay = {
  symbol: string;
  /** NIFTY, then the configured stocks (ARTHA_STOCKS, default ten). BANKNIFTY is gone (ten1). */
  symbols: string[];
  /** Kept for older clients: always empty now. */
  notTraded: string[];
  /** Every paper trade of the day, all instruments, with the circle that triggered it. */
  allTrades: PaperTrade[];
  day: string;
  days: string[];
  legs: TapeLeg[];
  paper: PaperTrade[];
  fills: LiveFill[];
  lot: number;
  expiry: string;
  /** The option expiry the desk runs for this symbol now (NIFTY: the nearest weekly); "" when the desk is not in this process. */
  optionExpiry: string;
  tune: CrossTune;
  frame: CrossFrame;
  /** Entry window and square-off (ARTHA_NO_ENTRY_BEFORE / ARTHA_FLAT_AT). */
  cut: SessionCut;
  /** The desk replay run on the server with every stored 1 s price (exit watcher included). Null when
   *  it could not run; the page then replays the minute closes itself. */
  replay: { trades: CrossTrade[]; at: number; skipped?: BreadthSkip[] } | null;
  /** Circle points (cycle boundaries) and the paper cycle-speed trades of this instrument and day (marked on the chart). */
  cycleMarks?: CycleMarks;
  /** Isolated-cross entry gate (breadth.ts, ARTHA_BREADTH_GATE). Stocks only; off by default. */
  breadth?: BreadthConfig;
  history: { enabled: boolean; queued: number; dropped: number; written: number; keepDays: number };
  /** "1s" when recorded 1-second ticks exist; "1m" when backfilled from Dhan 1-minute history. */
  dataSource?: "1s" | "1m";
  serverNow: number;
};

type Input = { symbol?: string; day?: string; since?: number; from?: number; to?: number; days?: boolean };

function deskSymbols(): string[] {
  // Server-only module, loaded lazily so the client bundle never reads process.env.
  return ["NIFTY", ...stockListSafe()];
}

function stockListSafe(): string[] {
  try {
    return stockList();
  } catch {
    return [];
  }
}

function clean(input: Input) {
  const asked = String(input?.symbol ?? "").toUpperCase();
  // Shape only here; the handler (server) checks it against the desk's list.
  const symbol = /^[A-Z][A-Z0-9&-]{0,19}$/.test(asked) ? asked : "NIFTY";
  const day = String(input?.day ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Bad day.");
  const num = (value: unknown) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
  return { symbol, day, since: num(input?.since), from: num(input?.from), to: num(input?.to), days: input?.days !== false };
}

/**
 * One symbol and day for the circle chart, read-only. Minute closes of every desk leg from `since`;
 * 1-second prices only for minutes inside [from, to] (the zoomed window), so the first load stays small.
 * Today's minutes not yet written (and the forming one) come from the recorder's memory.
 */
export const loadCircleDay = createServerFn({ method: "POST" })
  .validator((input: Input) => clean(input))
  .handler(async ({ data: input }): Promise<CircleDay> => {
    const data = { ...input, symbol: deskSymbols().includes(input.symbol) ? input.symbol : "NIFTY" };
    const store = await import("./tick-history.server");
    const { crossFrame, crossTune } = await import("./cross-math");
    const legs = new Map<string, TapeLeg>();
    type Row = { security_id: string | number; kind: string; strike: number; t: number; close: number; px: (number | null)[] | null; bid?: (number | null)[] | null; ask?: (number | null)[] | null; watch?: boolean | null };
    const put = (row: Row) => {
      const id = String(row.security_id);
      const leg = legs.get(id) ?? { securityId: id, kind: row.kind as TapeLeg["kind"], strike: Number(row.strike), minutes: [], watch: row.watch === true };
      // A strike the desk followed at any time that day counts as a desk leg.
      if (row.watch !== true) leg.watch = false;
      leg.minutes.push({ t: Number(row.t), close: Number(row.close), px: row.px ?? null, bid: row.bid ?? null, ask: row.ask ?? null });
      legs.set(id, leg);
    };
    let days: string[] = [];
    let paper: PaperTrade[] = [];
    let allTrades: PaperTrade[] = [];
    let fills: LiveFill[] = [];
    let lot = 0;
    let expiry = "";
    try {
      const rows = await store.historyQuery<Row>(
        `select security_id, kind, strike, t::float8 as t, close, watch,
                case when t >= $4 and t <= $5 then px else null end as px,
                case when t >= $4 and t <= $5 then bid else null end as bid,
                case when t >= $4 and t <= $5 then ask else null end as ask
           from tick_minute where symbol = $1 and day = $2 and t >= $3 order by t`,
        [data.symbol, data.day, data.since, data.from, data.to],
      );
      for (const row of rows) put(row);
      // The day list is only needed on the first load, not on every 5 s poll.
      if (data.days) {
        days = (
          await store.historyQuery<{ day: string }>("select distinct day from tick_minute where symbol = $1 order by day desc limit 60", [data.symbol])
        ).map((row) => row.day);
      }
    } catch (err) {
      console.warn(`[history] chart read failed: ${err instanceof Error ? err.message : err}`);
    }
    // Today's unsaved minutes replace stored ones with the same key (they are newer).
    for (const row of store.unsavedMinutes(data.symbol, data.day)) {
      if (row.t < data.since) continue;
      const leg = legs.get(row.securityId);
      const inWindow = row.t >= data.from && row.t <= data.to;
      const minute = { t: row.t, close: row.close, px: inWindow ? row.px : null, bid: inWindow ? (row.bid ?? null) : null, ask: inWindow ? (row.ask ?? null) : null };
      if (!leg) legs.set(row.securityId, { securityId: row.securityId, kind: row.kind, strike: row.strike, minutes: [minute], watch: row.watch === true });
      else {
        if (row.watch !== true) leg.watch = false;
        const at = leg.minutes.findIndex((m) => m.t === row.t);
        if (at >= 0) leg.minutes[at] = minute;
        else leg.minutes.push(minute);
      }
    }
    try {
      const all = await store.historyQuery<{
        id: string; kind: string; strike: number; security_id: string; entry_ts: number; exit_ts: number | null; entry: number;
        exit: number | null; status: string; exit_why: string | null; buy_order_id: string | null; sell_order_id: string | null; lot: number; expiry: string;
        symbol: string; circle_ts: number | null; pnl: number | null;
      }>(
        `select id, kind, strike, security_id, entry_ts::float8 as entry_ts, exit_ts::float8 as exit_ts, entry, exit, status, exit_why,
                buy_order_id, sell_order_id, lot, expiry, symbol, circle_ts::float8 as circle_ts, pnl
           from nifty_trade where day = $1 and id not like 'cycle-speed|%' order by entry_ts`,
        [data.day],
      );
      const trades = all.filter((row) => row.symbol === data.symbol);
      const toPaper = (row: (typeof all)[number]): PaperTrade => ({
          id: row.id,
          kind: row.kind as "CE" | "PE",
          strike: Number(row.strike),
          securityId: String(row.security_id),
          entryTs: Number(row.entry_ts),
          exitTs: row.exit_ts == null ? null : Number(row.exit_ts),
          entry: Number(row.entry),
          exit: row.exit == null ? null : Number(row.exit),
          status: row.status,
          exitWhy: row.exit_why,
          buyOrderId: row.buy_order_id,
          sellOrderId: row.sell_order_id,
          circleTs: row.circle_ts == null ? null : Number(row.circle_ts),
          symbol: row.symbol,
          pnl: row.pnl == null ? null : Number(row.pnl),
          lot: Number(row.lot) || 0,
        });
      const options = (row: (typeof all)[number]) => row.kind === "CE" || row.kind === "PE";
      paper = trades.filter(options).map(toPaper);
      allTrades = all.filter(options).map(toPaper);
      allTrades = await withPeaks(store, data.day, allTrades);
      paper = paper.map((t) => ({ ...t, peak: allTrades.find((x) => x.id === t.id)?.peak ?? null }));
      lot = Number(trades[0]?.lot) || 0;
      expiry = String(trades[0]?.expiry ?? "");
    } catch {
      /* no trades table yet */
    }
    try {
      const rows = await store.historyQuery<{
        order_id: string; side: string; security_id: string; trade_id: string | null; qty: number; filled_qty: number; avg_price: number | null;
        status: string; placed_ts: number | null; fill_ts: number | null; seen_ts: number | null;
      }>(
        `select f.order_id, f.side, f.security_id, o.trade_id, f.qty, f.filled_qty, f.avg_price, f.status,
                f.placed_ts::float8 as placed_ts, f.fill_ts::float8 as fill_ts,
                (extract(epoch from o.created_at) * 1000)::float8 as seen_ts
           from live_fill f left join live_order o on o.tag = f.tag
          where f.day = $1 and (f.symbol = $2 or f.symbol = '')
         union all
         select o.order_id, o.side, o.security_id, o.trade_id, o.qty, 0, null, 'RECORDED', null, null,
                (extract(epoch from o.created_at) * 1000)::float8
           from live_order o
          where o.day = $1 and o.symbol = $2 and o.order_id is not null
            and not exists (select 1 from live_fill f where f.order_id = o.order_id)`,
        [data.day, data.symbol],
      );
      fills = rows.map((row) => ({
        orderId: String(row.order_id),
        side: row.side === "SELL" ? "SELL" : "BUY",
        securityId: String(row.security_id),
        tradeId: row.trade_id,
        qty: Number(row.qty) || 0,
        filledQty: Number(row.filled_qty) || 0,
        avgPrice: row.avg_price == null ? null : Number(row.avg_price),
        status: row.status,
        placedTs: row.placed_ts == null ? null : Number(row.placed_ts),
        fillTs: row.fill_ts == null ? null : Number(row.fill_ts),
        seenTs: row.seen_ts == null ? null : Number(row.seen_ts),
      }));
    } catch {
      /* live_fill appears with the first recorded order */
    }
    const known = new Set(fills.map((fill) => fill.orderId));
    for (const row of store.unsavedFills(data.day)) {
      if (known.has(row.orderId) || (row.symbol && row.symbol !== data.symbol)) continue;
      fills.push({ ...row, tradeId: null, seenTs: null });
    }
    if (data.days && data.symbol === "NIFTY") {
      const { expiryWeekDays } = await import("./week");
      const merged = new Set([...days, ...expiryWeekDays(), data.day]);
      days = [...merged].sort((a, b) => b.localeCompare(a));
    } else if (data.days && !days.includes(data.day)) days = [data.day, ...days];
    const { deskCut } = await import("./session-clock");
    const cut = deskCut();
    let optionExpiry = "";
    try {
      const { deskSnapshot } = await import("./watcher.server");
      const snap = deskSnapshot();
      optionExpiry = String((data.symbol === "NIFTY" ? snap.expiry : snap.stocks?.[data.symbol]?.expiry) ?? "");
    } catch {
      /* desk not running in this process */
    }
    let replay: CircleDay["replay"] = null;
    try {
      // The dyn exit's profit lock depends on the lot (costs per unit), so the replay uses the desk's
      // lot for this instrument when no trade of the day carries one.
      let replayLot = lot;
      if (!replayLot) {
        try {
          const { deskSnapshot } = await import("./watcher.server");
          const snap = deskSnapshot();
          replayLot = (data.symbol === "NIFTY" ? snap.lots?.NIFTY : snap.stocks?.[data.symbol]?.lot) ?? 0;
        } catch {
          /* desk not running in this process */
        }
      }
      replay = await serverReplay(data.symbol, data.day, replayLot, expiry, cut);
    } catch (err) {
      console.warn(`[history] server replay failed: ${err instanceof Error ? err.message : err}`);
    }
    let dataSource: "1s" | "1m" = "1s";
    if (data.symbol === "NIFTY" && legs.size === 0) {
      try {
        const { backfillNiftyDay1m } = await import("./intraday-backfill.server");
        const bf = await backfillNiftyDay1m(data.day, optionExpiry || expiry);
        if (bf.length > 0) {
          for (const leg of bf) legs.set(leg.securityId, leg);
          dataSource = "1m";
        }
      } catch { /* backfill optional */ }
    }
    return {
      symbol: data.symbol,
      dataSource,
      symbols: deskSymbols(),
      notTraded: [],
      allTrades,
      day: data.day,
      days,
      legs: [...legs.values()].map((leg) => ({ ...leg, minutes: leg.minutes.sort((a, b) => a.t - b.t) })),
      paper,
      fills,
      lot,
      expiry,
      optionExpiry,
      tune: crossTune(),
      frame: crossFrame(),
      cut,
      replay,
      cycleMarks: await (await import("./cycles-api")).readCycleMarks(store, data.day, data.symbol),
      breadth: (await import("./breadth")).breadthConfig(),
      history: store.historyStatus(),
      serverNow: Date.now(),
    };
  });

type ReplayValue = { trades: CrossTrade[]; at: number; skipped?: BreadthSkip[] };
type ReplayCache = Map<string, { at: number; value: ReplayValue }>;
const replayRef = globalThis as typeof globalThis & { __arthaReplay?: ReplayCache; __arthaReplayBusy?: Map<string, Promise<ReplayValue>> };

/**
 * The desk replay of one symbol and day with every stored 1 s price, so the exit watcher sees the same
 * seconds it saw live. Cached (today 30 s, past days 30 min) and one run per key at a time: it runs in
 * the desk's process, so it must stay rare and short (one step per minute close, about 375 a day).
 */
async function serverReplay(symbol: string, day: string, lot: number, expiry: string, cut: SessionCut): Promise<ReplayValue> {
  const cache: ReplayCache = (replayRef.__arthaReplay ??= new Map());
  const busy = (replayRef.__arthaReplayBusy ??= new Map());
  const key = `${symbol}|${day}`;
  const now = Date.now();
  const { istDateKey } = await import("@/lib/market/hours");
  const today = day === istDateKey();
  const hit = cache.get(key);
  if (hit && now - hit.at < (today ? 30_000 : 30 * 60_000)) return hit.value;
  const running = busy.get(key);
  if (running) return hit?.value ?? running;
  const work = (async () => {
    const store = await import("./tick-history.server");
    const { crossTune } = await import("./cross-math");
    const { replayDay } = await import("./circle-chart");
    const rows = await store.historyQuery<{ security_id: number; kind: string; strike: number; t: number; close: number; px: (number | null)[] | null }>(
      `select security_id, kind, strike, t::float8 as t, close, px from tick_minute
        where symbol = $1 and day = $2 and watch = false order by t`,
      [symbol, day],
    );
    const legs = new Map<string, TapeLeg>();
    const add = (id: string, kind: string, strike: number, minute: { t: number; close: number; px: (number | null)[] | null }, dedupe: boolean) => {
      const leg = legs.get(id) ?? { securityId: id, kind: kind as TapeLeg["kind"], strike, minutes: [] };
      const at = dedupe ? leg.minutes.findIndex((m) => m.t === minute.t) : -1;
      if (at >= 0) leg.minutes[at] = minute;
      else leg.minutes.push(minute);
      legs.set(id, leg);
    };
    // Stored rows are unique per (contract, minute); only the recorder's unsaved minutes can repeat one.
    for (const row of rows) add(String(row.security_id), row.kind, Number(row.strike), { t: Number(row.t), close: Number(row.close), px: row.px }, false);
    for (const row of store.unsavedMinutes(symbol, day)) if (!row.watch) add(row.securityId, row.kind, row.strike, { t: row.t, close: row.close, px: row.px }, true);
    for (const leg of legs.values()) leg.minutes.sort((a, b) => a.t - b.t);
    // Isolated-cross gate (stocks only, off by default): the same rule the desk applies, read from the
    // other stocks' stored future minutes, so the chart's trades match the paper desk.
    const { breadthConfig, breadthGate } = await import("./breadth");
    const skipped: BreadthSkip[] = [];
    let gate: ReturnType<typeof breadthGate>;
    const cfg = breadthConfig();
    if (cfg.mode !== "off" && symbol !== "NIFTY") {
      const others = await otherFutures(store, symbol, day);
      gate = breadthGate(cfg, () => others, (skip) => skipped.push(skip));
    }
    const at = Date.now();
    const { book } = replayDay([...legs.values()], { lot: lot || 1, expiry, tune: crossTune(), cut, until: today ? at : undefined, gate });
    const value: ReplayValue = { trades: book.trades, at, ...(gate ? { skipped } : {}) };
    cache.set(key, { at, value });
    if (cache.size > 40) cache.delete(cache.keys().next().value!);
    return value;
  })().finally(() => busy.delete(key));
  busy.set(key, work);
  return work;
}

/** The other Nifty 50 stocks' future minute closes for one day (read-only), one contract per stock (the most
 *  recorded): the traded stocks' futures and the watch-only breadth futures. Days before the breadth futures were
 *  recorded simply have fewer of them. */
async function otherFutures(store: typeof import("./tick-history.server"), symbol: string, day: string): Promise<{ t: number; c: number }[][]> {
  const { NIFTY50 } = await import("./stock-desk");
  const members = NIFTY50.filter((sym) => sym !== symbol);
  const rows = await store.historyQuery<{ symbol: string; security_id: number | string; t: number; close: number }>(
    `select symbol, security_id, t::float8 as t, close from tick_minute
      where day = $1 and kind = 'FUT' and not watch and symbol = any($2::text[]) order by t`,
    [day, members],
  );
  const byId = new Map<string, { symbol: string; bars: Map<number, number> }>();
  const put = (sym: string, id: string, t: number, c: number) => {
    const row = byId.get(id) ?? { symbol: sym, bars: new Map<number, number>() };
    row.bars.set(t, c);
    byId.set(id, row);
  };
  for (const row of rows) put(row.symbol, String(row.security_id), Number(row.t), Number(row.close));
  for (const sym of members) {
    for (const row of store.unsavedMinutes(sym, day)) if (row.kind === "FUT" && !row.watch) put(sym, row.securityId, row.t, row.close);
  }
  const best = new Map<string, Map<number, number>>();
  for (const { symbol: sym, bars } of byId.values()) if (!best.has(sym) || bars.size > best.get(sym)!.size) best.set(sym, bars);
  return [...best.values()].map((bars) => [...bars.entries()].sort((a, b) => a[0] - b[0]).map(([t, c]) => ({ t, c })));
}

/** Peak LTP of each trade's bought leg (entry -> exit or now): stored seconds (one read-only query) plus
 *  today's not-yet-saved minutes. Shown next to the exit so "how close to the max" is visible. */
async function withPeaks(store: typeof import("./tick-history.server"), day: string, trades: PaperTrade[]): Promise<PaperTrade[]> {
  if (!trades.length) return trades;
  const now = Date.now();
  const stored = new Map<string, number>();
  try {
    const rows = await store.historyQuery<{ id: string; peak: number | null }>(
      `select o.id, max(u.v)::float8 as peak
         from nifty_trade o
         join tick_minute m on m.day = o.day and m.security_id::text = o.security_id::text and not m.watch
              and m.t >= floor(o.entry_ts / 60000) * 60000 and m.t <= coalesce(o.exit_ts, $2)
         cross join lateral unnest(m.px) with ordinality as u(v, s)
        where o.day = $1 and u.v > 0 and o.id not like 'cycle-speed|%'
          and m.t + (u.s - 1) * 1000 > o.entry_ts and m.t + (u.s - 1) * 1000 <= coalesce(o.exit_ts, $2)
        group by o.id`,
      [day, now],
    );
    for (const row of rows) if (row.peak != null) stored.set(String(row.id), Number(row.peak));
  } catch (err) {
    console.warn(`[history] peak read failed: ${err instanceof Error ? err.message : err}`);
  }
  const unsaved = new Map<string, ReturnType<typeof store.unsavedMinutes>>();
  return trades.map((trade) => {
    const symbol = trade.symbol ?? "";
    if (!unsaved.has(symbol)) unsaved.set(symbol, store.unsavedMinutes(symbol, day));
    const rows = unsaved.get(symbol)!.filter((row) => row.securityId === trade.securityId);
    const peak = peakFromMinutes(trade.entryTs, trade.exitTs ?? now, rows, stored.get(trade.id) ?? null);
    return { ...trade, peak };
  });
}
