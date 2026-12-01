/**
 * Stock options on the circle desk: configuration, the instrument master, and the order switch.
 * Paper only unless BOTH ARTHA_LIVE=1 and ARTHA_LIVE_STOCKS=1 (and in this build stock orders are
 * not wired at all; see stockOrdersAllowed).
 */
import type { ChainStrike } from "./tick-history.ts";

export const DEFAULT_STOCKS = ["RELIANCE", "HDFCBANK", "ICICIBANK", "INFY", "SBIN"];
const MAX_STOCKS = 10;

/** ARTHA_STOCKS=SYM1,SYM2 (default: the five above). "0", "off" or "none" turns the stock desk off. */
export function stockList(env: NodeJS.Dict<string> = process.env): string[] {
  const raw = env.ARTHA_STOCKS;
  if (raw == null || raw.trim() === "") return [...DEFAULT_STOCKS];
  if (/^(0|off|none|false)$/i.test(raw.trim())) return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const sym = part.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9&-]{0,19}$/.test(sym)) continue;
    if (sym === "NIFTY" || sym === "BANKNIFTY" || out.includes(sym)) continue;
    out.push(sym);
    if (out.length >= MAX_STOCKS) break;
  }
  return out;
}

/** Both switches, on purpose: ARTHA_LIVE=1 alone never sends a stock order. */
export function stockLiveRequested(env: NodeJS.Dict<string> = process.env): boolean {
  return env.ARTHA_LIVE === "1" && env.ARTHA_LIVE_STOCKS === "1";
}

/**
 * Whether the desk may send a real stock order. Always false in this build: the stock desk is paper
 * only until its paper has been checked; the order path (broker nets, exits, reconcile) is index-only.
 * Kept as one function so a later build can wire it behind stockLiveRequested().
 */
export function stockOrdersAllowed(_env: NodeJS.Dict<string> = process.env): boolean {
  return false;
}

export type StockBook = {
  symbol: string;
  lot: number;
  /** Option expiry (monthly), YYYY-MM-DD. */
  expiry: string;
  future: { securityId: string; expiry: string };
  chain: ChainStrike[];
};

type Col = (name: string) => string;

/** Pick each symbol's nearest live monthly option expiry, its strikes, lot and future from master rows. */
export function stockBooksFromRows(rows: Col[], symbols: string[], today: string): Map<string, StockBook> {
  const want = new Set(symbols);
  type Acc = { futs: { id: string; expiry: string; lot: number }[]; opts: Map<string, Map<number, { ce?: string; pe?: string }>>; lot: Map<string, number> };
  const acc = new Map<string, Acc>();
  for (const col of rows) {
    if (col("SEM_EXM_EXCH_ID") !== "NSE") continue;
    const inst = col("SEM_INSTRUMENT_NAME");
    if (inst !== "FUTSTK" && inst !== "OPTSTK") continue;
    const ts = col("SEM_TRADING_SYMBOL");
    const sym = ts.split("-")[0] ?? "";
    if (!want.has(sym)) continue;
    const expiry = col("SEM_EXPIRY_DATE").slice(0, 10);
    const id = col("SEM_SMST_SECURITY_ID");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || expiry < today || !/^\d+$/.test(id)) continue;
    const lot = Math.round(Number(col("SEM_LOT_UNITS")) || 0);
    const a: Acc = acc.get(sym) ?? { futs: [], opts: new Map(), lot: new Map() };
    acc.set(sym, a);
    if (inst === "FUTSTK") {
      if (/^[A-Z0-9&-]+-[A-Za-z]{3}\d{4}-FUT$/.test(ts)) a.futs.push({ id, expiry, lot });
      continue;
    }
    const type = col("SEM_OPTION_TYPE");
    const strike = Number(col("SEM_STRIKE_PRICE"));
    if ((type !== "CE" && type !== "PE") || !(strike > 0)) continue;
    const byStrike = a.opts.get(expiry) ?? new Map();
    a.opts.set(expiry, byStrike);
    const row = byStrike.get(strike) ?? {};
    row[type === "CE" ? "ce" : "pe"] = id;
    byStrike.set(strike, row);
    if (lot > 0) a.lot.set(expiry, lot);
  }
  const out = new Map<string, StockBook>();
  for (const sym of symbols) {
    const a = acc.get(sym);
    if (!a) continue;
    const expiry = [...a.opts.keys()].sort()[0];
    if (!expiry) continue;
    const fut = a.futs.find((f) => f.expiry === expiry) ?? [...a.futs].sort((x, y) => x.expiry.localeCompare(y.expiry))[0];
    if (!fut) continue;
    const chain = [...a.opts.get(expiry)!.entries()]
      .filter(([, r]) => r.ce && r.pe)
      .map(([strike, r]) => ({ strike, ce: r.ce!, pe: r.pe! }))
      .sort((x, y) => x.strike - y.strike);
    const lot = a.lot.get(expiry) || fut.lot;
    if (!chain.length || !(lot > 0)) continue;
    out.set(sym, { symbol: sym, lot, expiry, future: { securityId: fut.id, expiry: fut.expiry }, chain });
  }
  return out;
}

/** Cheap pre-filter for master lines: NSE stock futures and options of the configured symbols. */
export function stockLineFilter(symbols: string[]): (line: string) => boolean {
  const keys = symbols.map((sym) => `,${sym}-`);
  return (line) => line.startsWith("NSE,") && (line.includes("OPTSTK") || line.includes("FUTSTK")) && keys.some((k) => line.includes(k));
}
