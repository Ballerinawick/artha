import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { archiveSql, countSql, deleteSql, parseArgs, stamp, steps, tradeWhere } from "./clear-paper-plan.ts";

test("clear-paper: a trade tied to a real order or fill is never paper", () => {
  const w = tradeWhere({ onlyCycleSpeed: false, keepCycles: false }, true);
  for (const part of ["t.buy_order_id is null", "t.sell_order_id is null", "live_order o where o.trade_id = t.id", "live_fill f join live_order o"]) assert.ok(w.includes(part), part);
  assert.ok(!tradeWhere({ onlyCycleSpeed: false, keepCycles: false }, false).includes("live_fill"));
  assert.ok(tradeWhere({ onlyCycleSpeed: true, keepCycles: false }, false).endsWith("t.strategy = 'cycle-speed'"));
});

test("clear-paper: archive first, delete only archived keys that are still paper; books kept on real-order days", () => {
  const all = steps({ onlyCycleSpeed: false, keepCycles: false }, true, true, "20261214_203015");
  assert.deepEqual(all.map((s) => s.table), ["nifty_trade", "cycle_log", "nifty_session", "paper_book"]);
  for (const s of all) {
    assert.ok(s.archive.startsWith("artha_archive_20261214_203015_"));
    assert.ok(archiveSql(s).startsWith("create table " + s.archive + " as select "));
    assert.ok(deleteSql(s).includes("in (select ") && deleteSql(s).endsWith(" and " + s.where));
    assert.ok(countSql(s).startsWith("select count(*)"));
  }
  assert.ok(all[2].where.includes("live_order") && all[3].where.includes("o.symbol = b.symbol"));
  assert.match(deleteSql(all[3]), /\(b\.day, b\.symbol\) in \(select day, symbol from/);
  const cs = steps({ onlyCycleSpeed: true, keepCycles: true }, false, true, "20261214_203015");
  assert.deepEqual(cs.map((s) => s.table), ["nifty_trade"]);
  assert.throws(() => steps({ onlyCycleSpeed: false, keepCycles: false }, true, true, "x; drop table y"));
  assert.equal(stamp(Date.UTC(2026, 11, 14, 15, 0, 15)), "20261214_203015");
});

test("clear-paper: options, and the script never prints the URL and never touches real-order tables", () => {
  assert.deepEqual(parseArgs(["--dry-run"]), { dryRun: true, onlyCycleSpeed: false, keepCycles: false, force: false, envFile: null });
  assert.equal(parseArgs(["--env-file=/x/a.env"]).envFile, "/x/a.env");
  assert.throws(() => parseArgs(["--all"]));
  const src = readFileSync(new URL("../../../scripts/clear-paper.ts", import.meta.url), "utf8");
  assert.ok(!/delete from live_|drop table|truncate/i.test(src));
  assert.ok(src.includes('replaceAll(url, "<DATABASE_URL>")'));
  assert.ok(src.includes('"begin"') && src.includes('"commit"') && src.includes('"rollback"'));
});
