import assert from "node:assert/strict";
import test from "node:test";

// A database that cannot be reached: the recorder must still return at once and never throw.
process.env.DATABASE_URL = "postgres://nobody:nothing@127.0.0.1:1/none";
process.env.ARTHA_TICK_HISTORY = "1";
const store = await import("./tick-history.server.ts");

test("recordTick and observeOrders return immediately and never throw, even with the database down", async () => {
  const start = performance.now();
  for (let i = 0; i < 50_000; i++) store.recordTick("NIFTY", "7", "CE", 23100, Date.now() - 120_000 + i, 100 + (i % 7));
  store.observeOrders([{ orderId: "1", transactionType: "BUY", exchangeSegment: "NSE_FNO" }]);
  store.observeOrders("not a list");
  store.observeOrders(undefined);
  store.recordTick("NIFTY", "", "CE", 0, Number.NaN, Number.NaN);
  const ms = performance.now() - start;
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
  // A failed write is caught and the rows stay queued for the next try.
  await store.writeOnce();
  const status = store.historyStatus();
  assert.equal(status.written, 0);
  assert.ok(status.queued >= 1, "the closed minute is kept for a retry");
});

test("ARTHA_TICK_HISTORY=0 turns recording off", () => {
  process.env.ARTHA_TICK_HISTORY = "0";
  assert.equal(store.historyEnabled(), false);
  process.env.ARTHA_TICK_HISTORY = "1";
  assert.equal(store.historyEnabled(), true);
});

test.after(() => {
  // Let the test process exit: the writer timer is unref'd; close the pool if one opened.
  const ref = globalThis as { __arthaTickHistory?: { pool: { end: () => Promise<void> } | null; timer: ReturnType<typeof setInterval> | null } };
  if (ref.__arthaTickHistory?.timer) clearInterval(ref.__arthaTickHistory.timer);
  void ref.__arthaTickHistory?.pool?.end().catch(() => undefined);
});
