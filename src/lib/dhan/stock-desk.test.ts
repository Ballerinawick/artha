import assert from "node:assert/strict";
import test from "node:test";
import { breadthFuturesFromRows, breadthSymbols, DEFAULT_STOCKS, futureLineFilter, NIFTY50, stockBooksFromRows, stockLineFilter, stockList, stockOrdersAllowed } from "./stock-desk.ts";
import { feedMessages } from "./tick-history.ts";

const HEADER =
  "SEM_EXM_EXCH_ID,SEM_SEGMENT,SEM_SMST_SECURITY_ID,SEM_INSTRUMENT_NAME,SEM_EXPIRY_CODE,SEM_TRADING_SYMBOL,SEM_LOT_UNITS,SEM_CUSTOM_SYMBOL,SEM_EXPIRY_DATE,SEM_STRIKE_PRICE,SEM_OPTION_TYPE,SEM_TICK_SIZE,SEM_EXPIRY_FLAG,SEM_EXCH_INSTRUMENT_TYPE,SEM_SERIES,SM_SYMBOL_NAME".split(",");
const LINES = [
  "NSE,D,59097,FUTSTK,0,RELIANCE-Dec2026-FUT,500.0,RELIANCE DEC FUT,2026-12-29 14:30:00,-0.01000,XX,10.0000,M,FUT,,",
  "NSE,D,55121,FUTSTK,0,RELIANCE-Jan2027-FUT,500.0,RELIANCE JAN FUT,2027-01-25 14:30:00,-0.01000,XX,10.0000,M,FUT,,",
  "NSE,D,132599,OPTSTK,0,RELIANCE-Dec2026-1300-CE,500.0,RELIANCE 29 DEC 1300 CALL,2026-12-29 14:30:00,1300.00000,CE,5.0000,M,OP,,",
  "NSE,D,132600,OPTSTK,0,RELIANCE-Dec2026-1300-PE,500.0,RELIANCE 29 DEC 1300 PUT,2026-12-29 14:30:00,1300.00000,PE,5.0000,M,OP,,",
  "NSE,D,132601,OPTSTK,0,RELIANCE-Dec2026-1320-CE,500.0,RELIANCE 29 DEC 1320 CALL,2026-12-29 14:30:00,1320.00000,CE,5.0000,M,OP,,",
  "NSE,D,132602,OPTSTK,0,RELIANCE-Dec2026-1320-PE,500.0,RELIANCE 29 DEC 1320 PUT,2026-12-29 14:30:00,1320.00000,PE,5.0000,M,OP,,",
  "NSE,D,132603,OPTSTK,0,RELIANCE-Dec2026-1340-CE,500.0,RELIANCE 29 DEC 1340 CALL,2026-12-29 14:30:00,1340.00000,CE,5.0000,M,OP,,", // no PE: skipped
  "NSE,D,140001,OPTSTK,0,RELIANCE-Jan2027-1300-CE,500.0,RELIANCE 25 JAN 1300 CALL,2027-01-25 14:30:00,1300.00000,CE,5.0000,M,OP,,",
  "NSE,D,140002,OPTSTK,0,RELIANCE-Jan2027-1300-PE,500.0,RELIANCE 25 JAN 1300 PUT,2027-01-25 14:30:00,1300.00000,PE,5.0000,M,OP,,",
  "NSE,D,120001,OPTSTK,0,RELIANCE-Nov2026-1300-CE,500.0,RELIANCE 24 NOV 1300 CALL,2026-11-24 14:30:00,1300.00000,CE,5.0000,M,OP,,", // expired
  "BSE,D,9,OPTSTK,0,RELIANCE-Dec2026-1300-CE,500.0,X,2026-12-29 14:30:00,1300.00000,CE,5.0000,M,OP,,", // BSE
  "NSE,D,77,FUTSTK,0,SBIN-Dec2026-FUT,750.0,SBIN DEC FUT,2026-12-29 14:30:00,-0.01000,XX,10.0000,M,FUT,,",
  "NSE,D,78,OPTSTK,0,SBIN-Dec2026-800-CE,750.0,SBIN,2026-12-29 14:30:00,800.00000,CE,5.0000,M,OP,,",
  "NSE,D,79,OPTSTK,0,SBIN-Dec2026-800-PE,750.0,SBIN,2026-12-29 14:30:00,800.00000,PE,5.0000,M,OP,,",
  "NSE,D,80,OPTSTK,0,SBINX-Dec2026-800-PE,750.0,SBINX,2026-12-29 14:30:00,800.00000,PE,5.0000,M,OP,,", // other name
];
const rows = (lines: string[]) => lines.map((line) => { const col = line.split(","); return (name: string) => col[HEADER.indexOf(name)] ?? ""; });

test("stockList: default ten, env list cleaned, 'off' turns it off", () => {
  assert.deepEqual(stockList({}), ["RELIANCE", "HDFCBANK", "ICICIBANK", "INFY", "SBIN", "TCS", "AXISBANK", "BHARTIARTL", "LT", "KOTAKBANK"]);
  assert.deepEqual(DEFAULT_STOCKS, ["RELIANCE", "HDFCBANK", "ICICIBANK", "INFY", "SBIN", "TCS", "AXISBANK", "BHARTIARTL", "LT", "KOTAKBANK"]);
  assert.deepEqual(stockList({ ARTHA_STOCKS: "a,b,c,d,e,f,g,h,i,j,k,l" }).length, 10, "at most ten");
  assert.deepEqual(stockList({ ARTHA_STOCKS: " tcs, infy ,INFY,bad sym,NIFTY,M&M" }), ["TCS", "INFY", "M&M"]);
  assert.deepEqual(stockList({ ARTHA_STOCKS: "off" }), []);
  assert.deepEqual(stockList({ ARTHA_STOCKS: "0" }), []);
});

test("stock orders: only with ARTHA_LIVE=1 AND that stock's /settings switch ON", () => {
  const on = new Map([["TCS", { symbol: "TCS", live: true, lots: 1 }]]);
  for (const sym of DEFAULT_STOCKS) {
    assert.equal(stockOrdersAllowed(sym, new Map(), { ARTHA_LIVE: "1" }), false, `${sym}: default settings are OFF`);
    assert.equal(stockOrdersAllowed(sym, on, {}), false, `${sym}: ARTHA_LIVE off`);
    assert.equal(stockOrdersAllowed(sym, on, { ARTHA_LIVE: "1", ARTHA_LIVE_STOCKS: "1" }), sym === "TCS");
  }
});

test("instrument master: nearest live monthly expiry, CE+PE strikes, lot, same-month future", () => {
  const books = stockBooksFromRows(rows(LINES), ["RELIANCE", "SBIN", "INFY"], "2026-12-01");
  const rel = books.get("RELIANCE")!;
  assert.equal(rel.expiry, "2026-12-29");
  assert.equal(rel.lot, 500);
  assert.deepEqual(rel.future, { securityId: "59097", expiry: "2026-12-29" });
  assert.deepEqual(rel.chain, [{ strike: 1300, ce: "132599", pe: "132600" }, { strike: 1320, ce: "132601", pe: "132602" }]);
  assert.equal(books.get("SBIN")!.lot, 750);
  assert.deepEqual(books.get("SBIN")!.chain, [{ strike: 800, ce: "78", pe: "79" }]);
  assert.equal(books.has("INFY"), false, "no rows: no book (the desk logs and runs without it)");
  // After the December expiry, January is picked.
  assert.equal(stockBooksFromRows(rows(LINES), ["RELIANCE"], "2026-12-30").get("RELIANCE")!.expiry, "2027-01-25");
});

test("line filter keeps only NSE stock futures/options of the listed names", () => {
  const keep = stockLineFilter(["RELIANCE", "SBIN"]);
  assert.equal(LINES.filter(keep).length, 13);
  assert.equal(keep("NSE,D,1,OPTIDX,0,NIFTY-Dec2026-24000-CE,65,..."), false);
});

test("NIFTY50 is the 50 official constituents and holds every default desk stock", () => {
  assert.equal(NIFTY50.length, 50);
  assert.equal(new Set(NIFTY50).size, 50);
  for (const sym of DEFAULT_STOCKS) assert.ok(NIFTY50.includes(sym), sym);
  const watch = breadthSymbols(DEFAULT_STOCKS);
  assert.equal(watch.length, 40);
  assert.ok(watch.includes("BAJAJ-AUTO") && watch.includes("M&M") && !watch.includes("SBIN"));
});

test("breadth futures: nearest live NSE future per symbol, hyphen and ampersand symbols parsed whole", () => {
  const lines = [
    "NSE,D,58910,FUTSTK,0,BAJAJ-AUTO-Dec2026-FUT,75.0,BAJAJ-AUTO DEC FUT,2026-12-29 14:30:00,-0.01000,XX,10.0000,M,FUT,,",
    "NSE,D,60910,FUTSTK,0,BAJAJ-AUTO-Jan2027-FUT,75.0,BAJAJ-AUTO JAN FUT,2027-01-25 14:30:00,-0.01000,XX,10.0000,M,FUT,,",
    "NSE,D,59030,FUTSTK,0,M&M-Dec2026-FUT,200.0,M&M DEC FUT,2026-12-29 14:30:00,-0.01000,XX,10.0000,M,FUT,,",
    "NSE,D,50001,FUTSTK,0,ITC-Nov2026-FUT,1600.0,ITC NOV FUT,2026-11-24 14:30:00,-0.01000,XX,10.0000,M,FUT,,", // expired
    "NSE,D,59005,FUTSTK,0,ITC-Dec2026-FUT,1600.0,ITC DEC FUT,2026-12-29 14:30:00,-0.01000,XX,10.0000,M,FUT,,",
    "NSE,D,70001,OPTSTK,0,ITC-Dec2026-400-CE,1600.0,ITC,2026-12-29 14:30:00,400.00000,CE,5.0000,M,OP,,", // option: ignored
    "NSE,D,58911,FUTSTK,0,BAJAJFINSV-Dec2026-FUT,250.0,X,2026-12-29 14:30:00,-0.01000,XX,10.0000,M,FUT,,", // not asked for
    "BSE,D,9,FUTSTK,0,ITC-Dec2026-FUT,1600.0,X,2026-12-29 14:30:00,-0.01000,XX,10.0000,M,FUT,,", // BSE
  ];
  const keep = futureLineFilter(["BAJAJ-AUTO", "M&M", "ITC"]);
  const kept = lines.filter(keep);
  assert.equal(kept.length, 5); // the option, BAJAJFINSV and the BSE row are dropped by the cheap filter
  const out = breadthFuturesFromRows(rows(lines), ["BAJAJ-AUTO", "M&M", "ITC", "TITAN"], "2026-12-04");
  assert.deepEqual(out.get("BAJAJ-AUTO"), { symbol: "BAJAJ-AUTO", securityId: "58910", expiry: "2026-12-29" });
  assert.deepEqual(out.get("M&M"), { symbol: "M&M", securityId: "59030", expiry: "2026-12-29" });
  assert.deepEqual(out.get("ITC"), { symbol: "ITC", securityId: "59005", expiry: "2026-12-29" });
  assert.equal(out.has("TITAN"), false);
  assert.equal(out.has("BAJAJFINSV"), false);
});

test("desk legs plus 40 breadth futures still go out at most 100 instruments per subscribe message", () => {
  // index + NIFTY future + up to 40 option legs, 10 stocks x (future + up to 40 legs), 40 breadth futures
  const n = 1 + 41 + 10 * 41 + 40;
  const list = Array.from({ length: n }, (_, i) => ({ ExchangeSegment: i ? "NSE_FNO" : "IDX_I", SecurityId: String(i + 1) }));
  const messages = feedMessages(list).map((m) => JSON.parse(m));
  assert.equal(messages.length, Math.ceil(n / 100));
  for (const m of messages) assert.ok(m.InstrumentCount <= 100 && m.InstrumentList.length === m.InstrumentCount);
  assert.equal(messages.reduce((a, m) => a + m.InstrumentCount, 0), n);
});
