import assert from "node:assert/strict";
import test from "node:test";
import { appPnl, buildRow, buyCharges, groupSummary, realPnl, sellCharges, slotValue, strategyOf, summarize, type MinuteQuote, type TradeIn } from "./positions-math.ts";

const near = (a: number, b: number, eps = 0.005) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test("charges follow the stated rates", () => {
  // Buy of Rs 10,000: brokerage 20 + exchange 3.55 + SEBI 0.01 = 23.56; GST 4.2408; stamp 0.30.
  near(buyCharges(10_000), 23.56 + 0.18 * 23.56 + 0.3);
  // Sell of Rs 10,000: same 23.56 + GST, STT 15.
  near(sellCharges(10_000), 23.56 + 0.18 * 23.56 + 15);
  assert.equal(buyCharges(0), 0);
  assert.equal(sellCharges(-5), 0);
});

test("a small option round trip costs about Rs 50-100", () => {
  // 75 x Rs 38 = Rs 2,850 each way.
  const total = buyCharges(2850) + sellCharges(2850);
  assert.ok(total > 50 && total < 100, String(total));
  near(realPnl(38, 38, 75), -total);
});

test("app figure is gross minus Rs 60", () => {
  assert.equal(appPnl(38, 41, 75), 3 * 75 - 60);
  assert.equal(appPnl(38, 38, 75), -60);
});

test("slotValue looks 2 s ahead, then 5 s back, never further", () => {
  const slots: (number | null)[] = new Array(60).fill(null);
  slots[10] = 5;
  assert.equal(slotValue(slots, 10), 5);
  assert.equal(slotValue(slots, 8), 5);
  assert.equal(slotValue(slots, 7), null);
  assert.equal(slotValue(slots, 12), 5);
  assert.equal(slotValue(slots, 15), 5);
  assert.equal(slotValue(slots, 16), null);
  assert.equal(slotValue(null, 3), null);
});

const T0 = Date.UTC(2026, 11, 8, 4, 0, 0); // a minute boundary
function minute(t: number, over: Partial<MinuteQuote> = {}): MinuteQuote {
  const arr = (v: number) => new Array(60).fill(v) as (number | null)[];
  return { t, close: 40, px: arr(40), bid: arr(39.5), ask: arr(40.5), ...over };
}
const trade = (over: Partial<TradeIn> = {}): TradeIn => ({
  id: "a", symbol: "NIFTY", kind: "CE", strike: 25000, lots: 1, lot: 75, entryTs: T0 + 5000, exitTs: T0 + 120_000 + 7000, entry: 40, exit: 44, status: "closed", ...over,
});

test("closed trade: real figure buys at the ask and sells at the bid", () => {
  const out = minute(T0 + 120_000, { bid: new Array(60).fill(43.5) as (number | null)[] });
  const row = buildRow(trade(), (ts) => (ts < T0 + 60_000 ? minute(T0) : out), undefined);
  assert.equal(row.open, false);
  assert.equal(row.est, false);
  assert.equal(row.realEntry, 40.5);
  assert.equal(row.realExit, 43.5);
  assert.equal(row.app, 4 * 75 - 60);
  near(row.real!, realPnl(40.5, 43.5, 75));
  assert.ok(row.real! < row.app!);
});

test("no bid/ask recorded: falls back to LTP and is marked est.", () => {
  const bare = (t: number) => minute(t, { bid: null, ask: null });
  const row = buildRow(trade(), (ts) => bare(Math.floor(ts / 60_000) * 60_000), undefined);
  assert.equal(row.est, true);
  assert.equal(row.realEntry, 40);
  assert.equal(row.realExit, 44);
  near(row.real!, realPnl(40, 44, 75));
});

test("open position: marked at the bid, unrealized only, and a quote age", () => {
  const latest = minute(T0 + 300_000);
  latest.px![30] = 42;
  for (let i = 31; i < 60; i++) {
    latest.px![i] = null;
    latest.bid![i] = null;
    latest.ask![i] = null;
  }
  latest.bid![30] = 41.8;
  latest.ask![30] = 42.2;
  const row = buildRow(trade({ exit: null, exitTs: null, status: "open" }), (ts) => minute(Math.floor(ts / 60_000) * 60_000), latest);
  assert.equal(row.open, true);
  assert.equal(row.ltp, 42);
  assert.equal(row.bid, 41.8);
  assert.equal(row.ask, 42.2);
  assert.equal(row.quoteTs, T0 + 300_000 + 30_000);
  assert.equal(row.app, 2 * 75 - 60);
  near(row.real!, realPnl(40.5, 41.8, 75));
  const s = summarize([row]);
  assert.equal(s.open, 1);
  assert.equal(s.closed, 0);
  assert.equal(s.realizedApp, 0);
  assert.equal(s.unrealizedApp, row.app);
  assert.equal(s.totalReal, row.real);
});

test("open position with no price yet has no P&L and counts as zero", () => {
  const row = buildRow(trade({ exit: null, exitTs: null, status: "open" }), () => undefined, undefined);
  assert.equal(row.app, null);
  assert.equal(row.real, null);
  assert.equal(summarize([row]).totalApp, 0);
});

test("missing strategy is gate; groups and totals add up", () => {
  assert.equal(strategyOf(undefined), "gate");
  assert.equal(strategyOf(null), "gate");
  assert.equal(strategyOf("  "), "gate");
  assert.equal(strategyOf("cycle-speed"), "cycle-speed");
  const q = (ts: number) => minute(Math.floor(ts / 60_000) * 60_000);
  const win = buildRow(trade({ id: "w", exit: 46 }), q, undefined);
  const loss = buildRow(trade({ id: "l", symbol: "TCS", exit: 38, strategy: "cycle-speed" }), q, undefined);
  const rows = [win, loss];
  const total = summarize(rows);
  assert.equal(total.trades, 2);
  assert.equal(total.winsApp, 1);
  assert.equal(total.lossesApp, 1);
  near(total.totalApp, win.app! + loss.app!);
  near(total.totalReal, win.real! + loss.real!);
  const byStrategy = groupSummary(rows, (r) => r.strategy);
  assert.deepEqual(byStrategy.map((g) => g.key), ["cycle-speed", "gate"]);
  const bySymbol = groupSummary(rows, (r) => r.symbol);
  near(bySymbol.reduce((a, g) => a + g.summary.totalApp, 0), total.totalApp);
});

test("dte and day type pass through to the row, and group by day type (rows without one are left out of that breakdown)", async () => {
  const { buildRow, groupSummary } = await import("./positions-math.ts");
  const base = { symbol: "NIFTY", kind: "CE" as const, strike: 25850, lots: 1, lot: 65, entryTs: 1_000, exitTs: 2_000, entry: 10, exit: 12, status: "closed" };
  const a = buildRow({ ...base, id: "a", strategy: "cycle-speed", dte: 0, dayType: "expiry-day" }, () => undefined, undefined);
  const b = buildRow({ ...base, id: "b", strategy: "cycle-speed", dte: 5, dayType: "normal", exit: 9 }, () => undefined, undefined);
  const c = buildRow({ ...base, id: "c" }, () => undefined, undefined);
  assert.equal(a.dte, 0); assert.equal(a.dayType, "expiry-day");
  assert.equal(c.dte, null); assert.equal(c.dayType, null);
  const groups = groupSummary([a, b, c].filter((r) => r.dayType != null), (r) => r.dayType ?? "");
  assert.deepEqual(groups.map((g) => g.key), ["expiry-day", "normal"]);
  assert.ok(groups[0]!.summary.totalApp > 0 && groups[1]!.summary.totalApp < 0);
});
