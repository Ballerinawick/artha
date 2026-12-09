import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRow, QUOTE_LOOKBACK_MS, type MinuteQuote } from "./positions-math.ts";

const M = 60_000;
const T = Date.UTC(2026, 11, 9, 6, 0);
const slots = (at: number, v: number) => Array.from({ length: 60 }, (_, i) => (i === at ? v : null));

test("a thin stock option's bid/ask sits on its last print: use the newest one up to 3 minutes back, not LTP", () => {
  // last print (with its quote) 40 s into the minute before the entry minute; nothing in the entry minute near the entry second
  const minutes = new Map<number, MinuteQuote>([
    [T - M, { t: T - M, px: slots(40, 75), bid: slots(40, 74.6), ask: slots(40, 75.2) }],
    [T, { t: T, px: slots(2, 75.1), bid: slots(2, 74.7), ask: slots(2, 75.3) }],
  ]);
  const at = (ts: number) => minutes.get(Math.floor(ts / M) * M);
  const trade = { id: "x", symbol: "TCS", strategy: "cycle-speed", kind: "CE", strike: 2700, securityId: "1", lot: 225, lots: 1, entryTs: T + 30_000, entry: 75.1, exitTs: T + 50_000, exit: 76, status: "closed" } as never;
  const row = buildRow(trade, at, undefined);
  assert.equal(row.est, false);
  assert.equal(row.realEntry, 75.3); // the entry minute's earlier slot (second 2)
  assert.equal(row.realExit, 74.7);
  const far = (ts: number) => (Math.floor(ts / M) * M === T - 5 * M ? { t: T - 5 * M, bid: slots(10, 70), ask: slots(10, 71) } : undefined);
  assert.equal(buildRow({ ...(trade as object), entryTs: T + 30_000, exitTs: T + 50_000 } as never, far, undefined).est, true, "older than the lookback: still est.");
  assert.equal(QUOTE_LOOKBACK_MS, 3 * M);
  const prevOnly = (ts: number) => (Math.floor(ts / M) * M === T - M ? minutes.get(T - M) : undefined);
  assert.equal(buildRow(trade, prevOnly, undefined).realEntry, 75.2, "previous minute's last print");
});
