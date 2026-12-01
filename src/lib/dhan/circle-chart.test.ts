import assert from "node:assert/strict";
import test from "node:test";
import { checkTrades, circlesOf, clock, priceAt, replayDay, type LiveFill, type PaperTrade, type TapeLeg } from "./circle-chart.ts";
import { DEFAULT_TUNE, type CrossTune } from "./cross-math.ts";

/** 1 Dec 2026 (Tuesday), IST hh:mm:ss -> epoch ms. */
function ist(h: number, m: number, s = 0): number {
  return Date.UTC(2026, 11, 1, h - 5, m - 30, s);
}

/** Minute closes from 09:15 to `end`, each value held until the next change point [h, m, value]. */
function series(points: [number, number, number][], end = ist(11, 30)): { t: number; close: number }[] {
  const out: { t: number; close: number }[] = [];
  let value = points[0]![2];
  let k = 0;
  for (let t = ist(9, 15); t <= end; t += 60_000) {
    while (k < points.length && ist(points[k]![0], points[k]![1]) <= t) value = points[k++]![2];
    out.push({ t, close: value });
  }
  return out;
}

function leg(securityId: string, kind: "CE" | "PE" | "FUT", strike: number, minutes: { t: number; close: number }[]): TapeLeg {
  return { securityId, kind, strike, minutes };
}

/** The BANKNIFTY 64400 day the user asked about: circle at the 10:39 close, CE confirmed at 10:40,
 *  peak at 10:42, turned exit at 10:44; later a weak circle that never reaches the gap. */
function bankDay(): TapeLeg[] {
  const ce = series([
    [9, 15, 300], [10, 38, 305.2], [10, 39, 308], [10, 40, 312], [10, 41, 316], [10, 42, 315.5], [10, 43, 314],
    [10, 50, 305], [10, 55, 304.6], [10, 56, 304.5], [10, 57, 304.4],
  ]);
  const pe = series([
    [9, 15, 310], [10, 38, 304.7], [10, 39, 305], [10, 40, 302], [10, 41, 300], [10, 42, 300.5], [10, 43, 301],
    [10, 50, 304.5], [10, 55, 304.9], [10, 56, 305], [10, 57, 305.1],
  ]);
  const flatLeg = (v: number) => series([[9, 15, v]]);
  return [
    leg("FUT", "FUT", 0, flatLeg(64410)),
    leg("ce400", "CE", 64400, ce),
    leg("pe400", "PE", 64400, pe),
    leg("ce300", "CE", 64300, flatLeg(360)),
    leg("pe300", "PE", 64300, flatLeg(260)),
    leg("ce500", "CE", 64500, flatLeg(250)),
    leg("pe500", "PE", 64500, flatLeg(360)),
  ];
}

test("replay = the desk's reduceAtm: one CE trade 10:40:00 -> 10:44:00 on the 10:39 circle", () => {
  const legs = bankDay();
  const { book, steps } = replayDay(legs, { lot: 30, expiry: "2026-12-29", tune: DEFAULT_TUNE });
  assert.equal(steps[0]!.strike, 64400, "ATM from the future price, like the desk");
  assert.equal(book.trades.length, 1);
  const trade = book.trades[0]!;
  assert.equal(trade.buy.type, "CE");
  assert.equal(clock(trade.entryTs), "10:40:00");
  assert.equal(trade.buy.entry, 308);
  assert.equal(clock(trade.exitTs!), "10:44:00");
  assert.equal(trade.exitWhy, "turned");
  assert.equal(trade.buy.exit, 314);
});

test("circles: the entered circle is linked to the trade; the late weak circle is marked, not bought", () => {
  const legs = bankDay();
  const { book, steps } = replayDay(legs, { lot: 30, expiry: "2026-12-29", tune: DEFAULT_TUNE });
  const circles = circlesOf(legs, steps, DEFAULT_TUNE, book.trades);
  const first = circles[0]!;
  assert.equal(clock(first.crossT), "10:39:00");
  assert.equal(first.side, "CE");
  assert.equal(first.status, "entered");
  assert.equal(clock(first.confirmT!), "10:40:00");
  assert.equal(first.tradeId, book.trades[0]!.id);
  assert.ok(first.t > ist(10, 38) && first.t < ist(10, 39), "drawn where the close lines meet");
  const later = circles.filter((circle) => circle.crossT > ist(10, 45));
  assert.ok(later.length >= 1);
  assert.ok(later.every((circle) => circle.status !== "entered"));
  assert.equal(later[0]!.status, "weak");
});

/** Seeded random walk (small steps, many crosses) for a property test. */
function randomDay(seed: number): TapeLeg[] {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const ce: { t: number; close: number }[] = [];
  const pe: { t: number; close: number }[] = [];
  let c = 200;
  let p = 200;
  for (let t = ist(9, 15); t <= ist(15, 29); t += 60_000) {
    const drift = (rnd() - 0.5) * 6;
    c = Math.max(20, c + drift + (rnd() - 0.5) * 2);
    p = Math.max(20, p - drift + (rnd() - 0.5) * 2);
    ce.push({ t, close: Math.round(c * 20) / 20 });
    pe.push({ t, close: Math.round(p * 20) / 20 });
  }
  const fut = ce.map((row) => ({ t: row.t, close: 23110 }));
  return [leg("F", "FUT", 0, fut), leg("C", "CE", 23100, ce), leg("P", "PE", 23100, pe)];
}

for (const tune of [DEFAULT_TUNE, { ...DEFAULT_TUNE, confirmBars: 2, maxWaitBars: 3 } satisfies CrossTune]) {
  test(`chart circles agree with the desk's trades on random days (confirmBars ${tune.confirmBars})`, () => {
    let trades = 0;
    for (let seed = 1; seed <= 25; seed++) {
      const legs = randomDay(seed);
      const { book, steps } = replayDay(legs, { lot: 75, expiry: "2026-12-29", tune });
      const circles = circlesOf(legs, steps, tune, book.trades);
      for (const trade of book.trades) {
        if (trade.exitWhy === "flat" && trade.entryTs >= ist(15, 20)) continue;
        trades += 1;
        const circle = circles.find((row) => row.tradeId === trade.id);
        assert.ok(circle, `seed ${seed}: trade ${clock(trade.entryTs)} has no entered circle`);
        assert.equal(circle.confirmT, trade.entryTs);
        assert.equal(circle.side, trade.buy.type);
      }
      for (const circle of circles.filter((row) => row.status === "entered")) {
        assert.ok(book.trades.some((trade) => trade.id === circle.tradeId), `seed ${seed}: circle ${clock(circle.crossT)} marked entered without a trade`);
      }
      // One trade per circle at most, and never two open at once.
      const sorted = [...book.trades].sort((a, b) => a.entryTs - b.entryTs);
      for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i]!.entryTs >= (sorted[i - 1]!.exitTs ?? Infinity));
    }
    assert.ok(trades > 20, `only ${trades} trades in the property test`);
  });
}

test("replay respects 'until' (live view of today) and an open trade is squared at 15:20", () => {
  const legs = bankDay();
  const early = replayDay(legs, { lot: 30, expiry: "x", tune: DEFAULT_TUNE, until: ist(10, 42) });
  assert.equal(early.book.trades[0]!.status, "open");
  // Open a trade late and run past 15:20: it is closed "flat" at 15:20.
  const ce = series([[9, 15, 300], [15, 10, 305.5], [15, 11, 309], [15, 12, 310]], ist(15, 29));
  const pe = series([[9, 15, 310], [15, 10, 304.6], [15, 11, 303], [15, 12, 302.5]], ist(15, 29));
  const late = replayDay([leg("F", "FUT", 0, series([[9, 15, 64410]], ist(15, 29))), leg("c", "CE", 64400, ce), leg("p", "PE", 64400, pe)], { lot: 30, expiry: "x", tune: DEFAULT_TUNE });
  const trade = late.book.trades[0]!;
  assert.equal(trade.exitWhy, "flat");
  assert.equal(clock(trade.exitTs!), "15:20:00", "reduceAtm squares it at the 15:20 close, as on the desk");
});

test("priceAt reads 1 s slots, falling back to the previous close", () => {
  const px = new Array<number | null>(60).fill(null);
  px[3] = 101;
  px[10] = 102;
  const l = leg("x", "FUT", 0, [{ t: ist(10, 0), close: 100 }, { t: ist(10, 1), close: 102.5, px } as never]);
  assert.equal(priceAt(l, ist(10, 1, 1)), 100);
  assert.equal(priceAt(l, ist(10, 1, 5)), 101);
  assert.equal(priceAt(l, ist(10, 1, 30)), 102);
  assert.equal(priceAt(l, ist(9, 59)), null);
});

test("validation: Dhan fills next to the paper are ok, far ones are late, missing ones are flagged", () => {
  const legs = bankDay();
  const { book, steps } = replayDay(legs, { lot: 30, expiry: "x", tune: DEFAULT_TUNE });
  const circles = circlesOf(legs, steps, DEFAULT_TUNE, book.trades);
  const t = book.trades[0]!;
  const paper: PaperTrade = {
    id: t.id, kind: "CE", strike: 64400, securityId: "ce400", entryTs: t.entryTs, exitTs: t.exitTs!, entry: 308, exit: 314,
    status: "closed", exitWhy: "turned", buyOrderId: "222261201357022", sellOrderId: null,
  };
  const fill = (orderId: string, side: "BUY" | "SELL", at: number, price: number): LiveFill => ({
    orderId, side, securityId: "ce400", tradeId: null, qty: 30, filledQty: 30, avgPrice: price, status: "TRADED", placedTs: at - 1000, fillTs: at, seenTs: null,
  });
  const ok = checkTrades([paper], circles, book.trades, [fill("222261201357022", "BUY", ist(10, 40, 2), 308.5), fill("s1", "SELL", ist(10, 44, 3), 313.6)]);
  assert.equal(ok[0]!.verdict, "ok");
  assert.equal(ok[0]!.buyLagS, 2);
  assert.equal(ok[0]!.sellLagS, 3);
  assert.ok(Math.abs(ok[0]!.buySlip! - 0.5) < 1e-9);
  assert.ok(ok[0]!.circle && ok[0]!.replayed);
  const late = checkTrades([paper], circles, book.trades, [fill("222261201357022", "BUY", ist(10, 42, 0), 312)]);
  assert.equal(late[0]!.verdict, "late");
  const none = checkTrades([paper], circles, book.trades, []);
  assert.equal(none[0]!.verdict, "no-live");
});
