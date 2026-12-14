// Clear the PAPER trades: archive them into timestamped tables, then delete them, in ONE transaction.
//   node --experimental-strip-types scripts/clear-paper.ts --dry-run            # counts only, changes nothing
//   node --experimental-strip-types scripts/clear-paper.ts                      # archive + delete
// Options: --only=cycle-speed (only the paper cycle strategy's trades + cycle_log; keeps desk rows and books),
//          --keep-cycles (leave cycle_log), --force (skip the "desk is running" check), --env-file=PATH.
// Never touches: rows tied to real Dhan orders/fills (buy/sell order id, live_order, live_fill), live_order, live_fill,
// tick_minute, nifty_tick, desk_lock, desk_setting. Rules: src/lib/dhan/clear-paper-plan.ts.
// Run with the app stopped (pm2 stop artha), because a running desk rewrites today's paper rows from its memory.
// DATABASE_URL comes from the environment, else from --env-file / ARTHA_ENV_FILE (a KEY=VALUE file). It is never printed.
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { archiveSql, countSql, deleteSql, parseArgs, stamp, steps, tradeWhere } from "../src/lib/dhan/clear-paper-plan.ts";

const opts = parseArgs(process.argv.slice(2));

function databaseUrl(): string {
  const env = process.env.DATABASE_URL?.trim();
  if (env) return env;
  const file = opts.envFile ?? process.env.ARTHA_ENV_FILE ?? "";
  if (file && existsSync(file)) {
    const line = readFileSync(file, "utf8").split("\n").find((l) => /^(export\s+)?DATABASE_URL=/.test(l));
    if (line) return line.replace(/^(export\s+)?DATABASE_URL=/, "").trim().replace(/^['"]|['"]$/g, "");
  }
  throw new Error("DATABASE_URL is not set (export it, or pass --env-file=PATH)");
}

const url = databaseUrl();
const client = new pg.Client({ connectionString: url, ssl: /sslmode=disable/.test(url) ? undefined : { rejectUnauthorized: false } });
const hide = (e: unknown) => String(e instanceof Error ? e.message : e).replaceAll(url, "<DATABASE_URL>");

async function one<T>(sql: string): Promise<T> {
  return (await client.query(sql)).rows[0] as T;
}

try {
  await client.connect();
  const reg = await one<{ fill: string | null; book: string | null }>("select to_regclass('live_fill')::text as fill, to_regclass('paper_book')::text as book");
  const hasFill = !!reg.fill;
  const hasBook = !!reg.book;
  const lock = await one<{ owner: string; age: number } | undefined>("select owner, extract(epoch from now() - beat)::float8 as age from desk_lock where id = 1");
  const running = !!lock && lock.owner !== "" && Number(lock.age) < 90;
  const plan = steps(opts, hasFill, hasBook, stamp());

  const protectedRows = await one<{ n: number }>("select count(*)::int as n from nifty_trade t where not (" + tradeWhere({ onlyCycleSpeed: false, keepCycles: true }, hasFill) + ")");
  const today = await one<{ n: number }>("select count(*)::int as n from live_order o where o.day = to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD')");
  console.log("Real-order rows protected (never touched): nifty_trade " + protectedRows.n + "; live_order rows today " + today.n);
  for (const s of plan) {
    const c = await one<{ n: number }>(countSql(s));
    console.log((opts.dryRun ? "would archive + delete " : "to archive + delete ") + String(c.n).padStart(6) + "  " + s.table + "  -> " + s.archive);
  }
  if (running) console.log("The desk heartbeat is " + Math.round(Number(lock!.age)) + " s old: the app looks RUNNING.");
  if (opts.dryRun) {
    console.log("Dry run: nothing changed.");
  } else {
    if (running && !opts.force) throw new Error("the app is running; stop it first (pm2 stop artha), or pass --force");
    await client.query("begin");
    try {
      for (const s of plan) {
        await client.query(archiveSql(s));
        const archived = await one<{ n: number }>("select count(*)::int as n from " + s.archive);
        const del = await client.query(deleteSql(s));
        if (del.rowCount !== archived.n) throw new Error(s.table + ": archived " + archived.n + " but deleted " + del.rowCount + "; rolled back, nothing changed");
        console.log("archived + deleted " + String(archived.n).padStart(6) + "  " + s.table + "  -> " + s.archive);
      }
      await client.query("commit");
      console.log("Done. Undo for a table: insert into <table> select <its columns> from <archive> (drop the archived_at column).");
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    }
  }
} catch (e) {
  console.error("clear-paper: " + hide(e));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
