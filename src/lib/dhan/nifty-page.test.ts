import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expiryWeekDays } from "./week.ts";

test("expiryWeekDays returns trading days across current and prior expiry week, skipping weekends and holidays", () => {
  const days = expiryWeekDays("2026-12-30");
  assert.deepEqual(days, [
    "2026-12-30",
    "2026-12-29",
    "2026-12-28",
    "2026-12-24",
    "2026-12-23",
    "2026-12-22",
    "2026-12-21",
  ]);
  assert.equal(days.includes("2026-12-25"), false, "Christmas holiday skipped");
  assert.equal(days.includes("2026-12-26"), false, "Saturday skipped");
  assert.equal(days.includes("2026-12-27"), false, "Sunday skipped");
});

test("navigation removes Positions and v5 P&L, adds NIFTY, and old URLs redirect to /nifty", () => {
  const shellSrc = readFileSync(new URL("../../components/desk-shell.tsx", import.meta.url), "utf8");
  assert.ok(shellSrc.includes('to: "/nifty"'), "NIFTY nav link present");
  assert.ok(shellSrc.includes('label: "NIFTY"'), "NIFTY label present");
  assert.equal(shellSrc.includes('to: "/positions"'), false, "Positions tab removed");
  assert.equal(shellSrc.includes('to: "/v5"'), false, "v5 P&L tab removed");

  const posRoute = readFileSync(new URL("../../routes/positions.tsx", import.meta.url), "utf8");
  const v5Route = readFileSync(new URL("../../routes/v5.tsx", import.meta.url), "utf8");
  assert.ok(posRoute.includes('redirect({ to: "/nifty" })'), "/positions redirects to /nifty");
  assert.ok(v5Route.includes('redirect({ to: "/nifty" })'), "/v5 redirects to /nifty");
});
