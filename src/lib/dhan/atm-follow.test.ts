import assert from "node:assert/strict";
import test from "node:test";
import { circleTimeOf, followStep, pickAtm, startState, strikeStep, trimFrom, windowStrikes, type FollowState } from "./atm-follow.ts";
import { DEFAULT_EXIT, DEFAULT_TUNE, EMPTY_BOOK, reduceAtm, type BookSnap, type CrossTune, type WaveLeg } from "./cross-math.ts";

const TURNED: CrossTune = { ...DEFAULT_TUNE, exit: { ...DEFAULT_EXIT, mode: "turned" } };
import { SERVER_CUT } from "./session-clock.ts";

/** 1 Dec 2026 (Tuesday), IST hh:mm:ss -> epoch ms. */
function ist(h: number, m: number, s = 0): number {
  return Date.UTC(2026, 11, 1, h - 5, m - 30, s);
}
const clock = (ts: number) => new Date(ts + 330 * 60_000).toISOString().slice(11, 19);

/** Minute bars from 09:15 to 11:30; value held from each change point [h, m, value]. */
function bars(points: [number, number, number][]): { t: number; c: number }[] {
  const out: { t: number; c: number }[] = [];
  let value = points[0]![2];
  let k = 0;
  for (let t = ist(9, 15); t <= ist(11, 30); t += 60_000) {
    while (k < points.length && ist(points[k]![0], points[k]![1]) <= t) value = points[k++]![2];
    out.push({ t, c: value });
  }
  return out;
}
function leg(id: string, type: "CE" | "PE", strike: number, b: { t: number; c: number }[]): WaveLeg {
  return { contract: { securityId: id, type, strike }, ltp: b[b.length - 1]!.c, bars: b, prints: [] };
}

/** Drive the desk once per candle close (1 s after it), like the watcher in the "close" frame. */
function run(legs: WaveLeg[], future: (t: number) => number, from: [number, number], to: [number, number], tune: CrossTune = DEFAULT_TUNE) {
  let book: BookSnap = EMPTY_BOOK;
  let state: FollowState = startState(ist(...from));
  const switches: { t: number; strike: number | null }[] = [];
  for (let m = ist(...from); m <= ist(...to); m += 60_000) {
    const now = m + 1000;
    const out = followStep({ book, state, legs, anchor: future(now), now, lot: 30, expiry: "2026-12-29", cut: SERVER_CUT, frame: "close", tune });
    if (out.state.strike !== state.strike) switches.push({ t: now, strike: out.state.strike });
    book = out.book;
    state = out.state;
  }
  return { book, state, switches };
}

test("pickAtm: nearest strike with a band, so a future on the midpoint does not flip every minute", () => {
  const s = [64400, 64500, 64600];
  assert.equal(pickAtm(s, 64470, null), 64500);
  assert.equal(pickAtm(s, 64545, 64500), 64500, "nearer to 64600 by only 10 (< 20 band)");
  assert.equal(pickAtm(s, 64555, 64500), 64500);
  assert.equal(pickAtm(s, 64561, 64500), 64600, "nearer by 22 >= 20: switch");
  assert.equal(pickAtm(s, 64545, 64600), 64600, "and it stays there coming back to the midpoint");
  assert.equal(pickAtm(s, 64300, 64600), 64400, "a big move switches at once");
  assert.equal(pickAtm(s, 0, 64500), 64500, "no future price: keep the strike");
  assert.equal(pickAtm(s, 64500, 99999), 64500, "a strike that is gone is replaced");
  assert.equal(strikeStep([100, 120, 140, 180]), 20);
});

test("windowStrikes: ATM±2 is 1 ATM, 2 below and 2 above", () => {
  const s = [23900, 23950, 24000, 24050, 24100, 24150, 24200];
  assert.deepEqual(windowStrikes(s, 24060), [23950, 24000, 24050, 24100, 24150]);
  assert.deepEqual(windowStrikes(s, 23000), [23900, 23950, 24000], "edge of the chain");
  assert.deepEqual(windowStrikes(s, 0), []);
});

test("trimFrom drops closes before the switch (a close is bar start + 60 s)", () => {
  const l = leg("c", "CE", 100, bars([[9, 15, 10]]));
  const t = trimFrom(l, ist(10, 30, 1));
  assert.equal(t.bars[0]!.t, ist(10, 30), "the 10:30 bar closes at 10:31, after the switch");
});

test("strike shift: a cross on the new strike from BEFORE it was ATM is never bought (no fake circle)", () => {
  // 64400 is ATM until 10:30, then the future jumps to 64500. 64500's own CE/PE crossed at 10:20 and
  // stayed apart; 64400 had no cross at all. Old behaviour (all history, nearest strike) buys the stale
  // 10:20 circle on the switch; the follow desk does not.
  const legs = [
    leg("ce400", "CE", 64400, bars([[9, 15, 330]])),
    leg("pe400", "PE", 64400, bars([[9, 15, 300]])),
    leg("ce500", "CE", 64500, bars([[9, 15, 280], [10, 19, 290], [10, 20, 300], [10, 21, 306]])),
    leg("pe500", "PE", 64500, bars([[9, 15, 300], [10, 19, 296], [10, 20, 292], [10, 21, 288]])),
  ];
  const future = (t: number) => (t < ist(10, 30) ? 64410 : 64510);
  const out = run(legs, future, [10, 0], [10, 45]);
  assert.deepEqual(out.switches.map((s) => [clock(s.t), s.strike]), [["10:00:01", 64400], ["10:30:01", 64500]]);
  assert.equal(out.book.trades.length, 0, "no entry from the 10:20 cross after the 10:30 switch");
  // What the old desk did with the same tape: one stale entry, stamped 10:21, bought at 10:30.
  let old: BookSnap = EMPTY_BOOK;
  for (let m = ist(10, 0); m <= ist(10, 45); m += 60_000) old = reduceAtm(old, legs, 30, "2026-12-29", future(m + 1000), m + 1000, SERVER_CUT, "close", DEFAULT_TUNE);
  assert.equal(old.trades.length, 1);
  assert.ok(old.trades[0]!.entryTs < ist(10, 30), "the old way stamps the entry before the strike was even ATM");
});

test("strike shift: CE above PE on the old strike and below on the new one is NOT a circle", () => {
  const legs = [
    leg("ce400", "CE", 64400, bars([[9, 15, 320]])), // CE ahead on 64400
    leg("pe400", "PE", 64400, bars([[9, 15, 300]])),
    leg("ce500", "CE", 64500, bars([[9, 15, 270]])), // CE behind on 64500
    leg("pe500", "PE", 64500, bars([[9, 15, 305]])),
  ];
  const out = run(legs, (t) => (t < ist(10, 30) ? 64410 : 64510), [10, 0], [10, 45]);
  assert.equal(out.book.trades.length, 0);
});

test("strike shift: a real circle on the new strike after the switch is bought like before", () => {
  const legs = [
    leg("ce400", "CE", 64400, bars([[9, 15, 330]])),
    leg("pe400", "PE", 64400, bars([[9, 15, 300]])),
    leg("ce500", "CE", 64500, bars([[9, 15, 290], [10, 35, 302], [10, 36, 306]])),
    leg("pe500", "PE", 64500, bars([[9, 15, 300], [10, 35, 296], [10, 36, 292]])),
  ];
  const out = run(legs, (t) => (t < ist(10, 30) ? 64410 : 64510), [10, 0], [10, 45]);
  assert.equal(out.book.trades.length, 1);
  const trade = out.book.trades[0]!;
  assert.equal(trade.buy.type, "CE");
  assert.equal(trade.buy.strike, 64500);
  assert.equal(clock(trade.entryTs), "10:36:00", "circle at the 10:36 close (10:35 bar), confirmed on that close");
  assert.equal(circleTimeOf(trade, legs), trade.entryTs);
});

test("open trade on the old strike is managed on its own contract until it exits", () => {
  // CE bought on 64400 at 10:06; the future moves to 64500 at 10:08; 64400's CE lead peaks at 10:12
  // and gives back -> turned exit on 64400, not on whatever 64500 does.
  const legs = [
    leg("ce400", "CE", 64400, bars([[9, 15, 295], [10, 5, 305], [10, 8, 312], [10, 10, 318], [10, 11, 316], [10, 12, 314]])),
    leg("pe400", "PE", 64400, bars([[9, 15, 300], [10, 5, 297], [10, 8, 294], [10, 10, 292], [10, 11, 293], [10, 12, 294]])),
    leg("ce500", "CE", 64500, bars([[9, 15, 250], [10, 9, 260], [10, 10, 245]])),
    leg("pe500", "PE", 64500, bars([[9, 15, 255], [10, 9, 250], [10, 10, 262]])),
  ];
  const out = run(legs, (t) => (t < ist(10, 8) ? 64410 : 64510), [10, 0], [10, 30], TURNED);
  const trade = out.book.trades.find((t) => t.buy.strike === 64400)!;
  assert.ok(trade, "the 64400 trade exists");
  assert.equal(clock(trade.entryTs), "10:06:00");
  assert.equal(trade.status, "closed");
  assert.equal(trade.exitWhy, "turned");
  assert.equal(clock(trade.exitTs!), "10:12:00", "peak 26 at the 10:11 close, gives back 3 by the 10:12 close");
  assert.equal(trade.buy.exit, 316);
  // The 64500 cross at 10:10 happened while the 64400 trade was open: never bought afterwards.
  assert.equal(out.book.trades.filter((t) => t.buy.strike === 64500).length, 0);
});

test("restart / empty book mid-day: circles older than the 3-minute look-back are not replayed into paper", () => {
  const legs = [
    leg("ce400", "CE", 64400, bars([[9, 15, 290], [9, 40, 305], [9, 41, 310], [9, 50, 290], [9, 51, 285]])),
    leg("pe400", "PE", 64400, bars([[9, 15, 300], [9, 40, 296], [9, 41, 292], [9, 50, 300], [9, 51, 305]])),
  ];
  const out = run(legs, () => 64410, [11, 0], [11, 10]);
  assert.equal(out.book.trades.length, 0);
});

test("circleTimeOf: the close where the trade's legs changed sides", () => {
  const legs = [
    leg("ce", "CE", 100, bars([[9, 15, 10], [10, 0, 12], [10, 1, 13]])),
    leg("pe", "PE", 100, bars([[9, 15, 11], [10, 0, 10.5], [10, 1, 10]])),
  ];
  assert.equal(clock(circleTimeOf({ entryTs: ist(10, 2), ceId: "ce", peId: "pe" }, legs)), "10:01:00");
  assert.equal(circleTimeOf({ entryTs: ist(10, 2), ceId: "x", peId: "pe" }, legs), ist(10, 2));
});
