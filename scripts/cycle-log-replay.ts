// Backfill / replay of the cycle log from stored tick_minute rows (READ-ONLY: SELECT only, never writes).
//   node --experimental-strip-types scripts/cycle-log-replay.ts [--dump-dir=DIR] 2026-12-04 2026-12-07 2026-12-08 > preview.md
// --dump-dir: for a day the database no longer holds (tick_minute keeps only the newest trading days), read the earlier
// read-only copy DIR/tick_minute_<day>.json (rows [symbol, id, kind, strike, t, close, px[], bid[], ask[]]).
// It runs the SAME CycleEngine + CycleTracker the live paper engine uses, second by second, and prints a
// markdown summary (per instrument per day) plus every NIFTY cycle. Secrets: DATABASE_URL is read from
// ARTHA_ENV_FILE (default /workspace/artha-env/artha.env) and is never printed. The database is read through Neon's
// HTTPS SQL endpoint with Neon-Batch-Read-Only: true (the server rejects any write; port 5432 is not open from the box).
import { readFileSync } from "node:fs";
import { CycleEngine, parityStrike, type LegQuote } from "../src/lib/dhan/cycle-speed.ts";
import { CycleTracker, summarizeDays, type CycleRec } from "../src/lib/dhan/cycle-log.ts";

const LOT: Record<string, number> = { NIFTY: 65, RELIANCE: 500, HDFCBANK: 650, ICICIBANK: 700, INFY: 400, SBIN: 750, TCS: 225, AXISBANK: 625, BHARTIARTL: 475, LT: 175, KOTAKBANK: 2000 };

function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const text = readFileSync(process.env.ARTHA_ENV_FILE ?? "/workspace/artha-env/artha.env", "utf8");
  const line = text.split("\n").find((l) => l.startsWith("DATABASE_URL="));
  if (!line) throw new Error("DATABASE_URL not found");
  return line.slice("DATABASE_URL=".length).trim().replace(/^['"]|['"]$/g, "");
}

type Row = { symbol: string; security_id: number; kind: string; strike: number; t: number; px: (number | null)[]; bid: (number | null)[] | null; ask: (number | null)[] | null };

const dbUrl = databaseUrl();
/** SELECT/WITH only, as a read-only batch: Neon refuses any write. Rows come back as text arrays. */
async function ro(query: string, params: unknown[] = []): Promise<string[][]> {
  if (!/^\s*(select|with)\b/i.test(query)) throw new Error("read-only: SELECT/WITH only");
  const host = new URL(dbUrl).hostname;
  for (let tries = 0; ; tries++) {
    try {
      const res = await fetch(`https://${host}/sql`, {
        method: "POST",
        headers: { "Neon-Connection-String": dbUrl, "Neon-Raw-Text-Output": "true", "Neon-Array-Mode": "true", "Neon-Batch-Read-Only": "true", "Content-Type": "application/json" },
        body: JSON.stringify({ queries: [{ query, params }] }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`neon ${res.status}: ${text.replaceAll(dbUrl, "<url>").slice(0, 200)}`);
      return JSON.parse(text).results[0].rows as string[][];
    } catch (e) {
      if (tries >= 4) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
const arr = (s: string | null): (number | null)[] | null => (s == null ? null : s.split(",").map((v) => (v === "" ? null : Number(v))));
export function replaySymbol(sym: string, day: string, lot: number, rs: Row[]): CycleRec[] {
  const legs = new Map<string, { kind: string; strike: number; px: Map<number, number>; bid: Map<number, number>; ask: Map<number, number> }>();
  let t0 = Infinity, t1 = 0;
  for (const r of rs) {
    const sid = String(r.security_id), t = Number(r.t);
    const L = legs.get(sid) ?? legs.set(sid, { kind: r.kind, strike: Number(r.strike), px: new Map(), bid: new Map(), ask: new Map() }).get(sid)!;
    r.px.forEach((v, i) => { if (v && v > 0) { L.px.set(t + i * 1000, v); t0 = Math.min(t0, t + i * 1000); t1 = Math.max(t1, t + i * 1000); } });
    r.bid?.forEach((v, i) => v && v > 0 && L.bid.set(t + i * 1000, v));
    r.ask?.forEach((v, i) => v && v > 0 && L.ask.set(t + i * 1000, v));
  }
  if (!Number.isFinite(t0)) return [];
  const fut = [...legs].find(([, l]) => l.kind === "FUT")?.[0];
  const by = new Map<number, { ce?: string; pe?: string }>();
  for (const [id, l] of legs) if (l.kind === "CE" || l.kind === "PE") { const r = by.get(l.strike) ?? {}; (r as Record<string, string>)[l.kind.toLowerCase()] = id; by.set(l.strike, r); }
  const last = new Map<string, LegQuote>();
  const eng = new CycleEngine(sym, lot);
  const tracker = new CycleTracker(sym, lot);
  const recs = new Map<string, CycleRec>();
  let cur: number | null = null;
  for (let t = t0; t <= t1; t += 1000) {
    for (const [id, l] of legs) {
      const v = l.px.get(t);
      if (v) last.set(id, { id, ltp: v, quote: l.bid.get(t) && l.ask.get(t) ? { bid: l.bid.get(t)!, ask: l.ask.get(t)!, t } : last.get(id)?.quote });
    }
    const F = fut ? last.get(fut)?.ltp ?? 0 : 0;
    let strike: number | null;
    if (sym === "NIFTY") { strike = parityStrike([...by].filter(([, r]) => r.ce && r.pe).map(([s, r]) => ({ strike: s, ce: last.get(r.ce!)?.ltp ?? 0, pe: last.get(r.pe!)?.ltp ?? 0 })), cur); cur = strike; }
    else { const ss = [...by.keys()].filter((s) => by.get(s)!.ce && by.get(s)!.pe); strike = ss.length && F ? ss.reduce((a, b) => (Math.abs(b - F) < Math.abs(a - F) ? b : a)) : null; }
    const r = strike != null ? by.get(strike) : undefined;
    const ce = r?.ce ? last.get(r.ce) : undefined, pe = r?.pe ? last.get(r.pe) : undefined;
    const o = { t, minute: Math.floor(t / 60000 + 330) % 1440, ce: ce ?? { id: "", ltp: 0 }, pe: pe ?? { id: "", ltp: 0 }, strike: strike ?? 0, future: F };
    eng.step(o, (id) => last.get(id));
    for (const rec of tracker.observe(eng, o, (id) => last.get(id), { day, expiry: "" })) recs.set(rec.id, rec);
  }
  return [...recs.values()].sort((a, b) => a.startTs - b.startTs);
}

const f = (v: number, d = 2) => v.toFixed(d);
const hm = (ts: number) => new Date(ts + 330 * 60_000).toISOString().slice(11, 19);

async function main() {
  const days = process.argv.slice(2).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const dumpDir = process.argv.find((a) => a.startsWith("--dump-dir="))?.slice("--dump-dir=".length);
  if (!days.length) throw new Error("usage: cycle-log-replay.ts YYYY-MM-DD ...");
  const all: CycleRec[] = [];
  const lots = new Map<string, number>(Object.entries(LOT));
  try { for (const [sym, lot] of await ro("select symbol, max(lot)::text from nifty_trade group by symbol")) if (Number(lot) > 0 && !lots.has(sym!)) lots.set(sym!, Number(lot)); } catch { /* none */ }
  for (const day of days) {
    const syms = (await ro("select distinct symbol from tick_minute where day = $1 and kind in ('CE','PE')", [day])).map((r) => r[0]!);
    if (!syms.length && dumpDir) {
      const dump = JSON.parse(readFileSync(`${dumpDir}/tick_minute_${day}.json`, "utf8")) as [string, string, string, number, number, number, (number | null)[], (number | null)[] | null, (number | null)[] | null][];
      const bySym = new Map<string, Row[]>();
      for (const [s, id, kind, strike, t, , px, bid, ask] of dump) {
        if (kind !== "CE" && kind !== "PE" && kind !== "FUT") continue;
        (bySym.get(s) ?? bySym.set(s, []).get(s)!).push({ symbol: s, security_id: Number(id), kind, strike, t, px, bid, ask });
      }
      for (const [sym, rs] of bySym) {
        const lot = lots.get(sym);
        if (!lot || !rs.some((r) => r.kind !== "FUT")) continue;
        console.error(`${day} ${sym}: ${rs.length} minute rows (from dump)`);
        all.push(...replaySymbol(sym, day, lot, rs));
      }
      continue;
    }
    for (const sym of syms) {
      const lot = lots.get(sym);
      if (!lot) { console.error(`skip ${sym} ${day}: no lot size`); continue; }
      const rs = (await ro(
        "select symbol, security_id::text, kind, strike::text, t::text, array_to_string(px, ',', ''), array_to_string(bid, ',', ''), array_to_string(ask, ',', '') from tick_minute where day = $1 and symbol = $2 and kind in ('CE','PE','FUT') order by t",
        [day, sym],
      )).map(([s, id, kind, strike, t, px, bid, ask]): Row => ({ symbol: s!, security_id: Number(id), kind: kind!, strike: Number(strike), t: Number(t), px: arr(px!) ?? [], bid: arr(bid ?? null), ask: arr(ask ?? null) }));
      console.error(`${day} ${sym}: ${rs.length} minute rows`);
      all.push(...replaySymbol(sym, day, lot, rs));
    }
  }
  const sums = summarizeDays(all);
  const out: string[] = [];
  out.push("# Cycle log preview", "", `Replayed from stored tick_minute (1 s prices) with the live CycleEngine + CycleTracker. Read-only. Days: ${days.join(", ")}.`, "",
    "Gap = top leg − bottom leg of the cycle, ₹ per share; gap % = max gap / average CE,PE premium at the max. Small = lasted < 180 s and max gap < 2 round-trip costs. Averages use finished cycles. Entries/exits are the paper cycle-speed trades the engine takes in the replay (normal-day rules; the expiry-day profile is not applied here).", "",
    "| Day | Instrument | Cycles | Small | Avg gap ₹ | Max gap ₹ | Avg gap % | Max gap % | Avg dur (s) | Avg gap speed ₹/s | Entries | Exits |", "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of sums) out.push(`| ${s.day} | ${s.symbol} | ${s.cycles} | ${s.small} | ${f(s.avgGap)} | ${f(s.maxGap)} | ${f(s.avgGapPct)} | ${f(s.maxGapPct)} | ${f(s.avgDurationSec, 0)} | ${f(s.avgGapSpeed, 3)} | ${s.entries} | ${s.exits} |`);
  for (const day of days) {
    const rows = all.filter((r) => r.day === day && r.symbol === "NIFTY");
    if (!rows.length) continue;
    out.push("", `## NIFTY cycles ${day}`, "", "| # | Start | End | Dur s | Strike | Top | Max gap ₹ | Max gap % | Speed ₹/s | Small | Skipped | Entries/Exits |", "|---:|---|---|---:|---:|---|---:|---:|---:|---|---|---|");
    rows.forEach((r, i) => out.push(`| ${i + 1} | ${hm(r.startTs)} | ${r.endTs ? hm(r.endTs) : "open"} | ${f(r.durationSec, 0)} | ${r.strike} | ${r.topKind} | ${f(r.maxGap)} | ${f(r.maxGapPct)} | ${f(r.gapSpeed, 3)} | ${r.small ? "yes" : ""} | ${r.skipped ?? ""} | ${r.events.map((e) => `${e.leg}${e.exitTs ? "" : "*"}`).join("")} |`));
  }
  console.log(out.join("\n"));
}

if (process.argv[1]?.endsWith("cycle-log-replay.ts")) main().catch((e) => { console.error(`replay failed: ${e instanceof Error ? e.message : e}`); process.exit(1); });
