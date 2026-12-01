import assert from "node:assert/strict";
import test from "node:test";
import { changedFills, dhanTime, fillsFromOrders, megabytesPerDay, minuteColumns, MinuteRecorder } from "./tick-history.ts";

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
