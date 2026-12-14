// Pure plan for scripts/clear-paper.ts: which rows are paper, which are protected, and the SQL that archives then deletes them.
// Kept separate (no pg import) so it is unit-tested. Rules:
//  - A nifty_trade row is PAPER only when it has no buy/sell Dhan order id, no live_order row points at it (trade_id) and
//    no live_fill is tied to it through live_order. Anything else is never touched.
//  - cycle_log is paper data only (written by the paper engine); --keep-cycles leaves it.
//  - Paper books (nifty_session for NIFTY/BANKNIFTY, paper_book for stocks) are cleared only for a day (and symbol) with no
//    live_order at all, because a book on a real-order day may hold a real position. --only=cycle-speed keeps all books and
//    the old desk ("circle") rows.

export type ClearOpts = { onlyCycleSpeed: boolean; keepCycles: boolean };

export const PAPER_TRADE = [
  "t.buy_order_id is null",
  "t.sell_order_id is null",
  "not exists (select 1 from live_order o where o.trade_id = t.id)",
].join(" and ");

/** live_fill appears with the first real order; when it exists a fill tied to the trade through live_order also protects it. */
export const PAPER_TRADE_FILL = "not exists (select 1 from live_fill f join live_order o on o.tag = f.tag where o.trade_id = t.id)";

export function tradeWhere(o: ClearOpts, hasLiveFill: boolean): string {
  const parts = [PAPER_TRADE];
  if (hasLiveFill) parts.push(PAPER_TRADE_FILL);
  if (o.onlyCycleSpeed) parts.push("t.strategy = 'cycle-speed'");
  return parts.join(" and ");
}

export const SESSION_WHERE = "not exists (select 1 from live_order o where o.day = s.day and o.symbol in ('NIFTY', 'BANKNIFTY'))";
export const BOOK_WHERE = "not exists (select 1 from live_order o where o.day = b.day and o.symbol = b.symbol)";

/** Archive table suffix in IST, e.g. 20261214_203015. */
export function stamp(now = Date.now()): string {
  const d = new Date(now + 5.5 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + "_" + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds());
}

export type Step = { table: string; alias: string; key: string; where: string; archive: string };

export function steps(o: ClearOpts, hasLiveFill: boolean, hasPaperBook: boolean, suffix: string): Step[] {
  if (!/^\d{8}_\d{6}$/.test(suffix)) throw new Error("bad suffix");
  const a = (t: string) => "artha_archive_" + suffix + "_" + t;
  const out: Step[] = [{ table: "nifty_trade", alias: "t", key: "id", where: tradeWhere(o, hasLiveFill), archive: a("nifty_trade") }];
  if (!o.keepCycles) out.push({ table: "cycle_log", alias: "c", key: "id", where: "true", archive: a("cycle_log") });
  if (!o.onlyCycleSpeed) {
    out.push({ table: "nifty_session", alias: "s", key: "day", where: SESSION_WHERE, archive: a("nifty_session") });
    if (hasPaperBook) out.push({ table: "paper_book", alias: "b", key: "(day, symbol)", where: BOOK_WHERE, archive: a("paper_book") });
  }
  return out;
}

export function countSql(s: Step): string {
  return "select count(*)::int as n from " + s.table + " " + s.alias + " where " + s.where;
}
export function archiveSql(s: Step): string {
  return "create table " + s.archive + " as select " + s.alias + ".*, now() as archived_at from " + s.table + " " + s.alias + " where " + s.where;
}
/** Deletes exactly the archived keys, and re-checks the paper condition so a row that changed meanwhile is kept. */
export function deleteSql(s: Step): string {
  const keyCols = s.key === "id" ? s.alias + ".id" : s.key === "day" ? s.alias + ".day" : "(" + s.alias + ".day, " + s.alias + ".symbol)";
  const archCols = s.key === "id" ? "id" : s.key === "day" ? "day" : "day, symbol";
  return "delete from " + s.table + " " + s.alias + " where " + keyCols + " in (select " + archCols + " from " + s.archive + ") and " + s.where;
}

export function parseArgs(argv: string[]): ClearOpts & { dryRun: boolean; force: boolean; envFile: string | null } {
  const known = new Set(["--dry-run", "--only=cycle-speed", "--keep-cycles", "--force"]);
  let envFile: string | null = null;
  for (const a of argv) {
    if (a.startsWith("--env-file=")) envFile = a.slice(11);
    else if (!known.has(a)) throw new Error("unknown option " + a + " (use --dry-run, --only=cycle-speed, --keep-cycles, --force, --env-file=PATH)");
  }
  return { dryRun: argv.includes("--dry-run"), onlyCycleSpeed: argv.includes("--only=cycle-speed"), keepCycles: argv.includes("--keep-cycles"), force: argv.includes("--force"), envFile };
}
