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
                  <th className="p-2 text-right">Avg angle</th>
                  <th className="p-2 text-right">Peaks</th>
                  <th className="p-2 text-right">P3 in / P2 out</th>
                  <th className="p-2 text-right">P2 real ₹</th>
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
                    <td className="p-2 text-right">{s.avgRiseAngle == null ? "–" : `${Math.round(s.avgRiseAngle)}°`}</td>
                    <td className="p-2 text-right">{s.peaks}</td>
                    <td className="p-2 text-right">{s.entries3} / {s.exits2}</td>
                    <td className={cn("p-2 text-right", s.pnl2Real > 0 ? "text-up" : s.pnl2Real < 0 ? "text-down" : "")}>{s.exits2 ? f(s.pnl2Real, 0) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted">
            A cycle runs from one circle to the next. Gap = top leg − bottom leg of the cycle, per share; gap % = max gap as % of the average CE/PE premium at the max; speed = (max gap − gap at the circle) ÷ seconds to
            the max. Small = lasted under 180 s with a max gap under 2 round-trip costs (the memory filter&apos;s test). Averages count finished cycles. Angle (v5, information only) = how steeply the gap widened from the cross to the peak, in % of the premium per minute (10 %/min = 45°), so it does not depend on chart zoom. P3 in / P2 out = the v5 paper buys at point 3 and sells at point 2 in these cycles; P2 real ₹ = the real P&L (bid/ask fills and charges) of those sells. This is recorded data only: it changes no trading rule.
          </p>
        </section>
      )}
      {data && data.perDay.length > 0 && (
        <section className="space-y-2" data-testid="cycles-per-day">
          <h2 className="text-sm font-medium">Per day (all instruments)</h2>
          <div className="overflow-x-auto rounded-lg shadow-[var(--shadow-border)]">
            <table className="w-full min-w-[640px] text-xs">
              <thead className="text-left text-muted">
                <tr className="border-b border-border">
                  <th className="p-2">Day</th><th className="p-2 text-right">Cycles</th><th className="p-2 text-right">Peaks</th><th className="p-2 text-right">Avg angle</th>
                  <th className="p-2 text-right">Avg gap ₹</th><th className="p-2 text-right">Avg gap %</th><th className="p-2 text-right">P3 in / P2 out</th><th className="p-2 text-right">P2 real ₹</th>
                </tr>
              </thead>
              <tbody>
                {data.perDay.map((d) => (
                  <tr key={d.day} onClick={() => setDay(d.day)} className={cn("cursor-pointer border-b border-border tabular-nums hover:bg-surface-2", d.day === day && "bg-surface-2")}>
                    <td className="p-2">{d.day}</td>
                    <td className="p-2 text-right">{d.cycles}</td>
                    <td className="p-2 text-right">{d.peaks}</td>
                    <td className="p-2 text-right">{d.avgAngle == null ? "–" : `${Math.round(d.avgAngle)}°`}</td>
                    <td className="p-2 text-right">{d.avgGap == null ? "–" : f(d.avgGap)}</td>
                    <td className="p-2 text-right">{d.avgGapPct == null ? "–" : `${f(d.avgGapPct)}%`}</td>
                    <td className="p-2 text-right">{d.entries3} / {d.exits2}</td>
                    <td className={cn("p-2 text-right", d.pnl2Real > 0 ? "text-up" : d.pnl2Real < 0 ? "text-down" : "")}>{d.exits2 ? f(d.pnl2Real, 0) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
                  <th className="p-2 text-right">To peak</th><th className="p-2 text-right">Angle</th><th className="p-2 text-right">Close ₹/s</th>
                  <th className="p-2">P3 entry</th><th className="p-2">P2 exit</th>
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
        <td className="p-2 text-right">{c.p23PeakTs != null ? dur(c.tMaxSec) : "–"}</td>
        <td className="p-2 text-right">{c.v5?.riseAngleDeg != null ? `${Math.round(c.v5.riseAngleDeg)}°` : "–"}</td>
        <td className="p-2 text-right">{c.v5?.closeRate != null ? f(c.v5.closeRate, 3) : "–"}</td>
        <td className="p-2">{c.v5?.entry3Ts != null ? <span className="text-up">{c.v5.entry3Kind} {clock(c.v5.entry3Ts)} @ {c.v5.entry3Px?.toFixed(2)}</span> : "–"}</td>
        <td className="p-2">{c.v5?.exit2Ts != null ? <span>{c.v5.exit2Kind} {clock(c.v5.exit2Ts)} @ {c.v5.exit2Px?.toFixed(2)} <span className={(c.v5.exit2PnlReal ?? 0) >= 0 ? "text-up" : "text-down"}>₹{c.v5.exit2PnlReal?.toFixed(0)}</span></span> : "–"}</td>
        <td className="p-2 text-muted">{flags.join(" · ")}</td>
        <td className="p-2 text-right">{c.nEntries} / {c.nExits}</td>
      </tr>
      {open && (
        <tr className="border-b border-border bg-bg">
          <td colSpan={16} className="p-2">
            {c.v5 ? (
              <p className="mb-1 tabular-nums text-muted">
                Cross @ {c.v5.crossPx.toFixed(2)} · peak {clock(c.p23PeakTs ?? null)} (confirmed {clock(c.p23Ts ?? null)}, θ ₹{c.v5.theta?.toFixed(2) ?? "–"}) · top {c.v5.peakTopPx?.toFixed(2) ?? "–"} / bottom {c.v5.peakBotPx?.toFixed(2) ?? "–"} ·
                rise {c.v5.riseAngleDeg != null ? `${c.v5.riseAngleDeg.toFixed(0)}°` : "–"} (gap ₹{c.v5.gapRate?.toFixed(3) ?? "–"}/s) · top leg {c.v5.topSlope?.toFixed(3) ?? "–"} ₹/s ({c.v5.topSlopePctMin?.toFixed(1) ?? "–"} %/min) · bottom leg {c.v5.botSlope?.toFixed(3) ?? "–"} ₹/s ({c.v5.botSlopePctMin?.toFixed(1) ?? "–"} %/min) ·
                closing ₹{c.v5.closeRate?.toFixed(3) ?? "–"}/s ({c.v5.closeAngleDeg != null ? `${c.v5.closeAngleDeg.toFixed(0)}°` : "–"})
              </p>
            ) : null}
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
