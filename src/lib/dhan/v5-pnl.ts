/**
 * Separate paper P&L of the cycle-speed v5 system (rule_ver 'v5': buy the bottom leg at point 3, sell it at the next cycle's
 * point 2 or at the 15:15 flat). Pure functions over the stored nifty_trade rows; nothing here sends or changes anything.
 *
 *   gross   = (exit fill − entry fill) × qty            qty = lot × lots
 *   charges = the stored real cost (cost_real) or, when a row has none, the same model: statutory(buy value, sell value)
 *             (Dhan ₹20/order, STT 0.15 % on sells, NSE, SEBI, stamp, GST)
 *   net     = gross − charges                            (equals the stored pnl_real)
 * Open trades are listed but not counted in any total.
 */
import { statutory } from "./cycle-speed.ts";

export type V5Row = {
  id: string; day: string; symbol: string; kind: "CE" | "PE"; strike: number;
  entryTs: number; exitTs: number | null; entry: number; exit: number | null; entryFill: number | null; exitFill: number | null;
  status: string; exitWhy: string | null; exitPoint: string | null; lot: number; lots: number; costReal: number | null; pnlReal: number | null;
};

export type V5Trade = V5Row & {
  qty: number; open: boolean;
  entryPx: number; exitPx: number | null;
  gross: number | null; charges: number | null; net: number | null;
  /** Running cumulative net over the listed trades in time order (closed trades only; null for an open one). */
  cum: number | null;
};

export type V5Day = { day: string; trades: number; wins: number; gross: number; charges: number; net: number; cum: number; open: number };

export function v5Trades(rows: V5Row[]): V5Trade[] {
  const sorted = [...rows].sort((a, b) => a.day.localeCompare(b.day) || a.entryTs - b.entryTs);
  let cum = 0;
  return sorted.map((r) => {
    const qty = Math.max(1, (r.lot || 1) * (r.lots || 1));
    const entryPx = r.entryFill ?? r.entry;
    const exitPx = r.exitTs == null ? null : (r.exitFill ?? r.exit);
    const open = r.status !== "closed" || exitPx == null;
    if (open) return { ...r, qty, open: true, entryPx, exitPx: null, gross: null, charges: null, net: null, cum: null };
    const gross = (exitPx - entryPx) * qty;
    const charges = r.costReal ?? statutory(entryPx * qty, exitPx * qty);
    const net = gross - charges;
    cum += net;
    return { ...r, qty, open: false, entryPx, exitPx, gross, charges, net, cum };
  });
}

/** Per-day totals (closed trades), oldest day first, with the running cumulative net. */
export function v5Days(trades: V5Trade[]): V5Day[] {
  const by = new Map<string, V5Day>();
  for (const t of trades) {
    const d = by.get(t.day) ?? { day: t.day, trades: 0, wins: 0, gross: 0, charges: 0, net: 0, cum: 0, open: 0 };
    if (t.open) d.open++;
    else {
      d.trades++;
      if (t.net! > 0) d.wins++;
      d.gross += t.gross!; d.charges += t.charges!; d.net += t.net!;
    }
    by.set(t.day, d);
  }
  let cum = 0;
  return [...by.values()].sort((a, b) => a.day.localeCompare(b.day)).map((d) => { cum += d.net; return { ...d, cum }; });
}

export function v5Total(trades: V5Trade[]): { trades: number; wins: number; gross: number; charges: number; net: number; open: number } {
  const t = { trades: 0, wins: 0, gross: 0, charges: 0, net: 0, open: 0 };
  for (const x of trades) {
    if (x.open) { t.open++; continue; }
    t.trades++;
    if (x.net! > 0) t.wins++;
    t.gross += x.gross!; t.charges += x.charges!; t.net += x.net!;
  }
  return t;
}
