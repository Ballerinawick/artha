import { istDateKey } from "@/lib/market/hours";
import { readScripWhere } from "./nifty";
import { stockBooksFromRows, stockLineFilter, type StockBook } from "./stock-desk";

/** One walk of Dhan's instrument master for every configured stock. No option-chain or chart calls. */
export async function loadStockBooks(symbols: string[]): Promise<Map<string, StockBook>> {
  if (!symbols.length) return new Map();
  const rows: ((name: string) => string)[] = [];
  await readScripWhere(stockLineFilter(symbols), (col, header) => {
    rows.push((name) => col[header.indexOf(name)] ?? "");
  });
  return stockBooksFromRows(rows, symbols, istDateKey());
}
