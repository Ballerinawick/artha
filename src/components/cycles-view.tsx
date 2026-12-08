import { useEffect, useMemo, useState } from "react";
import { loadCycles, type CyclesDay } from "@/lib/dhan/cycles-api";
import type { CycleRec } from "@/lib/dhan/cycle-log";
import { nextDelay, shortError, SingleFlight } from "@/lib/dhan/circle-poll";
import { istDateKey } from "@/lib/market/hours";
import { cn } from "@/lib/utils";

const IST_MS = 5.5 * 3600_000;

function clock(ts: number | null): string {
  if (ts == null) return "–";
  const d = new Date(ts + IST_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

const f = (v: number, d = 2) => v.toFixed(d);
const dur = (s: number) => (s >= 90 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);

/** Read-only: every circle-to-circle cycle of every instrument, with gap in ₹ and %, and the entries, exits and holds inside it. */
export function CyclesPanel() {
  const todayKey = istDateKey();
  const [day, setDay] = useState(todayKey);
  const [data, setData] = useState<CyclesDay | null>(null);
  const [error, setError] = useState("");
  const [symbol, setSymbol] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const isToday = day === todayKey;

  useEffect(() => {
    let stop = false;
    let timer = 0;
    let failures = 0;
    let loaded = false;
    const flight = new SingleFlight();
    setData(null);
    setError("");
    const tick = async () => {
      if (stop) return;
      try {
        const out = await flight.run(() => loadCycles({ data: { day } }));
        if (stop || !out.ran) return;
        failures = 0;
        loaded = true;
        setError("");
        setData(out.value);
      } catch (err) {
        if (stop) return;
        failures += 1;
        setError(shortError(err));
      } finally {
        if (!stop && (isToday || !loaded)) timer = window.setTimeout(() => void tick(), nextDelay(failures, 5000, 20_000));
      }
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [day, isToday]);

  const symbols = useMemo(() => (data?.summary ?? []).map((s) => s.symbol), [data]);
  const sel = symbol && symbols.includes(symbol) ? symbol : (symbols[0] ?? "");
  const rows = useMemo(() => (data?.cycles ?? []).filter((c) => c.symbol === sel), [data, sel]);

  return (
    <div className="space-y-4" data-testid="cycles">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label className="flex items-center gap-2">
          <span className="text-muted">Day</span>
          <input type="date" value={day} max={todayKey} onChange={(e) => e.target.value && setDay(e.target.value)} className="h-11 rounded-lg border border-border bg-surface-2 px-3" />
        </label>
        {!isToday && (
          <button type="button" onClick={() => setDay(todayKey)} className="h-11 rounded-full px-4 text-muted hover:bg-surface-2 hover:text-fg">Today</button>
        )}
        {data && data.days.length > 1 && (
          <span className="text-muted">Days with cycles: {data.days.slice(0, 6).map((d) => (
            <button key={d} type="button" onClick={() => setDay(d)} className={cn("mr-2 underline-offset-2 hover:underline", d === day && "text-fg")}>{d.slice(5)}</button>
          ))}</span>
        )}
      </div>
      {error && <p className="text-sm text-down">{error}</p>}
      {!data && !error && <p className="text-sm text-muted">Loading…</p>}
      {data && !data.ready && <p className="text-sm text-warn">The cycle log table does not exist yet. It is created when the desk restarts on the build that has this page.</p>}
      {data && data.ready && !data.summary.length && <p className="text-sm text-muted">No cycles recorded for this day yet. Each circle (CE and PE swap sides by 1.5 %) starts one.</p>}
      {data && data.summary.length > 0 && (
        <section className="space-y-2" data-testid="cycles-summary">
          <h2 className="text-sm font-medium">Per instrument, this day</h2>
          <div className="overflow-x-auto rounded-lg shadow-[var(--shadow-border)]">
            <table className="w-full min-w-[820px] text-xs">
              <thead className="text-left text-muted">
                <tr className="border-b border-border">
                  <th className="p-2">Instrument</th>
                  <th className="p-2 text-right">Cycles</th>
                  <th className="p-2 text-right">Small</th>
                  <th className="p-2 text-right">Avg gap ₹</th>
                  <th className="p-2 text-right">Max gap ₹</th>
                  <th className="p-2 text-right">Avg gap %</th>
                  <th className="p-2 text-right">Max gap %</th>
                  <th className="p-2 text-right">Avg duration</th>
                  <th className="p-2 text-right">Avg speed ₹/s</th>
                  <th className="p-2 text-right">Entries / exits</th>
                </tr>
              </thead>
              <tbody>
                {data.summary.map((s) => (
                  <tr key={s.symbol} onClick={() => setSymbol(s.symbol)} className={cn("cursor-pointer border-b border-border tabular-nums hover:bg-surface-2", s.symbol === sel && "bg-surface-2")}>
                    <td className="p-2 font-medium">{s.symbol}</td>
                    <td className="p-2 text-right">{s.cycles}{s.open ? <span className="text-muted"> ({s.open} running)</span> : null}</td>
                    <td className="p-2 text-right">{s.small}</td>
                    <td className="p-2 text-right">{f(s.avgGap)}</td>
                    <td className="p-2 text-right">{f(s.maxGap)}</td>
                    <td className="p-2 text-right">{f(s.avgGapPct)}%</td>
                    <td className="p-2 text-right">{f(s.maxGapPct)}%</td>
                    <td className="p-2 text-right">{dur(s.avgDurationSec)}</td>
                    <td className="p-2 text-right">{f(s.avgGapSpeed, 3)}</td>
                    <td className="p-2 text-right">{s.entries} / {s.exits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted">
            A cycle runs from one circle to the next. Gap = top leg − bottom leg of the cycle, per share; gap % = max gap as % of the average CE/PE premium at the max; speed = (max gap − gap at the circle) ÷ seconds to
            the max. Small = lasted under 180 s with a max gap under 2 round-trip costs (the memory filter&apos;s test). Averages count finished cycles. This is recorded data only: it changes no trading rule.
          </p>
        </section>
      )}
      {data && rows.length > 0 && (
        <section className="space-y-2" data-testid="cycles-list">
          <h2 className="text-sm font-medium">{sel} cycles (tap a row for entries, exits and holds)</h2>
          <div className="overflow-x-auto rounded-lg shadow-[var(--shadow-border)]">
            <table className="w-full min-w-[820px] text-xs">
              <thead className="text-left text-muted">
                <tr className="border-b border-border">
                  <th className="p-2">#</th><th className="p-2">Start</th><th className="p-2">End</th><th className="p-2 text-right">Duration</th>
                  <th className="p-2 text-right">Strike</th><th className="p-2">Top</th>
                  <th className="p-2 text-right">Max gap ₹</th><th className="p-2 text-right">Max gap %</th><th className="p-2 text-right">Speed ₹/s</th>
                  <th className="p-2">Flags</th><th className="p-2 text-right">Entries / exits</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c, i) => <CycleRow key={c.id} c={c} no={(c as CycleRec & { no?: number | null }).no ?? i + 1} open={open === c.id} toggle={() => setOpen(open === c.id ? null : c.id)} />)}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

function CycleRow({ c, no, open, toggle }: { c: CycleRec; no: number; open: boolean; toggle: () => void }) {
  const flags = [c.status === "open" ? "running" : "", c.small ? "small" : "", c.skippedSmall ? "skipped (small)" : c.skipped ? `skipped: ${c.skipped}` : "", c.dayType && c.dayType !== "normal" ? c.dayType : ""].filter(Boolean);
  return (
    <>
      <tr onClick={toggle} className={cn("cursor-pointer border-b border-border tabular-nums hover:bg-surface-2", c.events.length > 0 && "bg-surface-2/50")}>
        <td className="p-2">{no}</td>
        <td className="p-2">{clock(c.startTs)}</td>
        <td className="p-2">{c.status === "open" ? "…" : `${clock(c.endTs)}${c.endReason && c.endReason !== "circle" ? ` (${c.endReason})` : ""}`}</td>
        <td className="p-2 text-right">{dur(c.durationSec)}</td>
        <td className="p-2 text-right">{c.strike}</td>
        <td className={cn("p-2", c.topKind === "CE" ? "text-up" : "text-down")}>{c.topKind}</td>
        <td className="p-2 text-right">{f(c.maxGap)}</td>
        <td className="p-2 text-right">{f(c.maxGapPct)}%</td>
        <td className="p-2 text-right">{f(c.gapSpeed, 3)}</td>
        <td className="p-2 text-muted">{flags.join(" · ")}</td>
        <td className="p-2 text-right">{c.nEntries} / {c.nExits}</td>
      </tr>
      {open && (
        <tr className="border-b border-border bg-bg">
          <td colSpan={11} className="p-2">
            {c.events.length === 0 ? (
              <span className="text-muted">No entry in this cycle{c.skipped ? ` (${c.skipped})` : ""}.</span>
            ) : (
              <ul className="space-y-1">
                {c.events.map((e) => (
                  <li key={e.tradeId} className="tabular-nums">
                    <span className="font-medium">Trade {e.leg}</span> {e.kind} {e.strike}: <span className="text-up">entry</span> {clock(e.entryTs)} @ {e.entryPx.toFixed(2)} → hold {dur(e.holdSec)} →{" "}
                    {e.exitTs != null ? <><span className="text-down">exit</span> {clock(e.exitTs)} @ {e.exitPx?.toFixed(2) ?? "–"} ({e.exitWhy})</> : <span className="text-muted">still holding</span>}
                    {e.pnlReal != null ? <span className={e.pnlReal >= 0 ? "text-up" : "text-down"}> · real ₹{e.pnlReal.toFixed(0)}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
