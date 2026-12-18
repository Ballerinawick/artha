import assert from "node:assert/strict";
import test from "node:test";
import { changedFills, dhanTime, fillsFromOrders, megabytesPerDay, minuteColumns, MinuteRecorder, newWatchLegs, strikesAround, subscribeMessages } from "./tick-history.ts";

/** 1 Dec 2026 (Tuesday), IST hh:mm:ss -> epoch ms. */
function ist(h: number, m: number, s = 0, ms = 0): number {
  return Date.UTC(2026, 11, 1, h - 5, m - 30, s, ms);
}

test("recorder keeps the last price of each second and closes a minute on its next tick", () => {
  const rec = new MinuteRecorder();
  rec.add("BANKNIFTY", "51234", "CE", 64400, ist(10, 40, 0, 100), 300);
  rec.add("BANKNIFTY", "51234", "CE", 64400, ist(10, 40, 0, 900), 301); // same second: last wins
  rec.add("BANKNIFTY", "51234", "CE", 64400, ist(10, 40, 59, 500), 305.123);
  assert.equal(rec.queued(), 0);
  rec.add("BANKNIFTY", "51234", "CE", 64400, ist(10, 41, 2), 306);
  const [row] = rec.take(10);
  assert.ok(row);
  assert.equal(row.t, ist(10, 40));
  assert.equal(row.day, "2026-12-01");
  assert.equal(row.close, 305.12, "the close is the last print of the minute, like the desk's 1m bar");
  assert.equal(row.px.length, 60);
  assert.equal(row.px[0], 301);
  assert.equal(row.px[1], null);
  assert.equal(row.px[59], 305.12);
});

test("roll() closes a quiet contract's minute; a late print for a closed minute is ignored", () => {
  const rec = new MinuteRecorder();
  rec.add("NIFTY", "1", "PE", 23100, ist(9, 30, 10), 168.96);
  rec.roll(ist(9, 30, 50));
  assert.equal(rec.queued(), 0, "still forming");
  rec.roll(ist(9, 31, 1));
  assert.equal(rec.queued(), 1);
  rec.add("NIFTY", "1", "PE", 23100, ist(9, 32, 1), 170);
  rec.add("NIFTY", "1", "PE", 23100, ist(9, 31, 30), 999); // late: minute 09:31 never opened, 09:32 is open
  const unsaved = rec.unsaved();
  assert.equal(unsaved.length, 2);
  assert.equal(unsaved[1]!.close, 170, "the forming minute is visible to the live chart");
});

test("bad input never throws and never records", () => {
  const rec = new MinuteRecorder();
  rec.add("NIFTY", "", "CE", 0, ist(10, 0), 10);
  rec.add("NIFTY", "1", "CE", 0, Number.NaN, 10);
  rec.add("NIFTY", "1", "CE", 0, ist(10, 0), Number.NaN);
  rec.add("NIFTY", "1", "CE", 0, ist(10, 0), -3);
  rec.roll(ist(11, 0));
  assert.equal(rec.queued(), 0);
});

test("a database outage keeps at most maxQueue minutes and counts the dropped ones", () => {
  const rec = new MinuteRecorder(5);
  for (let i = 0; i < 8; i++) rec.add("NIFTY", "1", "CE", 0, ist(10, i, 5), 100 + i);
  rec.roll(ist(11, 0));
  assert.equal(rec.queued(), 5);
  assert.equal(rec.droppedCount(), 3);
  const rows = rec.take(5);
  rec.putBack(rows);
  assert.equal(rec.queued(), 5);
  assert.equal(rec.take(1)[0]!.close, 103, "oldest dropped first");
});

test("add() is cheap enough for the tick loop (200k ticks well under a second)", () => {
  const rec = new MinuteRecorder();
  const start = performance.now();
  for (let i = 0; i < 200_000; i++) rec.add("NIFTY", String(i % 14), "CE", 23100, ist(9, 15) + i * 100, 100 + (i % 50));
  const ms = performance.now() - start;
  assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`);
});

test("insert columns: px goes as a Postgres array literal with NULLs", () => {
  const rec = new MinuteRecorder();
  rec.add("NIFTY", "42", "FUT", 0, ist(10, 0, 1), 23110.5);
  rec.roll(ist(10, 1));
  const cols = minuteColumns(rec.take(1));
  assert.equal(cols[2]![0], 42);
  const px = String(cols[7]![0]);
  assert.ok(px.startsWith("{NULL,23110.5,NULL"));
  assert.equal(px.split(",").length, 60);
});

test("Dhan order times are IST; fills carry price and exchange time; desk tags are recognised", () => {
  assert.equal(dhanTime("2026-12-01 10:40:00"), ist(10, 40));
  assert.equal(dhanTime("NA"), null);
  assert.equal(dhanTime("0001-01-01 00:00:00"), null);
  const rows = fillsFromOrders([
    {
      orderId: "222261201357022",
      correlationId: "b0123456789abcdef01",
      transactionType: "BUY",
      exchangeSegment: "NSE_FNO",
      tradingSymbol: "BANKNIFTY-Dec2026-64400-CE",
      securityId: "51234",
      quantity: 30,
      filledQty: 30,
      averageTradedPrice: 308.4,
      orderStatus: "TRADED",
      createTime: "2026-12-01 10:40:01",
      updateTime: "2026-12-01 10:40:02",
      exchangeTime: "2026-12-01 10:40:02",
    },
    { orderId: "9", transactionType: "BUY", exchangeSegment: "NSE_EQ", tradingSymbol: "INFY" },
    { orderId: "10", transactionType: "SELL", exchangeSegment: "NSE_FNO", tradingSymbol: "NIFTY-X", orderStatus: "PENDING", filledQty: 0, createTime: "2026-12-01 10:41:00" },
    null,
    "junk",
  ]);
  assert.equal(rows.length, 2);
  const buy = rows[0]!;
  assert.equal(buy.symbol, "BANKNIFTY");
  assert.equal(buy.desk, true);
  assert.equal(buy.avgPrice, 308.4);
  assert.equal(buy.fillTs, ist(10, 40, 2));
  assert.equal(buy.day, "2026-12-01");
  assert.equal(rows[1]!.avgPrice, null);
  assert.equal(rows[1]!.fillTs, null);
  assert.equal(rows[1]!.desk, false);
});

test("only changed orders are written again (the desk reads the list every 5 s)", () => {
  const seen = new Map<string, string>();
  const order = { orderId: "1", transactionType: "BUY", exchangeSegment: "NSE_FNO", orderStatus: "PENDING", filledQty: 0 };
  assert.equal(changedFills(fillsFromOrders([order]), seen).length, 1);
  assert.equal(changedFills(fillsFromOrders([order]), seen).length, 0);
  assert.equal(changedFills(fillsFromOrders([{ ...order, orderStatus: "TRADED", filledQty: 30, averageTradedPrice: 10 }]), seen).length, 1);
});

test("size: NIFTY + BANKNIFTY desk legs (2 x 7) stay around 2-3 MB a day", () => {
  const mb = megabytesPerDay(14);
  assert.ok(mb > 1.5 && mb < 3, `${mb.toFixed(2)} MB`);
});

// ---------- neighbour strikes for the chart ----------

const CHAIN = [64100, 64200, 64300, 64400, 64500, 64600, 64700, 64800].map((strike) => ({ strike, ce: `${strike}1`, pe: `${strike}2` }));

test("strikesAround: the strike nearest the future plus one either side", () => {
  assert.deepEqual(strikesAround(CHAIN, 64449).map((r) => r.strike), [64300, 64400, 64500]);
  assert.deepEqual(strikesAround(CHAIN, 64560).map((r) => r.strike), [64500, 64600, 64700]);
  assert.deepEqual(strikesAround(CHAIN, 60000).map((r) => r.strike), [64100, 64200], "edge of the chain");
  assert.deepEqual(strikesAround(CHAIN, 0), []);
  assert.deepEqual(strikesAround([], 64400), []);
});

test("newWatchLegs: only what the desk and the watch list lack, never past the cap", () => {
  const desk = new Set(["FUT1", "643001", "643002", "644001", "644002", "645001", "645002"]);
  assert.deepEqual(newWatchLegs(CHAIN, 64410, desk, new Set(), 30), [], "at the session's ATM the desk already has ATM±1");
  const moved = newWatchLegs(CHAIN, 64590, desk, new Set(), 30);
  assert.deepEqual(moved, [
    { securityId: "646001", kind: "CE", strike: 64600 },
    { securityId: "646002", kind: "PE", strike: 64600 },
    { securityId: "647001", kind: "CE", strike: 64700 },
    { securityId: "647002", kind: "PE", strike: 64700 },
  ]);
  const watched = new Set(moved.map((leg) => leg.securityId));
  assert.deepEqual(newWatchLegs(CHAIN, 64590, desk, watched, 30), [], "nothing twice");
  assert.equal(newWatchLegs(CHAIN, 64590, desk, new Set(), 3).length, 3);
  assert.equal(newWatchLegs(CHAIN, 64590, desk, new Set(["a", "b", "c"]), 3).length, 0);
  assert.deepEqual(newWatchLegs([{ strike: 64600, ce: "bad id", pe: "646002" }], 64600, desk, new Set(), 30).map((l) => l.securityId), ["646002"]);
});

test("subscribeMessages: Dhan's 100-per-message limit, NSE_FNO, RequestCode 21", () => {
  const ids = Array.from({ length: 230 }, (_, i) => String(1000 + i));
  const msgs = subscribeMessages(ids).map((m) => JSON.parse(m));
  assert.deepEqual(msgs.map((m) => m.InstrumentCount), [100, 100, 30]);
  assert.equal(msgs[0].RequestCode, 21);
  assert.deepEqual(msgs[2].InstrumentList[29], { ExchangeSegment: "NSE_FNO", SecurityId: "1229" });
  assert.deepEqual(subscribeMessages([]), []);
});

test("recorder carries the watch flag; desk rows default to watch=false", () => {
  const rec = new MinuteRecorder();
  rec.add("NIFTY", "1", "CE", 23100, ist(10, 0, 5), 100);
  rec.add("NIFTY", "2", "PE", 23200, ist(10, 0, 5), 90, 0, 0, true);
  rec.roll(ist(10, 2));
  const rows = rec.take(10);
  assert.deepEqual(rows.map((r) => [r.securityId, r.watch]), [["1", false], ["2", true]]);
  const cols = minuteColumns(rows);
  assert.equal(cols.length, 12); // + bid, ask (ten1) + vol
  assert.deepEqual(cols[8], [false, true]);
});

test("recorder keeps best bid/ask per second next to the price; no quote -> null (older rows have none)", () => {
  const rec = new MinuteRecorder();
  rec.add("NIFTY", "7", "CE", 26000, ist(11, 0, 1), 100, 99.9, 100.1);
  rec.add("NIFTY", "7", "CE", 26000, ist(11, 0, 1, 500), 100.05, 99.95, 100.15); // same second: last wins
  rec.add("NIFTY", "7", "CE", 26000, ist(11, 0, 3), 100.2, 101, 100); // crossed book: price kept, quote ignored
  rec.add("NIFTY", "8", "PE", 26000, ist(11, 0, 2), 90); // no depth at all
  rec.roll(ist(11, 1));
  const rows = rec.take(10);
  const ce = rows.find((row) => row.securityId === "7")!;
  assert.equal(ce.bid![1], 99.95);
  assert.equal(ce.ask![1], 100.15);
  assert.equal(ce.bid![3], null);
  assert.equal(ce.px[3], 100.2);
  const pe = rows.find((row) => row.securityId === "8")!;
  assert.equal(pe.bid, null);
  const cols = minuteColumns(rows);
  assert.equal(cols.length, 12);
  assert.ok(String(cols[9]![rows.indexOf(ce)]).startsWith("{NULL,99.95,NULL"));
  assert.equal(cols[10]![rows.indexOf(pe)], null);
  assert.equal(cols[11]![rows.indexOf(pe)], null);
});

test("recorder stores per-second volume deltas from cumulative Dhan volume", () => {
  const rec = new MinuteRecorder();
  rec.add("NIFTY", "7", "CE", 26000, ist(11, 2, 1), 100, 99.9, 100.1, false, 5000);
  rec.add("NIFTY", "7", "CE", 26000, ist(11, 2, 2), 101, 100.9, 101.1, false, 5450);
  rec.add("NIFTY", "7", "CE", 26000, ist(11, 2, 2, 600), 101.2, 101.1, 101.3, false, 5700);
  rec.roll(ist(11, 3));
  const rows = rec.take(10);
  assert.equal(rows[0]!.vol![1], null); // first tick seeds baseline
  assert.equal(rows[0]!.vol![2], 700); // 450 + 250 in second 2
});
