import assert from "node:assert/strict";
import test from "node:test";
import { deskCut, deskPhase, entryWindowOpen, msUntilSession, ordersAllowed } from "./session-clock.ts";

/** Wednesday 21 Oct 2026. IST = UTC+5:30. */
const live = new Date(Date.UTC(2026, 9, 21, 4, 30, 0));
const arm = new Date(Date.UTC(2026, 9, 21, 3, 44, 0));
const before = new Date(Date.UTC(2026, 9, 21, 3, 30, 0));
const flat = new Date(Date.UTC(2026, 9, 21, 9, 50, 0));
const down = new Date(Date.UTC(2026, 9, 21, 10, 0, 0));
const saturday = new Date(Date.UTC(2026, 9, 24, 4, 30, 0));

test("weekday clock: asleep, armed by 09:14, live at 09:15, flat at 15:15 (15:20 here), down at 15:30", () => {
  assert.equal(deskPhase(before), "sleep");
  assert.equal(deskPhase(arm), "arm");
  assert.equal(deskPhase(live), "live");
  assert.equal(deskPhase(flat), "flatten");
  assert.equal(deskPhase(down), "shutdown");
  assert.equal(deskPhase(saturday), "sleep");
});

test("buys only 09:30-15:15 (defaults); sells still go out while the desk is flattening", () => {
  const at = (h: number, m: number) => new Date(Date.UTC(2026, 9, 21, h - 5, m - 30, 0));
  const cut = deskCut({});
  assert.deepEqual(cut, { firstEntry: 9 * 60 + 30, lastEntry: 15 * 60 + 15, flat: 15 * 60 + 15 });
  assert.equal(ordersAllowed("arm", "BUY", at(9, 14), cut), false);
  assert.equal(ordersAllowed("live", "BUY", at(9, 15), cut), false, "09:15-09:30 blocked");
  assert.equal(ordersAllowed("live", "BUY", at(9, 29), cut), false);
  assert.equal(ordersAllowed("live", "BUY", at(9, 30), cut), true);
  assert.equal(ordersAllowed("live", "BUY", at(15, 14), cut), true);
  assert.equal(deskPhase(at(15, 15), cut), "flatten", "square-off from 15:15");
  assert.equal(ordersAllowed("flatten", "BUY", at(15, 15), cut), false);
  assert.equal(ordersAllowed("flatten", "SELL", at(15, 16), cut), true);
  assert.equal(ordersAllowed("live", "SELL", at(9, 16), cut), true, "an exit is never blocked by the entry window");
  assert.equal(ordersAllowed("shutdown", "SELL", at(15, 31), cut), false);
  assert.equal(entryWindowOpen(at(9, 31), cut), true);
  assert.equal(entryWindowOpen(new Date(Date.UTC(2026, 9, 24, 5, 0)), cut), false, "Saturday");
});

test("ARTHA_NO_ENTRY_BEFORE / ARTHA_FLAT_AT move the windows; bad values fall back", () => {
  assert.deepEqual(deskCut({ ARTHA_NO_ENTRY_BEFORE: "09:45", ARTHA_FLAT_AT: "15:00" }), { firstEntry: 9 * 60 + 45, lastEntry: 15 * 60, flat: 15 * 60 });
  assert.deepEqual(deskCut({ ARTHA_NO_ENTRY_BEFORE: "8:00", ARTHA_FLAT_AT: "15:45" }), deskCut({}));
  assert.deepEqual(deskCut({ ARTHA_NO_ENTRY_BEFORE: "nine", ARTHA_FLAT_AT: "15:99" }), deskCut({}));
  const flat = deskCut({ ARTHA_FLAT_AT: "15:20" });
  assert.equal(deskPhase(new Date(Date.UTC(2026, 9, 21, 9, 47)), flat), "live", "15:17 with flat at 15:20");
});

test("the desk sleeps until the next weekday 09:08 and stays up through the session", () => {
  assert.equal(msUntilSession(live), 0);
  assert.equal(msUntilSession(flat), 0);
  assert.ok(msUntilSession(down) > 10 * 60 * 60 * 1000);
  assert.ok(msUntilSession(saturday) > 24 * 60 * 60 * 1000);
  assert.ok(msUntilSession(before) > 0);
  assert.ok(msUntilSession(before) < 40 * 60 * 1000);
});
