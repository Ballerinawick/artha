import { createServerFn } from "@tanstack/react-start";
import type { MinuteQuote, PositionRow, TradeIn } from "./positions-math";

export type PositionsDay = {
  day: string;
  /** Days that have trades, newest first. */
  days: string[];
  rows: PositionRow[];
  /** nifty_trade has a strategy column (a missing one is read as "gate"). */
  hasStrategy: boolean;
  /** nifty_trade has the dte and day_type columns (cycle-speed rows). */
  hasDayType: boolean;
  /** False when prices could not be read (every row is then "est." or has no mark). */
  quotesOk: boolean;
  serverNow: number;
};

const MINUTE = 60_000;

function clean(input: { day?: string } | undefined): { day: string } {
  const day = String(input?.day ?? "");
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Bad day.");
  return { day };
}

let strategyColumn: { at: number; has: boolean; dayType: boolean } | null = null;

/**
 * Paper positions and trades of one day, read-only (SELECT only). Source: nifty_trade (the paper book, saved by the
 * desk for NIFTY and every stock) and tick_minute (1 s last/bid/ask) for the real-cost fills and the live mark.
 * Today's newest minutes not yet in the database come from the recorder's memory, like the circle chart.
 */
export const loadPositions = createServerFn({ method: "POST" })
  .validator((input: { day?: string } | undefined) => clean(input))
  .handler(async ({ data }): Promise<PositionsDay> => {
    const store = await import("./tick-history.server");
    const { istDateKey } = await import("../market/hours");
    const day = data.day || istDateKey();

    // The strategy column is added by another branch; use it only when it exists. A "yes" is cached, a "no" for 30 s.
    let hasStrategy = false;
    let hasDayType = false;
    try {
      if (strategyColumn && (strategyColumn.has || Date.now() - strategyColumn.at < 30_000)) {
        hasStrategy = strategyColumn.has;
        hasDayType = strategyColumn.dayType;
      } else {
        const found = await store.historyQuery<{ name: string }>(
          "select column_name as name from information_schema.columns where table_name = 'nifty_trade' and column_name in ('strategy', 'dte', 'day_type')",
        );
        const names = new Set(found.map((r) => String(r.name)));
        hasStrategy = names.has("strategy");
        hasDayType = names.has("dte") && names.has("day_type");
        strategyColumn = { at: Date.now(), has: hasStrategy, dayType: hasDayType };
      }
    } catch {
      hasStrategy = false;
      hasDayType = false;
    }

    type Row = {
      id: string; symbol: string; strategy: string | null; kind: string; strike: number; security_id: string; entry_ts: number; exit_ts: number | null;
      entry: number; exit: number | null; status: string; exit_why: string | null; lots: number; lot: number;
      dte: number | null; day_type: string | null;
    };
    let rows: Row[] = [];
    let days: string[] = [];
    try {
      rows = await store.historyQuery<Row>(
        `select id, symbol, ${hasStrategy ? "strategy" : "null::text as strategy"}, kind, strike, security_id, entry_ts::float8 as entry_ts, exit_ts::float8 as exit_ts,
                entry, exit, status, exit_why, lots, lot, ${hasDayType ? "dte, day_type" : "null::int as dte, null::text as day_type"}
           from nifty_trade where day = $1 and kind in ('CE', 'PE') order by entry_ts`,
        [day],
      );
      days = (await store.historyQuery<{ day: string }>("select distinct day from nifty_trade order by day desc limit 90")).map((r) => r.day);
    } catch (err) {
      console.warn(`[positions] trade read failed: ${err instanceof Error ? err.message : err}`);
    }
    if (!days.includes(day)) days = [day, ...days];
    days.sort().reverse();

    const trades: (TradeIn & { securityId: string })[] = rows.map((r) => ({
      id: String(r.id),
      symbol: String(r.symbol || "NIFTY"),
      strategy: r.strategy,
      kind: r.kind === "PE" ? "PE" : "CE",
      strike: Number(r.strike),
      securityId: String(r.security_id),
      lots: Number(r.lots) || 0,
      lot: Number(r.lot) || 0,
      entryTs: Number(r.entry_ts),
      exitTs: r.exit_ts == null ? null : Number(r.exit_ts),
      entry: Number(r.entry),
      exit: r.exit == null ? null : Number(r.exit),
      status: String(r.status),
      exitWhy: r.exit_why,
      dte: r.dte == null ? null : Number(r.dte),
      dayType: r.day_type,
    }));

    // Minutes needed: the entry and exit minute of every trade, plus the newest minute of each open one.
    const stored = new Map<string, MinuteQuote>();
    const latest = new Map<string, MinuteQuote>();
    let quotesOk = true;
    const ids = [...new Set(trades.map((t) => Number(t.securityId)).filter((n) => Number.isInteger(n)))];
    if (ids.length) {
      const wanted = new Set<number>();
      for (const t of trades) {
        // the minute of the fill plus the 3 before it: a thin contract's newest bid/ask sits on its last print (QUOTE_LOOKBACK_MS)
        for (const ts of [t.entryTs, t.exitTs]) if (ts != null) for (let k = 0; k <= 3; k++) wanted.add(Math.floor(ts / MINUTE) * MINUTE - k * MINUTE);
      }
      type Min = { security_id: string; t: number; close: number; px: (number | null)[] | null; bid: (number | null)[] | null; ask: (number | null)[] | null };
      const put = (target: Map<string, MinuteQuote>, key: string, m: Min) =>
        target.set(key, { t: Number(m.t), close: Number(m.close), px: m.px, bid: m.bid, ask: m.ask });
      try {
        for (const m of await store.historyQuery<Min>(
          `select security_id::text as security_id, t::float8 as t, close, px, bid, ask from tick_minute
            where day = $1 and security_id = any($2::int[]) and t = any($3::bigint[])`,
          [day, ids, [...wanted]],
        ))
          put(stored, `${m.security_id}:${Number(m.t)}`, m);
        const openIds = [...new Set(trades.filter((t) => t.exit == null || t.status !== "closed").map((t) => Number(t.securityId)).filter((n) => Number.isInteger(n)))];
        if (openIds.length)
          for (const m of await store.historyQuery<Min>(
            `select distinct on (security_id) security_id::text as security_id, t::float8 as t, close, px, bid, ask from tick_minute
              where day = $1 and security_id = any($2::int[]) order by security_id, t desc`,
            [day, openIds],
          ))
            put(latest, m.security_id, m);
      } catch (err) {
        quotesOk = false;
        console.warn(`[positions] price read failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    // Minutes still in the recorder's memory (queued or forming) are newer than, and replace, stored ones.
    for (const symbol of new Set(trades.map((t) => t.symbol))) {
      for (const m of store.unsavedMinutes(symbol, day)) {
        const q: MinuteQuote = { t: m.t, close: m.close, px: m.px, bid: m.bid ?? null, ask: m.ask ?? null };
        stored.set(`${m.securityId}:${m.t}`, q);
        const cur = latest.get(m.securityId);
        if (!cur || cur.t <= m.t) latest.set(m.securityId, q);
      }
    }

    const { buildRow } = await import("./positions-math");
    const out = trades.map((t) =>
      buildRow(
        t,
        (ts) => stored.get(`${t.securityId}:${Math.floor(ts / MINUTE) * MINUTE}`),
        latest.get(t.securityId),
      ),
    );
    return { day, days, rows: out, hasStrategy, hasDayType, quotesOk, serverNow: Date.now() };
  });
