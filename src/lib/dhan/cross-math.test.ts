import assert from "node:assert/strict";
import test from "node:test";
import { nextDayFile } from "./day-tape.ts";
import { EMPTY_BOOK, LIVE_COOLDOWN_MS, LIVE_HOLD_MS, crossFrame, crossPnl, reduceAtm, type CrossTrade, type WaveLeg } from "./cross-math.ts";
import { contractIsLive, niftyWeekday, pickExpiry } from "./week.ts";

/** Wednesday 21 Oct 2026, minute offset from 09:15 IST. */
function at(minute: number): number {
  return Date.UTC(2026, 9, 21, 3, 45 + minute, 0);
}

function leg(id: string, type: "CE" | "PE", strike: number, points: [number, number][]): WaveLeg {
  return {
    contract: { securityId: id, type, strike },
    ltp: points[points.length - 1]?.[1] ?? 0,
    bars: points.map(([t, c]) => ({ t, c })),
    prints: [],
  };
}

test("a one-rupee wiggle does not close the buy", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(2), 5.4],
        [at(3), 5.6],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(2), 6.4],
        [at(3), 6.2],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(4),
  );
  assert.equal(book.total, 1);
  assert.equal(book.trades[0]?.status, "open");
  assert.equal(book.trades[0]?.buy.type, "PE");
  assert.equal(book.trades[0]?.lots, 1);
});

test("the buy closes at the real high, not at the next circle", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(2), 4],
        [at(3), 2],
        [at(4), 5],
        [at(5), 12],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(2), 12],
        [at(3), 14],
        [at(4), 10],
        [at(5), 6],
      ]),
      leg("c2", "CE", 22950, [
        [at(0), 12],
        [at(1), 4],
      ]),
      leg("p2", "PE", 22950, [
        [at(0), 4],
        [at(1), 12],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(6),
  );
  assert.equal(book.total, 2);
  const closed = book.trades.find((trade) => trade.status === "closed");
  assert.equal(closed?.buy.type, "PE");
  assert.equal(closed?.buy.exit, 14);
  assert.equal(closed?.exitTs, at(3));
  assert.equal(book.trades.find((trade) => trade.status === "open")?.buy.type, "CE");
});

test("a failed circle closes when the other leg takes the lead, and does not switch", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23050, [
        [at(46), 150],
        [at(47), 167],
        [at(48), 160],
        [at(49), 142],
      ]),
      leg("p", "PE", 23050, [
        [at(46), 184],
        [at(47), 166],
        [at(48), 172],
        [at(49), 198],
      ]),
    ],
    65,
    "2026-10-27",
    23050,
    at(50),
  );
  assert.equal(book.total, 1);
  const trade = book.trades[0];
  assert.equal(trade?.status, "closed");
  assert.equal(trade?.buy.type, "CE");
  assert.equal(trade?.exitWhy, "flipped");
  assert.equal(trade?.buy.exit, 160);
  assert.equal(trade?.exitTs, at(48));
  assert.ok(crossPnl(trade!, trade!.buy.exit ?? 0, true) > (142 - 167) * 65);
  const again = reduceAtm(book, [
    leg("c", "CE", 23050, [
      [at(46), 150],
      [at(47), 167],
      [at(48), 160],
      [at(49), 142],
    ]),
    leg("p", "PE", 23050, [
      [at(46), 184],
      [at(47), 166],
      [at(48), 172],
      [at(49), 198],
    ]),
  ], 65, "2026-10-27", 23050, at(50));
  assert.equal(again.total, 1);
});

test("a new circle after the exit can be bought, the flip itself cannot", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23050, [
        [at(46), 150],
        [at(47), 167],
        [at(48), 160],
        [at(49), 150],
        [at(52), 140],
        [at(53), 155],
      ]),
      leg("p", "PE", 23050, [
        [at(46), 184],
        [at(47), 166],
        [at(48), 172],
        [at(49), 180],
        [at(52), 170],
        [at(53), 150],
      ]),
    ],
    65,
    "2026-10-27",
    23050,
    at(54),
  );
  assert.equal(book.total, 2);
  const closed = book.trades.find((trade) => trade.status === "closed");
  const open = book.trades.find((trade) => trade.status === "open");
  assert.equal(closed?.exitWhy, "flipped");
  assert.equal(closed?.buy.exit, 160);
  assert.equal(open?.buy.type, "CE");
  assert.ok((open?.entryTs ?? 0) > (closed?.exitTs ?? 0));
});

test("a spike is not a cross and not the high", () => {
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 10],
        [at(2), 10],
        [at(3), 10],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 8],
        [at(1), 80],
        [at(2), 8],
        [at(3), 8],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(4),
  );
  assert.equal(book.total, 0);
});

test("nothing new opens after 15:20, and 15:29 flattens what is open", () => {
  const open = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(360), 5],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(360), 11],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(380),
  );
  assert.equal(open.trades.filter((trade) => trade.status === "open").length, 0);
  assert.equal(open.trades[0]?.status, "closed");
  assert.equal(open.trades[0]?.exitTs, at(360));
});

test("a desk cut flats at 15:20 without moving the cash-session default", () => {
  const cut = { lastEntry: 15 * 60 + 20, flat: 15 * 60 + 20 };
  const book = reduceAtm(
    EMPTY_BOOK,
    [
      leg("c", "CE", 23000, [
        [at(0), 10],
        [at(1), 6],
        [at(365), 5],
      ]),
      leg("p", "PE", 23000, [
        [at(0), 6],
        [at(1), 10],
        [at(365), 11],
      ]),
    ],
    65,
    "2026-10-27",
    23000,
    at(370),
    cut,
  );
  assert.equal(book.trades.filter((trade) => trade.status === "open").length, 0);
  assert.equal(book.trades[0]?.status, "closed");
  assert.equal(book.trades[0]?.exitWhy, "flat");
  assert.equal(book.trades[0]?.exitTs, at(365));
});

test("one lot profit is the premium move times 65, then sixty off", () => {
  const trade = { lots: 1, lot: 65, buy: { entry: 100, mark: 110 } } as CrossTrade;
  assert.equal(crossPnl(trade, 110, false), 650);
  assert.equal(crossPnl(trade, 110, true), 590);
});

test("Wednesday does not keep Tuesday's expiry, and the next day starts empty", () => {
  assert.equal(pickExpiry(["2026-10-20", "2026-10-27"], "2026-10-21"), "2026-10-27");
  assert.equal(pickExpiry(["2026-10-20"], "2026-10-20"), "2026-10-20");
  assert.equal(contractIsLive("2026-11-23", "2026-11-25"), false);
  assert.equal(contractIsLive("2026-12-29", "2026-11-25"), true);
  assert.equal(niftyWeekday(new Date(Date.UTC(2026, 9, 21, 4, 0))), "Wednesday · day 1");
  assert.equal(niftyWeekday(new Date(Date.UTC(2026, 9, 20, 4, 0))), "Tuesday · expiry");
  const rolled = nextDayFile(
    { date: "2026-10-20", expiry: "2026-10-20", legs: { c: [{ t: 1, c: 10 }] } },
    "2026-10-21",
    "2026-10-27",
  );
  assert.deepEqual(rolled.legs, {});
  assert.equal(rolled.expiry, "2026-10-27");
});


/** IST 15:02 plus `sec` seconds on the same Wednesday, as used in the 27 Nov lag report. */
function at152(sec: number): number {
  return at(5 * 60 + 47) + sec * 1000;
}

function liveLeg(id: string, type: "CE" | "PE", strike: number, points: [number, number][]): WaveLeg {
  return {
    contract: { securityId: id, type, strike },
    ltp: points[points.length - 1]?.[1] ?? 0,
    bars: [],
    prints: points.map(([t, c]) => ({ t, c })),
  };
}

function walk(ce: [number, number][], pe: [number, number][], now: number) {
  return reduceAtm(EMPTY_BOOK, [liveLeg("c", "CE", 63300, ce), liveLeg("p", "PE", 63300, pe)], 30, "2026-12-29", 63300, now, undefined, "live");
}

test("ARTHA_CROSS_FRAME=1m selects candle-close mode; anything else is live", () => {
  assert.equal(crossFrame({ ARTHA_CROSS_FRAME: "1m" }), "1m");
  assert.equal(crossFrame({}), "live");
  assert.equal(crossFrame({ ARTHA_CROSS_FRAME: "live" }), "live");
});

test("live frame buys at the confirming LTP the second the cross clears ₹1, not on the next candle close", () => {
  // CE starts ahead; PE rises through and is ₹1.50 ahead at 15:02:18.
  const ce: [number, number][] = [
    [at152(10), 1270],
    [at152(17), 1266],
    [at152(18), 1265],
  ];
  const pe: [number, number][] = [
    [at152(10), 1260],
    [at152(17), 1265.5],
    [at152(18), 1266.5],
  ];
  const live = walk(ce, pe, at152(18));
  assert.equal(live.total, 1);
  assert.equal(live.trades[0]?.status, "open");
  assert.equal(live.trades[0]?.buy.type, "PE");
  assert.equal(live.trades[0]?.frame, "live");
  assert.equal(live.trades[0]?.entryTs, at152(18));
  assert.equal(live.trades[0]?.buy.entry, 1266.5);
  // Same prints, 1m frame: no closed 1-minute bar yet, so no trade until the minute closes.
  const candle = reduceAtm(EMPTY_BOOK, [liveLeg("c", "CE", 63300, ce), liveLeg("p", "PE", 63300, pe)], 30, "2026-12-29", 63300, at152(18));
  assert.equal(candle.total, 0);
});

test("1m frame waits for the next close, so a 15:02:18 cross is only seen at 15:04", () => {
  // Bars are stamped at the minute start and hold the close. A cross between the 15:02 and 15:03
  // closes is interpolated around 15:02:18, but samplesOf drops the forming bar, so it appears
  // only once 15:03 has closed (15:04:00).
  const ce = leg("c", "CE", 63300, [
    [at152(0) - 60_000, 1274],
    [at152(0), 1270],
    [at152(0) + 60_000, 1260],
  ]);
  const pe = leg("p", "PE", 63300, [
    [at152(0) - 60_000, 1256],
    [at152(0), 1260],
    [at152(0) + 60_000, 1272],
  ]);
  const beforeClose = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-29", 63300, at152(0) + 60_000 + 30_000);
  assert.equal(beforeClose.total, 0);
  const afterClose = reduceAtm(EMPTY_BOOK, [ce, pe], 30, "2026-12-29", 63300, at152(0) + 2 * 60_000);
  assert.equal(afterClose.total, 1);
  assert.equal(afterClose.trades[0]?.buy.type, "PE");
  assert.ok((afterClose.trades[0]?.entryTs ?? 0) > at152(0));
  assert.ok((afterClose.trades[0]?.entryTs ?? 0) < at152(0) + 60_000);
});

test("live frame exits a turn at the confirming LTP, in the same minute, not at the peak and not on the next close", () => {
  const ce: [number, number][] = [
    [at152(10), 1270],
    [at152(18), 1265],
    [at152(40), 1260],
    [at152(70), 1254],
    [at152(100), 1258],
  ];
  const pe: [number, number][] = [
    [at152(10), 1260],
    [at152(18), 1266.5],
    [at152(40), 1268],
    [at152(70), 1272], // lead 18, the peak
    [at152(100), 1268], // giveback of ₹6 from the peak, still ahead
  ];
  const open = walk(ce.slice(0, 2), pe.slice(0, 2), at152(18));
  assert.equal(open.trades[0]?.status, "open");
  const closed = reduceAtm(open, [liveLeg("c", "CE", 63300, ce), liveLeg("p", "PE", 63300, pe)], 30, "2026-12-29", 63300, at152(100), undefined, "live");
  assert.equal(closed.trades[0]?.status, "closed");
  assert.equal(closed.trades[0]?.exitWhy, "turned");
  assert.equal(closed.trades[0]?.exitTs, at152(100));
  assert.equal(closed.trades[0]?.buy.exit, 1268);
});

test("a live flicker of less than ₹1 through the cross is not a buy", () => {
  const ce: [number, number][] = [
    [at152(10), 1266],
    [at152(18), 1265.4],
    [at152(19), 1265.8],
  ];
  const pe: [number, number][] = [
    [at152(10), 1265],
    [at152(18), 1265.8], // PE ahead ₹0.40, then it crosses back
    [at152(19), 1265.2],
  ];
  const book = walk(ce, pe, at152(19));
  assert.equal(book.total, 0);
});

test("live frame does not exit in the first 3 s, and does not re-enter until the cooldown has passed", () => {
  // Enter late in 15:01 so the 15 s cooldown overlaps the next minute (hit ids are per minute).
  const entry = at152(0) - 10_000;
  const tooSoon = entry + LIVE_HOLD_MS - 500;
  const ceOpen: [number, number][] = [
    [entry - 8_000, 1270],
    [entry, 1265],
    [tooSoon, 1272],
  ];
  const peOpen: [number, number][] = [
    [entry - 8_000, 1260],
    [entry, 1266.5],
    [tooSoon, 1260],
  ];
  const held = reduceAtm(EMPTY_BOOK, [liveLeg("c", "CE", 63300, ceOpen), liveLeg("p", "PE", 63300, peOpen)], 30, "2026-12-29", 63300, tooSoon, undefined, "live");
  assert.equal(held.trades[0]?.status, "open");

  const flipAt = entry + LIVE_HOLD_MS + 500;
  const ceFlip: [number, number][] = [...ceOpen, [flipAt, 1274]];
  const peFlip: [number, number][] = [...peOpen, [flipAt, 1260]];
  const flipped = reduceAtm(held, [liveLeg("c", "CE", 63300, ceFlip), liveLeg("p", "PE", 63300, peFlip)], 30, "2026-12-29", 63300, flipAt, undefined, "live");
  assert.equal(flipped.trades[0]?.status, "closed");
  assert.equal(flipped.trades[0]?.exitWhy, "flipped");

  const midCool = flipAt + LIVE_COOLDOWN_MS - 1000; // 15:02:xx, new minute, still cooling
  const ceRe: [number, number][] = [...ceFlip, [midCool - 2000, 1274], [midCool, 1260]];
  const peRe: [number, number][] = [...peFlip, [midCool - 2000, 1260], [midCool, 1272]];
  const cooling = reduceAtm(flipped, [liveLeg("c", "CE", 63300, ceRe), liveLeg("p", "PE", 63300, peRe)], 30, "2026-12-29", 63300, midCool, undefined, "live");
  assert.equal(cooling.total, 1);

  const afterCool = at152(0) + 70_000; // 15:03:10, new minute and past the 15 s cooldown
  const ceGo: [number, number][] = [...ceFlip, [afterCool - 2000, 1274], [afterCool, 1260]];
  const peGo: [number, number][] = [...peFlip, [afterCool - 2000, 1260], [afterCool, 1272]];
  const again = reduceAtm(flipped, [liveLeg("c", "CE", 63300, ceGo), liveLeg("p", "PE", 63300, peGo)], 30, "2026-12-29", 63300, afterCool, undefined, "live");
  assert.equal(again.total, 2);
  assert.equal(again.trades.find((trade) => trade.status === "open")?.buy.type, "PE");
});
