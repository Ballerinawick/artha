/**
 * Stock options on the circle desk: configuration, the instrument master, and the order switch.
 * Real orders only through order-gate.ts: ARTHA_LIVE=1 AND the stock's /settings switch ON (default OFF)
 * AND inside the entry window.
 */
import { settingFor, type DeskSettings } from "./order-gate.ts";
import type { ChainStrike } from "./tick-history.ts";

export const DEFAULT_STOCKS = ["RELIANCE", "HDFCBANK", "ICICIBANK", "INFY", "SBIN", "TCS", "AXISBANK", "BHARTIARTL", "LT", "KOTAKBANK"];
const MAX_STOCKS = 10;

/** ARTHA_STOCKS=SYM1,SYM2 (default: the ten above). "0", "off" or "none" turns the stock desk off. */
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

/**
 * May a real order for this stock be considered at all: ARTHA_LIVE=1 and its /settings switch ON.
 * (The entry window and lot cap are checked by realOrderGate in order-gate.ts, which the desk uses.)
 * ARTHA_LIVE_STOCKS is no longer read: the per-stock switch replaces it.
 */
export function stockOrdersAllowed(symbol: string, settings: DeskSettings, env: NodeJS.Dict<string> = process.env): boolean {
  return env.ARTHA_LIVE === "1" && settingFor(settings, symbol).live;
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

/**
 * The NIFTY 50, from the official constituent list (niftyindices.com ind_nifty50list.csv, read Dec 4 2026).
 * Used ONLY for the isolated-cross gate's breadth (breadth.ts): the Nifty 50 stocks the desk does not trade get
 * their current-month future followed watch-only (minutes stored, nothing else). Update it when NSE rebalances.
 */
export const NIFTY50 = [
  "ADANIENT", "ADANIPORTS", "APOLLOHOSP", "ASIANPAINT", "AXISBANK", "BSE", "BAJAJ-AUTO", "BAJFINANCE", "BAJAJFINSV", "BEL",
  "BHARTIARTL", "CIPLA", "COALINDIA", "DRREDDY", "EICHERMOT", "ETERNAL", "GRASIM", "HCLTECH", "HDFCBANK", "HDFCLIFE",
  "HINDALCO", "HINDUNILVR", "ICICIBANK", "ITC", "INFY", "INDIGO", "JSWSTEEL", "JIOFIN", "KOTAKBANK", "LT",
  "M&M", "MARUTI", "MAXHEALTH", "NTPC", "NESTLEIND", "ONGC", "POWERGRID", "RELIANCE", "SBILIFE", "SHRIRAMFIN",
  "SBIN", "SUNPHARMA", "TCS", "TATACONSUM", "TMPV", "TATASTEEL", "TECHM", "TITAN", "TRENT", "ULTRACEMCO",
];

/** Nifty 50 stocks the desk does not trade: followed for breadth only (no options, no desk, no switch, no chip). */
export function breadthSymbols(traded: string[]): string[] {
  return NIFTY50.filter((sym) => !traded.includes(sym));
}

export type BreadthFuture = { symbol: string; securityId: string; expiry: string };

/** Each symbol's nearest live stock future (expiry >= today) from master rows. Watch-only, never traded. */
export function breadthFuturesFromRows(rows: Col[], symbols: string[], today: string): Map<string, BreadthFuture> {
  const want = new Set(symbols);
  const best = new Map<string, BreadthFuture>();
  for (const col of rows) {
    if (col("SEM_EXM_EXCH_ID") !== "NSE" || col("SEM_INSTRUMENT_NAME") !== "FUTSTK") continue;
    // BAJAJ-AUTO and M&M: the symbol is everything before "-Mon2026-FUT", not the first "-" piece.
    const m = /^(.+)-[A-Za-z]{3}\d{4}-FUT$/.exec(col("SEM_TRADING_SYMBOL"));
    const sym = m?.[1] ?? "";
    if (!want.has(sym)) continue;
    const expiry = col("SEM_EXPIRY_DATE").slice(0, 10);
    const id = col("SEM_SMST_SECURITY_ID");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || expiry < today || !/^\d+$/.test(id)) continue;
    const cur = best.get(sym);
    if (!cur || expiry < cur.expiry) best.set(sym, { symbol: sym, securityId: id, expiry });
  }
  return best;
}

/** Cheap pre-filter for master lines: NSE stock futures of these symbols. */
export function futureLineFilter(symbols: string[]): (line: string) => boolean {
  const keys = symbols.map((sym) => `,${sym}-`);
  return (line) => line.startsWith("NSE,") && line.includes("FUTSTK") && keys.some((k) => line.includes(k));
}
