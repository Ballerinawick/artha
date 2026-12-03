import assert from "node:assert/strict";
import test from "node:test";
import { atmLines, checkTrades, circlesOf, clock, groupByCircle, marketSteps, priceAt, replayDay, type LiveFill, type PaperTrade, type TapeLeg, peakFromMinutes } from "./circle-chart.ts";
import { DEFAULT_EXIT, DEFAULT_TUNE, WATCH_EXIT, type CrossTune } from "./cross-math.ts";

/** The ten1 watcher (fixed numbers), so this replay test does not move with the dyn defaults. */
const WATCH: CrossTune = { ...DEFAULT_TUNE, exit: WATCH_EXIT };

/** The old exit rule (ARTHA_EXIT_MODE=turned), pinned by the tests written for it. */
const TURNED: CrossTune = { ...DEFAULT_TUNE, exit: { ...DEFAULT_EXIT, mode: "turned" } };
/** The cut before ten1 (entries from 09:15, flat 15:20), for the tests written for it. */
const OLD_CUT = { firstEntry: 9 * 60 + 15, lastEntry: 15 * 60 + 20, flat: 15 * 60 + 20 };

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
  const { book, steps } = replayDay(legs, { lot: 30, expiry: "2026-12-29", tune: TURNED, cut: OLD_CUT });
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
  const { book, steps } = replayDay(legs, { lot: 30, expiry: "2026-12-29", tune: TURNED, cut: OLD_CUT });
  const circles = circlesOf(legs, steps, TURNED, book.trades);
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
  const early = replayDay(legs, { lot: 30, expiry: "x", tune: TURNED, cut: OLD_CUT, until: ist(10, 42) });
  assert.equal(early.book.trades[0]!.status, "open");
  // Open a trade late and run past 15:20: it is closed "flat" at 15:20.
  const ce = series([[9, 15, 300], [15, 10, 305.5], [15, 11, 309], [15, 12, 310]], ist(15, 29));
  const pe = series([[9, 15, 310], [15, 10, 304.6], [15, 11, 303], [15, 12, 302.5]], ist(15, 29));
  const late = replayDay([leg("F", "FUT", 0, series([[9, 15, 64410]], ist(15, 29))), leg("c", "CE", 64400, ce), leg("p", "PE", 64400, pe)], { lot: 30, expiry: "x", tune: TURNED, cut: OLD_CUT });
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
  const { book, steps } = replayDay(legs, { lot: 30, expiry: "x", tune: TURNED });
  const circles = circlesOf(legs, steps, TURNED, book.trades);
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

// ---------- chart-only neighbour strikes (recording only) ----------

test("watch legs never change the desk replay, even a strike nearer the future", () => {
  const legs = bankDay();
  const base = replayDay(legs, { lot: 30, expiry: "2026-12-29", tune: DEFAULT_TUNE });
  // A neighbour recorded for the chart, exactly at the future's price and crossing wildly.
  const wild = series([[9, 15, 100], [10, 0, 400], [10, 5, 50], [10, 10, 500]]);
  const calm = series([[9, 15, 300]]);
  const withWatch = [...legs, { ...leg("ce410", "CE", 64410, wild), watch: true }, { ...leg("pe410", "PE", 64410, calm), watch: true }];
  const next = replayDay(withWatch, { lot: 30, expiry: "2026-12-29", tune: DEFAULT_TUNE });
  assert.deepEqual(next.book, base.book);
  assert.deepEqual(next.steps, base.steps);
  const circles = circlesOf(withWatch, next.steps, DEFAULT_TUNE, next.book.trades);
  assert.deepEqual(circles, circlesOf(legs, base.steps, DEFAULT_TUNE, base.book.trades));
});

test("marketSteps follows the market's ATM all day and shifts to the neighbour strikes", () => {
  const flatLeg = (v: number) => series([[9, 15, v]]);
  // The future walks 64400 -> 64600 at 10:00; the 64600 and 64700 strikes were recorded as watch legs.
  const legs: TapeLeg[] = [
    leg("FUT", "FUT", 0, series([[9, 15, 64410], [10, 0, 64590]])),
    leg("ce300", "CE", 64300, flatLeg(360)),
    leg("pe300", "PE", 64300, flatLeg(260)),
    leg("ce400", "CE", 64400, flatLeg(310)),
    leg("pe400", "PE", 64400, flatLeg(300)),
    leg("ce500", "CE", 64500, flatLeg(250)),
    leg("pe500", "PE", 64500, flatLeg(360)),
    { ...leg("ce600", "CE", 64600, flatLeg(200)), watch: true },
    { ...leg("pe600", "PE", 64600, flatLeg(410)), watch: true },
    { ...leg("ce700", "CE", 64700, flatLeg(150)), watch: true },
    { ...leg("pe700", "PE", 64700, flatLeg(470)), watch: true },
  ];
  const at = (steps: ReturnType<typeof marketSteps>, h: number, m: number) => steps.find((s) => s.t === ist(h, m));
  const atm = marketSteps(legs, 0);
  assert.equal(at(atm, 9, 30)?.strike, 64400);
  assert.equal(at(atm, 10, 30)?.strike, 64600, "the market ATM moves with the future");
  assert.equal(at(atm, 10, 30)?.ceId, "ce600");
  assert.equal(at(atm, 10, 30)?.ce, 200);
  assert.equal(at(marketSteps(legs, -1), 10, 30)?.strike, 64500);
  assert.equal(at(marketSteps(legs, 1), 10, 30)?.strike, 64700);
  assert.equal(at(marketSteps(legs, 1), 9, 30)?.strike, 64500);
  // The desk itself only had 64300-64500, so its replay stays on its nearest strike, 64500.
  const desk = replayDay(legs, { lot: 30, expiry: "2026-12-29", tune: DEFAULT_TUNE });
  assert.equal(desk.steps.find((s) => s.t === ist(10, 30))?.strike, 64500);
});

test("marketSteps leaves a gap rather than drawing a wrong strike when a neighbour has no candle", () => {
  const legs: TapeLeg[] = [
    leg("FUT", "FUT", 0, series([[9, 15, 64410]])),
    leg("ce400", "CE", 64400, series([[9, 15, 310]])),
    leg("pe400", "PE", 64400, series([[9, 15, 300]])),
    leg("ce500", "CE", 64500, series([[9, 15, 250]], ist(9, 20))),
    leg("pe500", "PE", 64500, series([[9, 15, 360]], ist(9, 20))),
    leg("ce600", "CE", 64600, series([[9, 15, 200]])),
    leg("pe600", "PE", 64600, series([[9, 15, 410]])),
  ];
  const up = marketSteps(legs, 1);
  assert.equal(up.find((s) => s.t === ist(9, 16))?.strike, 64500);
  assert.equal(up.find((s) => s.t === ist(9, 31)), undefined, "64500 is quiet after 09:20: no line, never 64600 under its name");
});

test("ATM flipping every minute draws joined lines, not gaps; real data holes stay gaps", () => {
  const step = (h: number, m: number, strike: number, ce: number, pe: number) => ({ t: ist(h, m), strike, ceId: `c${strike}`, peId: `p${strike}`, ce, pe, anchor: 0 });
  const steps = [
    step(11, 40, 64500, 1188, 1190), step(11, 41, 64600, 1140, 1240), step(11, 42, 64500, 1186, 1192),
    step(11, 43, 64600, 1138, 1242), step(11, 44, 64600, 1137, 1243),
    step(11, 50, 64600, 1130, 1250), // 6 minutes later: a hole (app was down)
  ];
  const lines = atmLines(steps);
  // Every close is drawn: points in segments add up to the number of steps.
  assert.equal(lines.ce.flat().length, steps.length);
  // Three strike changes are bridged; the hole is not.
  assert.equal(lines.joins.ce.length, 3);
  assert.equal(lines.marks.length, 3);
  assert.equal(lines.marks.filter((mark) => mark.label).length, 1, "labels spaced out, not one per flip");
  assert.ok(!lines.joins.ce.some(([a, b]) => b.t - a.t > 3 * 60_000));
});

// ---------- ATM follow in the replay (same rules as the desk, atm-follow.ts) ----------

test("replay follows the moving ATM like the desk: no fake circle from a strike switch", () => {
  const flatLeg = (v: number) => series([[9, 15, v]]);
  // Future 64410 until 10:30, then 64510. 64500's own CE/PE crossed at 10:20 (before it was ATM).
  const legs: TapeLeg[] = [
    leg("FUT", "FUT", 0, series([[9, 15, 64410], [10, 30, 64510]])),
    leg("ce400", "CE", 64400, flatLeg(330)),
    leg("pe400", "PE", 64400, flatLeg(300)),
    leg("ce500", "CE", 64500, series([[9, 15, 280], [10, 19, 290], [10, 20, 300], [10, 21, 306]])),
    leg("pe500", "PE", 64500, series([[9, 15, 300], [10, 19, 296], [10, 20, 292], [10, 21, 288]])),
  ];
  const { book, steps } = replayDay(legs, { lot: 30, expiry: "2026-12-29", tune: DEFAULT_TUNE });
  assert.equal(book.trades.length, 0);
  assert.equal(steps.find((s) => s.t === ist(10, 0))?.strike, 64400);
  const after = steps.find((s) => s.t === ist(10, 40))!;
  assert.equal(after.strike, 64500);
  assert.ok(after.since! > ist(10, 30), "64500 counts circles only from the switch");
  const circles = circlesOf(legs, steps, DEFAULT_TUNE, book.trades);
  assert.equal(circles.filter((c) => c.strike === 64500).length, 0, "the 10:20 cross on 64500 is not drawn as an ATM circle");
});

test("groupByCircle: trades grouped by instrument, strike and circle time, newest first", () => {
  const base = { kind: "CE" as const, securityId: "1", exitTs: null, entry: 1, exit: null, status: "open", exitWhy: null, buyOrderId: null, sellOrderId: null };
  const groups = groupByCircle([
    { ...base, id: "a", symbol: "NIFTY", strike: 24000, entryTs: ist(10, 1), circleTs: ist(10, 0), pnl: 100 },
    { ...base, id: "b", symbol: "NIFTY", strike: 24000, entryTs: ist(10, 3), circleTs: ist(10, 0), pnl: -40 },
    { ...base, id: "c", symbol: "RELIANCE", strike: 1390, entryTs: ist(11, 0), circleTs: ist(10, 58), pnl: null },
    { ...base, id: "d", symbol: "NIFTY", strike: 24050, entryTs: ist(9, 30), circleTs: null, pnl: 5 },
  ]);
  assert.deepEqual(groups.map((g) => [g.symbol, g.strike, clock(g.circleTs), g.trades.length, g.pnl]), [
    ["RELIANCE", 1390, "10:58:00", 1, 0],
    ["NIFTY", 24000, "10:00:00", 2, 60],
    ["NIFTY", 24050, "09:30:00", 1, 5],
  ]);
});

test("BANKNIFTY 64600 1 Dec 13:09–13:40: deployed rules lose 3 trades and skip the 13:34:28 amber; reverse1 takes it", async () => {
  const { reverseDayLegs } = await import("./reverse-day.fixture.ts");
  const legs = reverseDayLegs();
  const run = (tune: CrossTune) => {
    const { book, steps } = replayDay(legs, { lot: 30, expiry: "2026-12-30", tune, cut: OLD_CUT });
    const trades = [...book.trades].reverse().map((t) => ({
      side: t.buy.type,
      in: clock(t.entryTs),
      entry: t.buy.entry,
      out: t.exitTs ? clock(t.exitTs) : null,
      exit: t.buy.exit ?? null,
      why: t.exitWhy ?? null,
      pnl: Number((((t.buy.exit ?? t.buy.entry) - t.buy.entry) * 30 - 60).toFixed(1)),
    }));
    return { trades, circles: circlesOf(legs, steps, tune, book.trades) };
  };
  // Deployed 5d9f997: gap 0.1%, no reverse. The three losing CE trades from the user's screen.
  const before = run({ ...TURNED, minGapPct: 0.1, reverse: false });
  assert.deepEqual(before.trades.map((t) => [t.side, t.in, t.entry, t.out, t.exit, t.why]), [
    ["CE", "13:10:00", 1187.3, "13:11:00", 1179.25, "flipped"],
    ["CE", "13:12:00", 1196, "13:13:00", 1187.75, "flipped"],
    ["CE", "13:33:00", 1188, "13:35:00", 1169.15, "turned"],
  ]);
  assert.deepEqual(before.trades.map((t) => t.pnl), [-301.5, -307.5, -625.5]); // the screen shows -302, -308, -625
  const amber = before.circles.find((c) => clock(c.t) === "13:34:28")!;
  assert.equal(amber.status, "confirmed");
  assert.equal(amber.side, "PE");
  assert.match(amber.note, /closed the CE trade at 13:35:00 \(turned\)/);
  // reverse1 defaults: the 13:10 cross (₹1.80 < ₹5.93) is not bought; the amber becomes a PE buy.
  const after = run(TURNED);
  assert.deepEqual(after.trades.map((t) => [t.side, t.in, t.entry, t.out, t.exit, t.why]), [
    ["PE", "13:11:00", 1186, "13:12:00", 1182.5, "flipped"],
    ["CE", "13:12:00", 1196, "13:13:00", 1187.75, "flipped"],
    ["CE", "13:33:00", 1188, "13:35:00", 1169.15, "turned"],
    ["PE", "13:35:00", 1180.56, "13:39:00", 1205, "turned"],
  ]);
  assert.deepEqual(after.trades.map((t) => t.pnl), [-165, -307.5, -625.5, 673.2]);
  assert.equal(after.circles.find((c) => clock(c.t) === "13:34:28")!.status, "entered");
  const sum = (rows: { pnl: number }[]) => rows.reduce((a, r) => a + r.pnl, 0);
  assert.ok(sum(after.trades) > sum(before.trades));
});

test("history replay runs the exit watcher on the stored 1 s prices (px), like the live desk", () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 1, h - 5, m - 30);
  const flat = (v: number) => Array.from({ length: 60 }, () => v);
  const ce: TapeLeg = { securityId: "c", kind: "CE", strike: 64400, minutes: [] };
  const pe: TapeLeg = { securityId: "p", kind: "PE", strike: 64400, minutes: [] };
  const fut: TapeLeg = { securityId: "f", kind: "FUT", strike: 0, minutes: [] };
  for (let m = 0; m < 12; m++) {
    const t = at(10, m);
    fut.minutes.push({ t, close: 64400, px: flat(64400) });
    if (m < 5) {
      ce.minutes.push({ t, close: 100, px: flat(100) });
      pe.minutes.push({ t, close: 106, px: flat(106) });
    } else if (m === 5) {
      ce.minutes.push({ t, close: 104, px: flat(104) });
      pe.minutes.push({ t, close: 98, px: flat(98) });
    } else if (m === 6) {
      // lead 6 at entry -> 12 -> 15 (peak) -> 13 -> 11.5 at :40 (gave back 3.5 >= ₹3): sell
      const c: number[] = [], p: number[] = [];
      for (let s = 0; s < 60; s++) {
        const [cv, pv] = s < 10 ? [104, 98] : s < 20 ? [108, 96] : s < 30 ? [110, 95] : s < 40 ? [109, 96] : [108, 96.5];
        c.push(cv);
        p.push(pv);
      }
      ce.minutes.push({ t, close: 108, px: c });
      pe.minutes.push({ t, close: 96.5, px: p });
    } else {
      ce.minutes.push({ t, close: 108, px: flat(108) });
      pe.minutes.push({ t, close: 96.5, px: flat(96.5) });
    }
  }
  const { book } = replayDay([fut, ce, pe], { lot: 30, expiry: "x", tune: WATCH });
  const trade = book.trades.find((t) => t.buy.type === "CE")!;
  assert.equal(trade.entryTs, at(10, 6));
  assert.equal(trade.exitWhy, "shrank");
  assert.equal(trade.exitTs, at(10, 6) + 40_000);
  assert.equal(trade.buy.exit, 108);
  // Closes only (no px): the watcher sees just the closes, so the exit can only come later.
  const strip = (leg: TapeLeg): TapeLeg => ({ ...leg, minutes: leg.minutes.map((m) => ({ t: m.t, close: m.close })) });
  const closesOnly = replayDay([fut, ce, pe].map(strip), { lot: 30, expiry: "x", tune: WATCH });
  const late = closesOnly.book.trades.find((t) => t.buy.type === "CE")!;
  assert.ok(late.exitTs == null || late.exitTs > trade.exitTs!);
});

test("no entry before 09:30 by default, square-off at 15:15", () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 1, h - 5, m - 30);
  const mk = (id: string, kind: "CE" | "PE" | "FUT", value: (m: number) => number): TapeLeg => ({
    securityId: id, kind, strike: kind === "FUT" ? 0 : 64400,
    minutes: Array.from({ length: 30 }, (_, m) => ({ t: at(9, 15) + m * 60_000, close: value(m) })),
  });
  // A clean cross at the 09:20 close: before 09:30, so no trade.
  const early = replayDay([mk("f", "FUT", () => 64400), mk("c", "CE", (m) => (m < 5 ? 100 : 110)), mk("p", "PE", (m) => (m < 5 ? 106 : 96))], { lot: 30, expiry: "x", tune: DEFAULT_TUNE });
  assert.equal(early.book.trades.length, 0);
  const day = (m: number) => at(15, 0) + m * 60_000;
  const mk2 = (id: string, kind: "CE" | "PE" | "FUT", value: (m: number) => number): TapeLeg => ({
    securityId: id, kind, strike: kind === "FUT" ? 0 : 64400,
    minutes: Array.from({ length: 25 }, (_, m) => ({ t: day(m), close: value(m) })),
  });
  // Cross at 15:05, then the CE keeps rising: held until the 15:15 square-off.
  const out = replayDay([mk2("f", "FUT", () => 64400), mk2("c", "CE", (m) => (m < 5 ? 100 : 110 + m)), mk2("p", "PE", (m) => (m < 5 ? 106 : 96 - m * 0.2))], { lot: 30, expiry: "x", tune: DEFAULT_TUNE });
  const trade = out.book.trades[0]!;
  assert.equal(trade.exitWhy, "flat");
  assert.equal(new Date(trade.exitTs! + 19800000).toISOString().slice(11, 16), "15:15");
});

test("peak LTP of a trade comes from the stored 1 s prices between entry and exit", () => {
  const t0 = Date.UTC(2026, 11, 3, 4, 0); // 09:30 IST
  const px = (base: number) => Array.from({ length: 60 }, (_, s) => base + s / 100);
  const minutes = [{ t: t0, px: px(35) }, { t: t0 + 60_000, px: px(36) }, { t: t0 + 120_000, px: px(40) }];
  // entry 09:30:30 -> exit 09:31:59: best is 36.59 (the 40s minute is after the exit)
  assert.equal(peakFromMinutes(t0 + 30_000, t0 + 119_000, minutes), 36.59);
  // a stored peak already above wins; nulls and gaps are skipped
  assert.equal(peakFromMinutes(t0 + 30_000, t0 + 119_000, [{ t: t0, px: [null, 0] }], 37), 37);
  assert.equal(peakFromMinutes(t0, t0 + 1000, [{ t: t0, px: null }]), null);
});
