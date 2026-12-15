import { createServerFn } from "@tanstack/react-start";
import type { V5Row } from "./v5-pnl";

export type V5Pnl = {
  rows: V5Row[];
  /** Instruments that have v5 trades in the window. */
  symbols: string[];
  /** Days that have v5 trades, newest first. */
  days: string[];
  /** False until the trade table exists (it is created by the desk on start). */
  ready: boolean;
  serverNow: number;
};

function clean(input: { days?: number } | undefined): { days: number } {
  const n = Math.floor(Number(input?.days ?? 60));
  return { days: Number.isFinite(n) ? Math.min(180, Math.max(1, n)) : 60 };
}

/** Every v5 paper trade (rule_ver 'v5') of the last N days, all instruments. SELECT only: it never writes and never sends an order. */
export const loadV5Pnl = createServerFn({ method: "POST" })
  .validator((input: { days?: number } | undefined) => clean(input))
  .handler(async ({ data }): Promise<V5Pnl> => {
    const store = await import("./tick-history.server");
    const since = new Date(Date.now() + 5.5 * 3600_000 - data.days * 86_400_000).toISOString().slice(0, 10);
    let rows: V5Row[] = [];
    let ready = true;
    try {
      const out = await store.historyQuery<{
        id: string; day: string; symbol: string | null; kind: string; strike: number; entry_ts: number; exit_ts: number | null; entry: number; exit: number | null;
        entry_fill: number | null; exit_fill: number | null; status: string; exit_why: string | null; exit_point: string | null; lot: number | null; lots: number | null;
        cost_real: number | null; pnl_real: number | null;
      }>(
        `select id, day, symbol, kind, strike::float8 as strike, entry_ts::float8 as entry_ts, exit_ts::float8 as exit_ts, entry::float8 as entry, exit::float8 as exit,
                entry_fill::float8 as entry_fill, exit_fill::float8 as exit_fill, status, exit_why, exit_point, lot, lots, cost_real::float8 as cost_real, pnl_real::float8 as pnl_real
           from nifty_trade
          where strategy = 'cycle-speed' and rule_ver = 'v5' and kind in ('CE', 'PE') and day >= $1
          order by day, entry_ts`,
        [since],
      );
      const num = (v: unknown) => (v == null ? null : Number(v));
      rows = out.map((r) => ({
        id: String(r.id), day: r.day, symbol: r.symbol || "NIFTY", kind: r.kind === "PE" ? "PE" : "CE", strike: Number(r.strike),
        entryTs: Number(r.entry_ts), exitTs: num(r.exit_ts), entry: Number(r.entry), exit: num(r.exit), entryFill: num(r.entry_fill), exitFill: num(r.exit_fill),
        status: r.status, exitWhy: r.exit_why, exitPoint: r.exit_point, lot: Number(r.lot) || 1, lots: Number(r.lots) || 1, costReal: num(r.cost_real), pnlReal: num(r.pnl_real),
      }));
    } catch {
      ready = false; // table or columns not there yet
    }
    const symbols = [...new Set(rows.map((r) => r.symbol))].sort((a, b) => (a === "NIFTY" ? -1 : b === "NIFTY" ? 1 : a.localeCompare(b)));
    const days = [...new Set(rows.map((r) => r.day))].sort().reverse();
    return { rows, symbols, days, ready, serverNow: Date.now() };
  });
