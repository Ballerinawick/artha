import { test } from "node:test";
import assert from "node:assert/strict";
import { statutory } from "./cycle-speed.ts";
import { v5Days, v5Total, v5Trades, type V5Row } from "./v5-pnl.ts";

const row = (o: Partial<V5Row> & { id: string; day: string; entryTs: number }): V5Row => ({
  symbol: "NIFTY", kind: "CE", strike: 26000, exitTs: null, entry: 100, exit: null, entryFill: null, exitFill: null, status: "open", exitWhy: null, exitPoint: null,
  lot: 65, lots: 1, costReal: null, pnlReal: null, ...o,
});

test("v5 P&L: gross from the fills, charges from the stored real cost (or the same model), net = gross − charges, cumulative in time order", () => {
  const rows = [
    row({ id: "b", day: "2026-12-14", entryTs: 2000, exitTs: 3000, status: "closed", entry: 90, exit: 80, entryFill: 90.1, exitFill: 79.9, exitPoint: "2", costReal: 70 }),
    row({ id: "a", day: "2026-12-14", entryTs: 1000, exitTs: 1500, status: "closed", entry: 100, exit: 110, entryFill: 100.1, exitFill: 109.9, exitPoint: "2" }),
    row({ id: "c", day: "2026-12-15", entryTs: 100, status: "open" }),
  ];
  const t = v5Trades(rows);
  assert.deepEqual(t.map((x) => x.id), ["a", "b", "c"]);
  const a = t[0]!, b = t[1]!, c = t[2]!;
  assert.equal(a.qty, 65);
  assert.ok(Math.abs(a.gross! - (109.9 - 100.1) * 65) < 1e-9);
  assert.ok(Math.abs(a.charges! - statutory(100.1 * 65, 109.9 * 65)) < 1e-9);
  assert.ok(Math.abs(a.net! - (a.gross! - a.charges!)) < 1e-9);
  assert.equal(b.charges, 70);
  assert.ok(Math.abs(b.net! - ((79.9 - 90.1) * 65 - 70)) < 1e-9);
  assert.ok(Math.abs(b.cum! - (a.net! + b.net!)) < 1e-9);
  assert.ok(c.open && c.net === null && c.cum === null);
});

test("v5 P&L: per-day totals count closed trades only, wins are net > 0, and the day cumulative runs oldest to newest", () => {
  const rows = [
    row({ id: "1", day: "2026-12-11", entryTs: 1, exitTs: 2, status: "closed", entryFill: 100, exitFill: 120, costReal: 50 }), // +1300 − 50
    row({ id: "2", day: "2026-12-11", entryTs: 3, exitTs: 4, status: "closed", entryFill: 100, exitFill: 99, costReal: 50 }), // −65 − 50
    row({ id: "3", day: "2026-12-14", entryTs: 5, exitTs: 6, status: "closed", entryFill: 100, exitFill: 90, costReal: 50 }), // −650 − 50
    row({ id: "4", day: "2026-12-14", entryTs: 7, status: "open" }),
  ];
  const days = v5Days(v5Trades(rows));
  assert.deepEqual(days.map((d) => [d.day, d.trades, d.wins, d.open]), [["2026-12-11", 2, 1, 0], ["2026-12-14", 1, 0, 1]]);
  assert.ok(Math.abs(days[0]!.net - (1300 - 50 - 65 - 50)) < 1e-9);
  assert.ok(Math.abs(days[1]!.cum - (days[0]!.net + days[1]!.net)) < 1e-9);
  const tot = v5Total(v5Trades(rows));
  assert.equal(tot.trades, 3);
  assert.equal(tot.open, 1);
  assert.ok(Math.abs(tot.net - days[1]!.cum) < 1e-9);
  assert.ok(Math.abs(tot.gross - tot.charges - tot.net) < 1e-9);
});
