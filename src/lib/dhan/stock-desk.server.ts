import { istDateKey } from "@/lib/market/hours";
import { readScripWhere } from "./nifty";
import { breadthFuturesFromRows, futureLineFilter, stockBooksFromRows, stockLineFilter, type BreadthFuture, type StockBook } from "./stock-desk";

/** One walk of Dhan's instrument master for every configured stock. No option-chain or chart calls. */
export async function loadStockBooks(symbols: string[]): Promise<Map<string, StockBook>> {
  if (!symbols.length) return new Map();
  const rows: ((name: string) => string)[] = [];
  await readScripWhere(stockLineFilter(symbols), (col, header) => {
    rows.push((name) => col[header.indexOf(name)] ?? "");
  });
  return stockBooksFromRows(rows, symbols, istDateKey());
}

/** One walk of the master for the breadth-only futures (futures rows only; a few hundred lines kept). */
export async function loadBreadthFutures(symbols: string[]): Promise<Map<string, BreadthFuture>> {
  if (!symbols.length) return new Map();
  const rows: ((name: string) => string)[] = [];
  await readScripWhere(futureLineFilter(symbols), (col, header) => {
    rows.push((name) => col[header.indexOf(name)] ?? "");
  });
  return breadthFuturesFromRows(rows, symbols, istDateKey());
}
