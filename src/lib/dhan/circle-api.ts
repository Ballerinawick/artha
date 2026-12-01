import { createServerFn } from "@tanstack/react-start";
import type { CrossFrame, CrossTune } from "./cross-math";
import type { LiveFill, PaperTrade, TapeLeg } from "./circle-chart";

export type CircleDay = {
  symbol: "NIFTY" | "BANKNIFTY";
  day: string;
  days: string[];
  legs: TapeLeg[];
  paper: PaperTrade[];
  fills: LiveFill[];
  lot: number;
  expiry: string;
  tune: CrossTune;
  frame: CrossFrame;
  history: { enabled: boolean; queued: number; dropped: number; written: number; keepDays: number };
  serverNow: number;
};

type Input = { symbol?: string; day?: string; since?: number; from?: number; to?: number };

function clean(input: Input) {
  const symbol = input?.symbol === "BANKNIFTY" ? "BANKNIFTY" : "NIFTY";
  const day = String(input?.day ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Bad day.");
  const num = (value: unknown) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
  return { symbol: symbol as CircleDay["symbol"], day, since: num(input?.since), from: num(input?.from), to: num(input?.to) };
}

/**
 * One symbol and day for the circle chart, read-only. Minute closes of every desk leg from `since`;
 * 1-second prices only for minutes inside [from, to] (the zoomed window), so the first load stays small.
 * Today's minutes not yet written (and the forming one) come from the recorder's memory.
 */
export const loadCircleDay = createServerFn({ method: "POST" })
  .validator((input: Input) => clean(input))
  .handler(async ({ data }): Promise<CircleDay> => {
    const store = await import("./tick-history.server");
    const { crossFrame, crossTune } = await import("./cross-math");
    const legs = new Map<string, TapeLeg>();
    const put = (row: { security_id: string | number; kind: string; strike: number; t: number; close: number; px: (number | null)[] | null }) => {
      const id = String(row.security_id);
      const leg = legs.get(id) ?? { securityId: id, kind: row.kind as TapeLeg["kind"], strike: Number(row.strike), minutes: [] };
      leg.minutes.push({ t: Number(row.t), close: Number(row.close), px: row.px ?? null });
      legs.set(id, leg);
    };
    let days: string[] = [];
    let paper: PaperTrade[] = [];
    let fills: LiveFill[] = [];
    let lot = 0;
    let expiry = "";
    try {
      const rows = await store.historyQuery<{ security_id: number; kind: string; strike: number; t: number; close: number; px: (number | null)[] | null }>(
        `select security_id, kind, strike, t::float8 as t, close,
                case when t >= $4 and t <= $5 then px else null end as px
           from tick_minute where symbol = $1 and day = $2 and t >= $3 order by t`,
        [data.symbol, data.day, data.since, data.from, data.to],
      );
      for (const row of rows) put(row);
      days = (
        await store.historyQuery<{ day: string }>("select distinct day from tick_minute where symbol = $1 order by day desc limit 60", [data.symbol])
      ).map((row) => row.day);
    } catch (err) {
      console.warn(`[history] chart read failed: ${err instanceof Error ? err.message : err}`);
    }
    // Today's unsaved minutes replace stored ones with the same key (they are newer).
    for (const row of store.unsavedMinutes(data.symbol, data.day)) {
      if (row.t < data.since) continue;
      const leg = legs.get(row.securityId);
      const inWindow = row.t >= data.from && row.t <= data.to;
      const minute = { t: row.t, close: row.close, px: inWindow ? row.px : null };
      if (!leg) legs.set(row.securityId, { securityId: row.securityId, kind: row.kind, strike: row.strike, minutes: [minute] });
      else {
        const at = leg.minutes.findIndex((m) => m.t === row.t);
        if (at >= 0) leg.minutes[at] = minute;
        else leg.minutes.push(minute);
      }
    }
    try {
      const trades = await store.historyQuery<{
        id: string; kind: string; strike: number; security_id: string; entry_ts: number; exit_ts: number | null; entry: number;
        exit: number | null; status: string; exit_why: string | null; buy_order_id: string | null; sell_order_id: string | null; lot: number; expiry: string;
      }>(
        `select id, kind, strike, security_id, entry_ts::float8 as entry_ts, exit_ts::float8 as exit_ts, entry, exit, status, exit_why,
                buy_order_id, sell_order_id, lot, expiry
           from nifty_trade where day = $1 and symbol = $2 order by entry_ts`,
        [data.day, data.symbol],
      );
      paper = trades
        .filter((row) => row.kind === "CE" || row.kind === "PE")
        .map((row) => ({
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
        }));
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
    if (!days.includes(data.day)) days = [data.day, ...days];
    return {
      symbol: data.symbol,
      day: data.day,
      days,
      legs: [...legs.values()].map((leg) => ({ ...leg, minutes: leg.minutes.sort((a, b) => a.t - b.t) })),
      paper,
      fills,
      lot,
      expiry,
      tune: crossTune(),
      frame: crossFrame(),
      history: store.historyStatus(),
      serverNow: Date.now(),
    };
  });
