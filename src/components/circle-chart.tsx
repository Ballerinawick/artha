import { useEffect, useMemo, useRef, useState } from "react";
import { loadCircleDay, type CircleDay } from "@/lib/dhan/circle-api";
import { nextDelay, shortError, SingleFlight } from "@/lib/dhan/circle-poll";
import { atmLines, availableStrikes, checkTrades, circlesOf, clock, groupByCircle, paritySteps, replayDay, singleStrikeSteps, type Check, type Circle, type Step, type TapeLeg } from "@/lib/dhan/circle-chart";
import { cn } from "@/lib/utils";
import { nearestOnSegs, strikeAt, v5Marks, type PeakDetail } from "@/lib/dhan/cycle-points";
import { useLiveStream } from "@/lib/dhan/use-live";

/** Read-only chart: the CE and PE of the pair the paper strategy watches (NIFTY: the weekly parity ATM; 1-minute closes,
 *  1-second prices when zoomed in, and live prices streamed from the server), the v5 cycle points, angles, entries and
 *  exits, the old desk's circles (off by default) and the real Dhan fills. It never sends anything. */

type Win = { t0: number; t1: number };
type YWin = { lo: number; hi: number };
type Pt = { t: number; v: number };
type Tf = "1s" | "1m" | "5m" | "15m";
const TFS: Tf[] = ["1s", "1m", "5m", "15m"];
/** Smallest time window the zoom allows. */
const MIN_SPAN = 2 * 60_000;

const MINUTE = 60_000;
const SECONDS_SPAN = 2 * 60 * 60_000;
const H = 420;
const PAD = { l: 52, r: 12, t: 14, b: 26 };

function istDay(ts = Date.now()): string {
  return new Date(ts + (5 * 60 + 30) * 60_000).toISOString().slice(0, 10);
}

function dayStart(day: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) - (5 * 60 + 30) * 60_000;
}

function hm(ts: number): string {
  return clock(ts).slice(0, 5);
}

function money(v: number | null | undefined): string {
  return v == null ? "–" : v.toFixed(2);
}

function signed(v: number | null | undefined, digits = 2, unit = ""): string {
  if (v == null) return "–";
  const s = v.toFixed(digits);
  return `${v > 0 ? "+" : ""}${s}${unit}`;
}

/** Merge newer minutes (by contract and minute) into what we have. */
function mergeLegs(have: TapeLeg[], next: TapeLeg[], keepPx: boolean): TapeLeg[] {
  const map = new Map(have.map((leg) => [leg.securityId, { ...leg, minutes: [...leg.minutes] }]));
  for (const leg of next) {
    const cur = map.get(leg.securityId);
    if (!cur) {
      map.set(leg.securityId, { ...leg, minutes: [...leg.minutes] });
      continue;
    }
    const at = new Map(cur.minutes.map((row, i) => [row.t, i]));
    for (const row of leg.minutes) {
      const i = at.get(row.t);
      if (i == null) cur.minutes.push(row);
      else {
        const old = cur.minutes[i]!;
        cur.minutes[i] = { ...row, px: row.px ?? (keepPx ? old.px : null), bid: row.bid ?? (keepPx ? old.bid : null), ask: row.ask ?? (keepPx ? old.ask : null) };
      }
    }
    cur.minutes.sort((a, b) => a.t - b.t);
  }
  return [...map.values()];
}

export function CircleChart() {
  const [symbol, setSymbol] = useState<string>("NIFTY");
  const [tradeFilter, setTradeFilter] = useState<string>("ALL");
  const [day, setDay] = useState(istDay());
  const [data, setData] = useState<CircleDay | null>(null);
  const [legs, setLegs] = useState<TapeLeg[]>([]);
  const [win, setWin] = useState<Win | null>(null);
  const [yWin, setYWin] = useState<YWin | null>(null);
  const [tf, setTf] = useState<Tf>("1m");
  const [error, setError] = useState("");
  const [hover, setHover] = useState<number | null>(null);
  // The old desk's replay holds and its 1-minute circles do not line up with the live crosses: off by default.
  const [showReplay, setShowReplay] = useState(false);
  const [showDesk, setShowDesk] = useState(false);
  const [showCycles, setShowCycles] = useState(true);
  /** "auto" follows the live futures/strategy ATM strike; a number locks the chart end-to-end to that single strike. */
  const [strikeMode, setStrikeMode] = useState<StrikeMode>("auto");
  const [selectedCycleId, setSelectedCycleId] = useState<string | null>(null);
  const [width, setWidth] = useState(900);
  const box = useRef<HTMLDivElement>(null);
  const legsRef = useRef<TapeLeg[]>([]);
  legsRef.current = legs;
  const today = day === istDay();
  // Live CE/PE over Server-Sent Events (today only). A "mark" message (new paper trade or cycle) reloads the data now.
  const kickRef = useRef<() => void>(() => undefined);
  const live = useLiveStream(symbol, today, () => kickRef.current(), 500, strikeMode === "auto" ? null : strikeMode);
  const liveRef = useRef(live.status);
  liveRef.current = live.status;

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const measure = () => setWidth(Math.max(320, Math.round(node.getBoundingClientRect().width)));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    return () => ro.disconnect();
  }, []);

  // Day load (closes only), then live polling for today. One request at a time: a poll is skipped
  // while another is in flight, and the next one is scheduled only after the answer (no stacking).
  // A failed request shows one short line and is retried with backoff; the last good chart stays.
  useEffect(() => {
    let stop = false;
    let timer = 0;
    let failures = 0;
    let loaded = false;
    const flight = new SingleFlight();
    setLegs([]);
    setData(null);
    setWin(null);
    setYWin(null);
    setSelectedCycleId(null);
    setError("");
    const tick = async () => {
      if (stop) return;
      window.clearTimeout(timer);
      const last = Math.max(0, ...legsRef.current.flatMap((leg) => leg.minutes.map((row) => row.t)));
      const input = loaded
        ? { symbol, day, since: Math.max(0, last - MINUTE), from: last - MINUTE, to: last + 10 * MINUTE, days: false }
        : { symbol, day, since: 0, from: 0, to: 0, days: true };
      try {
        const out = await flight.run(() => loadCircleDay({ data: input }));
        if (stop || !out.ran) return;
        const res = out.value;
        failures = 0;
        setError("");
        setData((prev) => (res.days.length || !prev ? res : { ...res, days: prev.days }));
        setLegs((cur) => (loaded ? mergeLegs(cur, res.legs, true) : res.legs));
        loaded = true;
      } catch (err) {
        if (stop) return;
        failures += 1;
        setError(shortError(err));
      } finally {
        // Past days need no polling once loaded; a failed first load is retried until it works. While the live stream
        // runs, prices arrive by push and the stored minutes/marks refresh every 30 s; polling every 5 s only if it is down.
        if (!stop && (today || !loaded)) timer = window.setTimeout(() => void tick(), liveRef.current === "live" && loaded ? Math.max(30_000, nextDelay(failures)) : nextDelay(failures));
      }
    };
    kickRef.current = () => {
      if (!stop && loaded) void tick();
    };
    void tick();
    return () => {
      stop = true;
      kickRef.current = () => undefined;
      window.clearTimeout(timer);
    };
  }, [symbol, day, today]);

  // 1-second prices for a zoomed window (one request at a time; errors keep the closes view).
  const secFlight = useRef(new SingleFlight());
  useEffect(() => {
    if (!win || win.t1 - win.t0 > SECONDS_SPAN) return;
    let stop = false;
    const input = { symbol, day, since: win.t0 - MINUTE, from: win.t0 - MINUTE, to: win.t1, days: false };
    const timer = window.setTimeout(() => {
      void secFlight.current
        .run(() => loadCircleDay({ data: input }))
        .then((out) => {
          if (!stop && out.ran) setLegs((cur) => mergeLegs(cur, out.value.legs, true));
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [win?.t0, win?.t1, symbol, day]);

  const closesKey = legs.map((leg) => `${leg.securityId}:${leg.minutes.length}:${leg.minutes[leg.minutes.length - 1]?.close ?? 0}`).join("|");
  const model = useMemo(() => {
    if (!data || !legs.length) return null;
    // The replay sees closes only, so it never depends on what is zoomed in.
    const closes = legs.map((leg) => ({ ...leg, minutes: leg.minutes.map((row) => ({ t: row.t, close: row.close })) }));
    const until = today ? data.serverNow : undefined;
    const local = replayDay(closes, { lot: data.lot || 1, expiry: data.expiry, tune: data.tune, until, cut: data.cut });
    const steps = local.steps;
    // Trades: the server's replay (every stored 1 s price, so the exit watcher sees what it saw live);
    // the closes-only replay here is the fallback.
    const book = data.replay ? { ...local.book, trades: data.replay.trades } : local.book;
    const circles = circlesOf(closes, steps, data.tune, book.trades, data.cut);
    const checks = checkTrades(data.paper, circles, book.trades, data.fills);
    return { book, steps, circles, checks, server: !!data.replay };
  }, [closesKey, data]);

  const steps = model?.steps ?? [];
  // Fixed time axis: the whole session, 09:15 to 15:30 IST. Today's future stays empty.
  const full: Win = { t0: dayStart(day) + (9 * 60 + 15) * MINUTE, t1: dayStart(day) + (15 * 60 + 30) * MINUTE };
  const view = win ?? full;
  const symbols = data?.symbols?.length ? data.symbols : ["NIFTY"];

  const byId = useMemo(() => new Map(legs.map((leg) => [leg.securityId, leg])), [legs]);
  // Available strikes for this day (each has both CE and PE).
  const allStrikes = useMemo(() => availableStrikes(legs), [closesKey]);
  // Current ATM strike (auto mode follows this cleanly without stitching multiple strikes onto one chart).
  const atmStrike = useMemo(() => {
    if (today && live.snap) {
      const liveAtm = live.snap.atmStrike ?? live.snap.strike;
      if (liveAtm > 0 && (!allStrikes.length || allStrikes.includes(liveAtm))) return liveAtm;
    }
    if (data && symbol === "NIFTY") {
      const closes = legs.map((leg) => ({ ...leg, minutes: leg.minutes.map((row) => ({ t: row.t, close: row.close })) }));
      const pSteps = paritySteps(closes, today ? data.serverNow : undefined);
      if (pSteps.length) return pSteps[pSteps.length - 1]!.strike;
    }
    if (steps.length) return steps[steps.length - 1]!.strike;
    return allStrikes.length ? allStrikes[Math.floor(allStrikes.length / 2)]! : null;
  }, [today, live.snap?.atmStrike, live.snap?.strike, allStrikes, data, symbol, closesKey, steps]);
  const activeStrike = strikeMode === "auto" ? atmStrike : (allStrikes.includes(strikeMode) ? strikeMode : atmStrike);

  // Single-strike end-to-end chart: ONLY activeStrike's CE and PE for the entire day, never stitched.
  const drawSteps = useMemo(() => {
    if (!data || activeStrike == null) return [];
    const closes = legs.map((leg) => ({ ...leg, minutes: leg.minutes.map((row) => ({ t: row.t, close: row.close })) }));
    return singleStrikeSteps(closes, activeStrike, today ? data.serverNow : undefined);
  }, [activeStrike, closesKey, data, today]);
  const lines = useMemo(() => {
    const out = buildLines(drawSteps, byId, view);
    if (tf === "5m" || tf === "15m") {
      const ms = (tf === "5m" ? 5 : 15) * MINUTE;
      const open = dayStart(day) + (9 * 60 + 15) * MINUTE;
      return { ...out, ce: resample(out.ce, ms, open), pe: resample(out.pe, ms, open), ceSec: [], peSec: [] };
    }
    return out;
  }, [drawSteps, byId, view.t0, view.t1, tf, day]);
  const secOn = tf === "1s" || tf === "1m";
  const secMissing = tf === "1s" && view.t1 - view.t0 > SECONDS_SPAN;
  // Live tail: the forming minute's last price of the pair on screen, drawn at the server's "now".
  const tail = useMemo(() => {
    const lastStep = drawSteps[drawSteps.length - 1];
    if (!today || !data || !lastStep) return null;
    const at = (id: string) => {
      const leg = byId.get(id);
      const row = leg?.minutes[leg.minutes.length - 1];
      return row && row.t >= lastStep.t - MINUTE ? row.close : null;
    };
    const ce = at(lastStep.ceId);
    const pe = at(lastStep.peId);
    const snap = live.snap;
    if (live.status === "live" && snap && snap.strike === lastStep.strike && (snap.ce || snap.pe)) {
      // Streamed: the newest CE and PE prices of this pair, at their own tick time.
      return { t: Math.max(lastStep.t, snap.ce?.t ?? 0, snap.pe?.t ?? 0), ce: snap.ce?.ltp ?? ce, pe: snap.pe?.ltp ?? pe, from: lastStep };
    }
    if (ce == null && pe == null) return null;
    return { t: Math.max(lastStep.t, data.serverNow), ce, pe, from: lastStep };
  }, [drawSteps, byId, today, data, live.snap, live.status]);
  // Streamed points since the last stored close of the pair on screen (drawn as the live end of both lines).
  const liveTrace = useMemo(() => {
    const lastStep = drawSteps[drawSteps.length - 1];
    if (!today || !lastStep || live.status !== "live") return { ce: [] as Pt[], pe: [] as Pt[] };
    const pts = live.points.filter((p) => p.strike === lastStep.strike && p.t > lastStep.t);
    return {
      ce: [...(lastStep.ce != null ? [{ t: lastStep.t, v: lastStep.ce }] : []), ...pts.filter((p) => p.ce != null).map((p) => ({ t: p.t, v: p.ce! }))],
      pe: [...(lastStep.pe != null ? [{ t: lastStep.t, v: lastStep.pe }] : []), ...pts.filter((p) => p.pe != null).map((p) => ({ t: p.t, v: p.pe! }))],
    };
  }, [drawSteps, live.points, live.status, today]);

  // What is drawn: 1s / 1m show the CE and PE LTP (1-second prices, the 1-minute close only where no 1-second price is
  // stored, e.g. the full-day view) plus the live streamed end. 5m / 15m show one resampled CE and PE line, with the
  // live end joined onto it. Lines break at every ATM strike change.
  const ltp = useMemo(() => (secOn ? ltpLines(drawSteps, byId) : { ce: lines.ce, pe: lines.pe }), [secOn, drawSteps, byId, lines, closesKey]);
  const drawn = useMemo(() => {
    const join = (segs: Pt[][], live: Pt[]) => {
      if (!live.length) return segs;
      const out = segs.map((s) => [...s]);
      const last = out[out.length - 1];
      if (!last) return [live];
      const end = last[last.length - 1]!.t;
      last.push(...live.filter((p) => p.t > end));
      return out;
    };
    return { ce: join(ltp.ce, liveTrace.ce), pe: join(ltp.pe, liveTrace.pe) };
  }, [ltp, liveTrace]);
  const tailPts: Pt[] = tail ? [...(tail.ce != null ? [{ t: tail.t, v: tail.ce }] : []), ...(tail.pe != null ? [{ t: tail.t, v: tail.pe }] : [])] : [];
  const visible = [...drawn.ce, ...drawn.pe, tailPts].flat().filter((p) => p.t >= view.t0 && p.t <= view.t1);
  const cycleCycles = showCycles ? (data?.cycleMarks?.cycles ?? []) : [];
  const cycleTrades = showCycles ? (data?.cycleMarks?.trades ?? []).filter((t) => t.ruleVer === "v5") : [];
  const nowEdge = today && data ? Math.min(view.t1, data.serverNow) : view.t1;
  const yVals = [
    ...visible.map((p) => p.v),
  ].filter((v) => Number.isFinite(v));
  const lo = yVals.length ? Math.min(...yVals) : 0;
  const hi = yVals.length ? Math.max(...yVals) : 1;
  const padY = Math.max(1, (hi - lo) * 0.08);
  // Manual y range (axis drag / vertical pan) wins over the automatic one until Reset.
  const y0 = yWin ? yWin.lo : lo - padY;
  const y1 = yWin ? yWin.hi : hi + padY;
  const plotW = width - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;
  const x = (t: number) => PAD.l + ((t - view.t0) / (view.t1 - view.t0)) * plotW;
  const y = (v: number) => PAD.t + (1 - (v - y0) / (y1 - y0)) * plotH;
  const path = (seg: Pt[]) => seg.filter((p) => p.t >= view.t0 - 5 * MINUTE && p.t <= view.t1 + 5 * MINUTE).map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");

  // Old desk circles (1-minute closes): only on request, filtered strictly to the displayed strike.
  const circles = showDesk ? (model?.circles ?? []).filter((c) => c.t >= view.t0 && c.t <= view.t1 && (activeStrike == null || c.strike === activeStrike)) : [];
  // Strictly filter all v5 crosses, 2/3 peaks, angles, and 3-in / 2-out marks to the currently displayed strike.
  const marks5 = v5Marks(cycleCycles, view, { lineStrike: (t) => strikeAt(drawSteps, t), lineAt: (k, t) => nearestOnSegs(k === "CE" ? drawn.ce : drawn.pe, t), trades: cycleTrades, strikeFilter: activeStrike });
  const liveGapActive = today && live.snap?.gap && live.snap.gap.status !== "idle" && (activeStrike == null || live.snap.gap.strike === activeStrike) ? live.snap.gap : null;
  // Merge any freshly-confirmed live sub-peaks from SSE before the 5s cycle_log DB flush completes.
  const allSubPeaks = useMemo(() => {
    const out = [...marks5.subPeaks];
    if (!liveGapActive || !liveGapActive.subPeaks?.length) return out;
    const latestCycleId = marks5.peaks[marks5.peaks.length - 1]?.cycleId ?? "";
    const topKind = liveGapActive.topKind ?? "PE";
    for (const sp of liveGapActive.subPeaks) {
      if (sp.peakTs < view.t0 || sp.peakTs > view.t1) continue;
      if (out.some((x) => x.label2 === sp.label2 && Math.abs(x.t - sp.peakTs) <= 5000)) continue;
      out.push({
        key: `live|sp|${sp.index}|${sp.peakTs}`,
        cycleId: latestCycleId,
        t: sp.peakTs,
        top: sp.topPx,
        bot: sp.botPx,
        topKind,
        label2: sp.label2,
        label3: sp.label3,
        gap: sp.gap,
        title: `${sp.label2}/${sp.label3}: gap ₹${sp.gap.toFixed(2)} · peak ${clock(sp.peakTs)} · conf ${clock(sp.confTs)}${sp.addDone && sp.fillPx != null ? ` · +1 lot @ ₹${sp.fillPx.toFixed(2)}` : ""}`,
      });
    }
    return out.sort((a, b) => a.t - b.t);
  }, [marks5.subPeaks, marks5.peaks, liveGapActive, view.t0, view.t1]);
  const selectedPeak = useMemo(() => (selectedCycleId ? marks5.peaks.find((p) => p.cycleId === selectedCycleId)?.detail ?? null : null), [selectedCycleId, marks5.peaks]);
  // Cycle marks: small circles (cross, point 2, point 3, 2.1/3.1), the ∠ total, gap ₹ labels, ▲ 3 in and ▼ 2 out.
  // Labels take the first free spot inside the plot (never clipped, never overlapping at phone width); any label that
  // fits nowhere is omitted (its mark keeps the full text as a tooltip / tap title).
  const lay = useMemo(() => {
    const bounds = { x0: PAD.l + 1, x1: width - PAD.r - 1, y0: PAD.t + 1, y1: PAD.t + plotH - 1 };
    const obstacles: Box[] = [];
    for (const m of marks5.crosses) obstacles.push({ x: x(m.t) - 5, y: y(m.px) - 5, w: 10, h: 10 });
    for (const m of marks5.peaks) obstacles.push({ x: x(m.t) - 6, y: y(m.top) - 6, w: 12, h: 12 }, { x: x(m.t) - 6, y: y(m.bot) - 6, w: 12, h: 12 });
    for (const sp of allSubPeaks) obstacles.push({ x: x(sp.t) - 11, y: y(sp.top) - 7, w: 22, h: 14 }, { x: x(sp.t) - 11, y: y(sp.bot) - 7, w: 22, h: 14 });
    if (tail && tail.t >= view.t0 && tail.t <= view.t1) {
      const tx = x(tail.t);
      if (tail.ce != null) obstacles.push({ x: tx - 3, y: y(tail.ce) - 14, w: 46, h: 16 });
      if (tail.pe != null) obstacles.push({ x: tx - 3, y: y(tail.pe) - 2, w: 46, h: 16 });
    }
    // ▲ just below the point 3 circle, ▼ just above the point 2 circle (the same moment: the exit of one leg and the entry of the next)
    const tris = marks5.acts.map((a) => ({ key: a.key, cycleId: a.cycleId, up: a.up, cx: x(a.t), cy: a.up ? y(a.y) + 11 : y(a.y) - 11, leg: a.kind, tag: a.tag, title: a.title, point: a.point }));
    for (const q of tris) obstacles.push({ x: q.cx - 5, y: q.cy - 5, w: 10, h: 10 });
    const items: LabelItem[] = [];
    // Live right-edge gap label (highest priority so current live gap is always readable)
    if (liveGapActive && tail && tail.ce != null && tail.pe != null && tail.t >= view.t0 && tail.t <= view.t1) {
      const txt = `₹${Math.abs(tail.ce - tail.pe).toFixed(1)}`;
      const w = txt.length * 5.4 + 4, h = 11;
      const tx = x(tail.t), ym = (y(tail.ce) + y(tail.pe)) / 2 - 5;
      items.push({ key: "live|gap", w, h, cands: [{ x: tx + 5, y: ym }, { x: tx - w - 5, y: ym }, { x: tx - w - 5, y: ym - 13 }, { x: tx - w - 5, y: ym + 13 }] });
    }
    // Locked 2-3 gap labels and 2.1-3.1 sub-peak gap labels
    for (const m of [...marks5.peaks].sort((a, b) => a.t - b.t)) {
      const px = x(m.t), yTop = y(m.top), yBot = y(m.bot);
      if (Math.abs(yBot - yTop) > 16) {
        const txt = `₹${m.detail.maxGap.toFixed(1)}`;
        const w = txt.length * 5.2 + 2, h = 11, ym = (yTop + yBot) / 2 - 5;
        items.push({ key: `${m.key}|gap`, w, h, cands: [{ x: px + 5, y: ym }, { x: px - w - 5, y: ym }, { x: px + 5, y: ym - 13 }, { x: px + 5, y: ym + 13 }, { x: px - w - 5, y: ym - 13 }] });
      }
    }
    for (const sp of allSubPeaks) {
      const px = x(sp.t), yTop = y(sp.top), yBot = y(sp.bot);
      if (Math.abs(yBot - yTop) > 16) {
        const txt = `₹${sp.gap.toFixed(1)}`;
        const w = txt.length * 5.2 + 2, h = 11, ym = (yTop + yBot) / 2 - 5;
        items.push({ key: `${sp.key}|gap`, w, h, cands: [{ x: px + 5, y: ym }, { x: px - w - 5, y: ym }, { x: px + 5, y: ym - 13 }, { x: px + 5, y: ym + 13 }, { x: px - w - 5, y: ym - 13 }] });
      }
    }
    // Forming widest-point label (when separate from live right edge)
    if (liveGapActive && (liveGapActive.status === "forming" || liveGapActive.status === "forming_sub") && liveGapActive.tMax != null && liveGapActive.topPeak != null && liveGapActive.botPeak != null && liveGapActive.tMax >= view.t0 && liveGapActive.tMax <= view.t1) {
      const fx = x(liveGapActive.tMax);
      const nearTail = tail != null && Math.abs(fx - x(tail.t)) <= 6;
      if (!nearTail) {
        const txt = `Forming ₹${liveGapActive.maxGap.toFixed(1)}`;
        const w = txt.length * 5.2 + 2, h = 11, ym = (y(liveGapActive.topPeak) + y(liveGapActive.botPeak)) / 2 - 5;
        items.push({ key: "forming|gap", w, h, cands: [{ x: fx + 7, y: ym }, { x: fx - w - 7, y: ym }, { x: fx + 7, y: ym - 13 }, { x: fx - w - 7, y: ym - 13 }] });
      }
    }
    for (const m of [...marks5.peaks].filter((m) => m.label).sort((a, b) => a.t - b.t)) {
      const w = (m.label ?? "").length * 5.4 + 2, h = 11, px = x(m.t), py = y(m.top);
      items.push({ key: m.key, w, h, cands: [{ x: px + 8, y: py - 15 }, { x: px + 8, y: py + 3 }, { x: px - w - 8, y: py - 15 }, { x: px - w - 8, y: py + 3 }, { x: px - w / 2, y: py - 26 }] });
    }
    for (const q of tris) {
      const w = q.tag.length * 5.2 + 2, h = 11;
      items.push({ key: q.key, w, h, cands: q.up
        ? [{ x: q.cx + 7, y: q.cy - 2 }, { x: q.cx - w - 7, y: q.cy - 2 }, { x: q.cx - w / 2, y: q.cy + 6 }]
        : [{ x: q.cx + 7, y: q.cy - 9 }, { x: q.cx - w - 7, y: q.cy - 9 }, { x: q.cx - w / 2, y: q.cy - 18 }] });
    }
    return { tris, spots: placeFirstFit(items, obstacles, bounds) };
  }, [marks5, allSubPeaks, liveGapActive, tail, view.t0, view.t1, width, y0, y1]);
  const right = width - PAD.r;
  const markText = new Set(
    [...placeLabels(lines.strikeMarks, (m) => ({ x: x(m.t) + 4, y: 0, w: `@${m.strike}`.length * 6 + 8, h: 12 }))].map((m) => m.t),
  );
  const circleText = new Set(
    [...placeLabels(
      [...circles].sort((a, b) => a.t - b.t).filter((c) => c.status === "entered" || c.status === "confirmed"),
      (c) => {
        // Phone width: marks only (tap a circle for its details); the text would cover the lines.
        if (width < 640) return null;
        const w = `${clock(c.t)} ${c.strike} CE/PE ${c.price.toFixed(2)}`.length * 5.8;
        const cx = x(c.t);
        return { x: cx + 150 > right ? cx - 9 - w : cx + 9, y: y(c.price) - 19, w, h: 12 };
      },
    )].map((c) => c.id),
  );
  const replay = (model?.book.trades ?? []).filter((t) => activeStrike == null || t.buy.strike === activeStrike);
  const hoverStep = hover == null ? null : nearestStep(drawSteps, hover);

  function zoomTo(t0: number, t1: number) {
    const lo = full.t0;
    const hiT = full.t1 + 30 * MINUTE;
    let span = Math.min(hiT - lo, Math.max(MIN_SPAN, t1 - t0));
    let a = t0 + (t1 - t0 - span) / 2;
    if (a < lo) a = lo;
    if (a + span > hiT) a = hiT - span;
    span = Math.min(span, hiT - a);
    setWin({ t0: a, t1: a + span });
  }
  function resetView() {
    setWin(null);
    setYWin(null);
  }

  // Gestures: wheel / pinch zoom time, drag pans (time and price), drag on the price axis stretches
  // prices, drag on the time axis stretches time. Reset puts both back.
  const svgRef = useRef<SVGSVGElement>(null);
  const hasData = data != null;
  const geo = useRef({ view, y0, y1, plotW, plotH, zoomTo, setYWin });
  geo.current = { view, y0, y1, plotW, plotH, zoomTo, setYWin };
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<null | { mode: "pan" | "x" | "y" | "pinch"; x: number; y: number; view: Win; y0: number; y1: number; dist: number; mid: number; moved: boolean }>(null);
  useEffect(() => {
    const node = svgRef.current;
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const g = geo.current;
      const rect = node.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const factor = Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * 0.0015)));
      if (px < PAD.l) {
        const mid = (g.y0 + g.y1) / 2;
        const half = ((g.y1 - g.y0) / 2) * factor;
        g.setYWin({ lo: mid - half, hi: mid + half });
        return;
      }
      const at = g.view.t0 + ((px - PAD.l) / g.plotW) * (g.view.t1 - g.view.t0);
      g.zoomTo(at - (at - g.view.t0) * factor, at + (g.view.t1 - at) * factor);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [hasData]);

  function local(e: React.PointerEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function timeAt(px: number, v: Win = view) {
    return v.t0 + ((px - PAD.l) / plotW) * (v.t1 - v.t0);
  }
  function onDown(e: React.PointerEvent<SVGSVGElement>) {
    const p = local(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, p);
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      gesture.current = { mode: "pinch", x: p.x, y: p.y, view, y0, y1, dist: Math.max(10, Math.abs(a.x - b.x)), mid: timeAt((a.x + b.x) / 2), moved: true };
      return;
    }
    const mode = p.x < PAD.l ? "y" : p.y > PAD.t + plotH ? "x" : "pan";
    gesture.current = { mode, x: p.x, y: p.y, view, y0, y1, dist: 0, mid: 0, moved: false };
  }
  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const p = local(e);
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, p);
    const g = gesture.current;
    if (!g) {
      if (p.x < PAD.l || p.x > width - PAD.r) return setHover(null);
      return setHover(timeAt(p.x));
    }
    const dx = p.x - g.x;
    const dy = p.y - g.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
    if (!g.moved) return;
    const span = g.view.t1 - g.view.t0;
    if (g.mode === "pinch" && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const ratio = g.dist / Math.max(10, Math.abs(a.x - b.x));
      const next = span * ratio;
      const frac = (g.mid - g.view.t0) / span;
      zoomTo(g.mid - next * frac, g.mid + next * (1 - frac));
    } else if (g.mode === "pan") {
      const dt = (-dx / plotW) * span;
      zoomTo(g.view.t0 + dt, g.view.t1 + dt);
      if (Math.abs(dy) > 6 || yWin) {
        const dv = (dy / plotH) * (g.y1 - g.y0);
        setYWin({ lo: g.y0 + dv, hi: g.y1 + dv });
      }
    } else if (g.mode === "x") {
      const next = span * Math.exp(-dx / 160);
      const mid = (g.view.t0 + g.view.t1) / 2;
      zoomTo(mid - next / 2, mid + next / 2);
    } else if (g.mode === "y") {
      const mid = (g.y0 + g.y1) / 2;
      const half = ((g.y1 - g.y0) / 2) * Math.exp(dy / 160);
      setYWin({ lo: mid - half, hi: mid + half });
    }
  }
  function onUp(e: React.PointerEvent<SVGSVGElement>) {
    const p = local(e);
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (g && !g.moved && g.mode === "pan" && p.x >= PAD.l && p.x <= width - PAD.r) setHover(timeAt(p.x)); // a tap shows the values
    if (pointers.current.size === 0) gesture.current = null;
    else if (g?.mode === "pinch") {
      const [rest] = [...pointers.current.values()] as [{ x: number; y: number }];
      gesture.current = { mode: "pan", x: rest.x, y: rest.y, view, y0, y1, dist: 0, mid: 0, moved: true };
    }
  }
  function zoomSpan(span: number) {
    const end = today ? full.t1 : view.t1;
    zoomTo(end - span, end);
  }
  function shift(dir: number) {
    const span = view.t1 - view.t0;
    zoomTo(view.t0 + dir * span * 0.5, view.t1 + dir * span * 0.5);
  }

  const ticksX = timeTicks(view);
  const ticksY = priceTicks(y0, y1);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {symbols.map((s) => (
          <button key={s} type="button" onClick={() => setSymbol(s)} className={cn("h-9 rounded-full px-4 text-sm", s === symbol ? "bg-accent text-accent-fg" : "text-muted shadow-[var(--shadow-border)] hover:text-fg")}>
            {symbolLabel(s)}
          </button>
        ))}
        <select value={day} onChange={(e) => setDay(e.target.value)} className="h-9 rounded-full bg-surface px-3 text-sm shadow-[var(--shadow-border)]">
          {[...new Set([istDay(), ...(data?.days ?? [])])].map((d) => (
            <option key={d} value={d}>
              {d}
              {d === istDay() ? " (today)" : ""}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-1">
          <ZoomButton onClick={resetView} on={!win && !yWin}>Day</ZoomButton>
          <ZoomButton onClick={() => zoomSpan(60 * MINUTE)}>1h</ZoomButton>
          <ZoomButton onClick={() => zoomSpan(30 * MINUTE)}>30m</ZoomButton>
          <ZoomButton onClick={() => shift(-1)}>◀</ZoomButton>
          <ZoomButton onClick={() => shift(1)}>▶</ZoomButton>
          <ZoomButton onClick={resetView}>Reset</ZoomButton>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="Timeframe">
          {TFS.map((t) => (
            <ZoomButton key={t} onClick={() => setTf(t)} on={tf === t}>
              {t === "1s" ? "1s/tick" : t}
            </ZoomButton>
          ))}
        </div>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" checked={showReplay} onChange={(e) => setShowReplay(e.target.checked)} />
          Desk replay
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted" title="The old desk's 1-minute circles (amber/grey). They come from 1-minute closes on the desk ATM and do not line up with the live crosses.">
          <input type="checkbox" checked={showDesk} onChange={(e) => setShowDesk(e.target.checked)} />
          Old desk circles
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted" title="Cycle points 1 / 2 / 3 / 4, the live crosses, the angle of expansion, v5 entries and exits and the holding band (paper)">
          <input type="checkbox" checked={showCycles} onChange={(e) => setShowCycles(e.target.checked)} />
          Cycles
        </label>
        <select
          value={strikeMode === "auto" ? "auto" : String(activeStrike ?? "auto")}
          onChange={(e) => {
            const v = e.target.value;
            setSelectedCycleId(null);
            setStrikeMode(v === "auto" ? "auto" : Number(v));
          }}
          aria-label="Strike selector"
          data-testid="strike-select"
          title="Auto follows the live ATM strike cleanly end-to-end; pick any strike to lock the chart to that single strike."
          className="h-9 rounded-full bg-surface px-3 text-sm shadow-[var(--shadow-border)]"
        >
          <option value="auto">Auto (ATM{atmStrike != null ? ` · ${atmStrike}` : ""})</option>
          {allStrikes.map((s) => (
            <option key={s} value={String(s)}>
              {s}{s === atmStrike ? " · ATM" : ""}
            </option>
          ))}
        </select>
        {activeStrike != null ? (
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs font-medium tabular-nums" data-active-strike={activeStrike}>
            {activeStrike} CE / PE · {strikeMode === "auto" ? "Auto ATM" : "Manual"}
          </span>
        ) : null}
        {today ? (
          <span className={cn("rounded-full bg-surface-2 px-2.5 py-1 text-xs", live.status === "live" ? "text-up" : "text-warn")} data-live-status={live.status}>
            {live.status === "live" ? "Live · streaming" : live.status === "connecting" ? "Live · connecting…" : "Live stream down · polling every 5 s"}
          </span>
        ) : null}
        {today && live.snap ? (
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs tabular-nums" data-live-px="1">
            {live.snap.strike} <span className="text-up">CE {money(live.snap.ce?.ltp)}</span> · <span className="text-down">PE {money(live.snap.pe?.ltp)}</span>
          </span>
        ) : null}
        {today && live.snap?.gap ? (
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs tabular-nums" data-live-gap="1">
            Gap <span className="font-medium">₹{live.snap.gap.currentGap.toFixed(1)}</span> · Widest <span className="font-medium text-warn">₹{live.snap.gap.maxGap.toFixed(1)}</span>{" "}
            <span className={live.snap.gap.status === "locked" ? "text-up" : "text-warn"}>
              ({live.snap.gap.status === "forming" ? "Forming ②/③" : live.snap.gap.status === "forming_sub" ? `Forming 2.${live.snap.gap.subIndex}/3.${live.snap.gap.subIndex}` : "Locked ②/③"})
            </span>
          </span>
        ) : null}
        {data?.dataSource === "1m" ? (
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs text-warn" data-data-source="1m">
            1-min Dhan history (1 s ticks unavailable)
          </span>
        ) : null}
        {expiryNote(symbol, live.snap?.expiry || data?.optionExpiry || data?.expiry || "") ? (
          <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs text-muted">{expiryNote(symbol, live.snap?.expiry || data?.optionExpiry || data?.expiry || "")}</span>
        ) : null}
        {secMissing ? <span className="rounded-full bg-surface-2 px-2.5 py-1 text-xs text-warn">1 s needs a window of 2 h or less: zoom in</span> : null}
      </div>

      <div ref={box} className="relative rounded-lg bg-surface shadow-[var(--shadow-border)]">
        {error ? <p className="px-4 pt-3 text-xs text-warn" role="status">{error}</p> : null}
        {!data ? <p className="p-4 text-sm text-muted">Loading…</p> : null}
        {data && !steps.length ? (
          <p className="px-4 pt-3 text-xs text-muted">No stored candles for this instrument and day yet. Recording starts with the desk's feed at 09:08 IST.</p>
        ) : null}
        {data ? (
          <svg
            ref={svgRef}
            width={width}
            height={H}
            className="block cursor-grab touch-none select-none active:cursor-grabbing"
            data-testid="circle-svg"
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onPointerLeave={(e) => {
              // Touch: the values of a tap stay up after the finger lifts.
              if (e.pointerType !== "mouse") return;
              if (gesture.current) onUp(e);
              else setHover(null);
            }}
          >
            {/* Axis gutters: drag to stretch (price on the left, time at the bottom). */}
            <rect x={0} y={PAD.t} width={PAD.l} height={plotH} fill="transparent" style={{ cursor: "ns-resize" }} />
            <rect x={PAD.l} y={PAD.t + plotH} width={plotW} height={PAD.b} fill="transparent" style={{ cursor: "ew-resize" }} />
            <defs>
              <clipPath id="circle-plot">
                <rect x={PAD.l} y={PAD.t} width={plotW} height={plotH} />
              </clipPath>
              {/* Desk-replay holds: hatched + outlined, so they never look like the solid cycle-speed hold bands. */}
              <pattern id="desk-hatch-ce" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--color-up)" strokeOpacity="0.35" strokeWidth="1.2" />
              </pattern>
              <pattern id="desk-hatch-pe" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" stroke="var(--color-down)" strokeOpacity="0.35" strokeWidth="1.2" />
              </pattern>
              <marker id="gap-arrow-up" viewBox="0 0 8 8" refX="4" refY="2" markerWidth="6" markerHeight="6" orient="0">
                <path d="M1,7 L4,1 L7,7" fill="none" stroke="var(--color-warn)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </marker>
              <marker id="gap-arrow-down" viewBox="0 0 8 8" refX="4" refY="6" markerWidth="6" markerHeight="6" orient="0">
                <path d="M1,1 L4,7 L7,1" fill="none" stroke="var(--color-warn)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </marker>
            </defs>
            {ticksY.map((v) => (
              <g key={`y${v}`}>
                <line x1={PAD.l} x2={width - PAD.r} y1={y(v)} y2={y(v)} stroke="var(--color-border)" />
                <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill="var(--color-subtle)">{v.toFixed(0)}</text>
              </g>
            ))}
            {ticksX.map((t) => (
              <text key={`x${t}`} x={x(t)} y={H - 8} textAnchor="middle" fontSize="10" fill="var(--color-subtle)">{hm(t)}</text>
            ))}
            <g clipPath="url(#circle-plot)">
              {showReplay
                ? replay.map((t) => (
                    <rect key={`r${t.id}`} x={x(t.entryTs)} y={PAD.t} width={Math.max(1, x(t.exitTs ?? (today && data ? Math.min(view.t1, data.serverNow) : view.t1)) - x(t.entryTs))} height={plotH}
                      fill={t.buy.type === "CE" ? "url(#desk-hatch-ce)" : "url(#desk-hatch-pe)"} stroke={t.buy.type === "CE" ? "var(--color-up)" : "var(--color-down)"}
                      strokeOpacity="0.45" strokeDasharray="4 3" data-desk-hold={t.id} />
                  ))
                : null}
              {lines.strikeMarks.map((m) => (
                <g key={`s${m.t}`} data-strike-switch={m.strike}>
                  {markText.has(m.t) ? <text x={x(m.t) + 4} y={PAD.t + 10} fontSize="10" fill="var(--color-muted)">@{m.strike}</text> : null}
                </g>
              ))}
              {drawn.ce.map((seg, i) => (seg.length > 1 ? <path key={`c${i}`} d={path(seg)} stroke="var(--color-up)" strokeWidth={1.6} fill="none" data-ltp-line="ce" /> : seg.length ? <circle key={`c${i}`} cx={x(seg[0]!.t)} cy={y(seg[0]!.v)} r="2" fill="var(--color-up)" /> : null))}
              {drawn.pe.map((seg, i) => (seg.length > 1 ? <path key={`p${i}`} d={path(seg)} stroke="var(--color-down)" strokeWidth={1.6} fill="none" data-ltp-line="pe" /> : seg.length ? <circle key={`p${i}`} cx={x(seg[0]!.t)} cy={y(seg[0]!.v)} r="2" fill="var(--color-down)" /> : null))}
              {tail ? (
                <g>
                  {/* Latest CE / PE LTP: a dot and its value only (no straight tail line). */}
                  {tail.ce != null ? <circle cx={x(tail.t)} cy={y(tail.ce)} r="3" fill="var(--color-up)" /> : null}
                  {tail.pe != null ? <circle cx={x(tail.t)} cy={y(tail.pe)} r="3" fill="var(--color-down)" /> : null}
                  {tail.ce != null ? <text x={x(tail.t) + 5} y={y(tail.ce) - 4} fontSize="10" fill="var(--color-up)">{tail.ce.toFixed(2)}</text> : null}
                  {tail.pe != null ? <text x={x(tail.t) + 5} y={y(tail.pe) + 11} fontSize="10" fill="var(--color-down)">{tail.pe.toFixed(2)}</text> : null}
                </g>
              ) : null}
              {circles.map((c) => <CircleMark key={c.id} c={c} x={x(c.t)} y={y(c.price)} right={width - PAD.r} label={circleText.has(c.id)} />)}
              {showCycles ? (
                <g data-v5-marks="1">
                  {marks5.crosses.map((m) => (
                    <g key={m.key} data-cross-mark="1">
                      <title>{m.title}</title>
                      <circle cx={x(m.t)} cy={y(m.px)} r="4" fill="var(--color-bg)" fillOpacity="0.6" stroke="var(--color-fg)" strokeWidth="1.4" />
                    </g>
                  ))}
                  {marks5.peaks.map((m) => {
                    const topC = m.topKind === "CE" ? "var(--color-up)" : "var(--color-down)";
                    const botC = m.topKind === "CE" ? "var(--color-down)" : "var(--color-up)";
                    const spot = lay.spots.get(m.key);
                    const px = x(m.t), yTop = y(m.top), yBot = y(m.bot);
                    const gapSpan = Math.abs(yBot - yTop);
                    const isSelected = selectedCycleId === m.cycleId;
                    const togglePeak = (e: React.SyntheticEvent) => {
                      e.stopPropagation();
                      setSelectedCycleId((cur) => (cur === m.cycleId ? null : m.cycleId));
                    };
                    return (
                      <g
                        key={m.key}
                        data-peak-mark="1"
                        data-cycle-id={m.cycleId}
                        style={{ cursor: "pointer" }}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={togglePeak}
                      >
                        <title>{m.title}</title>
                        {/* Generous invisible hit area for mobile tap */}
                        <rect x={px - 14} y={Math.min(yTop, yBot) - 10} width={28} height={gapSpan + 20} fill="transparent" />
                        {/* Locked dotted vertical line from point 2 (top) to point 3 (bottom) */}
                        <g data-gap-arrow={m.cycleId} data-locked-gap-line="2-3">
                          <line
                            x1={px}
                            y1={gapSpan > 14 ? Math.min(yTop, yBot) + 7 : Math.min(yTop, yBot)}
                            x2={px}
                            y2={gapSpan > 14 ? Math.max(yTop, yBot) - 7 : Math.max(yTop, yBot)}
                            stroke="var(--color-warn)"
                            strokeWidth={isSelected ? 2.2 : 1.5}
                            strokeDasharray={isSelected ? undefined : "2 2.5"}
                            markerStart={gapSpan > 14 ? "url(#gap-arrow-up)" : undefined}
                            markerEnd={gapSpan > 14 ? "url(#gap-arrow-down)" : undefined}
                          />
                          {(() => {
                            const gs = lay.spots.get(`${m.key}|gap`);
                            return gs ? (
                              <text
                                x={gs.x}
                                y={gs.y + 8.5}
                                fontSize="8.5"
                                fontWeight="600"
                                fill="var(--color-warn)"
                                stroke="var(--color-bg)"
                                strokeWidth="3"
                                strokeLinejoin="round"
                                paintOrder="stroke"
                              >
                                ₹{m.detail.maxGap.toFixed(1)}
                              </text>
                            ) : null;
                          })()}
                        </g>
                        {isSelected ? (
                          <>
                            <circle cx={px} cy={yTop} r="8.5" fill="none" stroke="var(--color-warn)" strokeWidth="1.6" />
                            <circle cx={px} cy={yBot} r="8.5" fill="none" stroke="var(--color-warn)" strokeWidth="1.6" />
                          </>
                        ) : null}
                        <circle cx={px} cy={yTop} r="5.5" fill={topC} stroke="var(--color-bg)" strokeWidth="1.1" />
                        <circle cx={px} cy={yBot} r="5.5" fill={botC} stroke="var(--color-bg)" strokeWidth="1.1" />
                        <text x={px} y={yTop + 3} fontSize="8" fontWeight="700" textAnchor="middle" fill="var(--color-bg)">2</text>
                        <text x={px} y={yBot + 3} fontSize="8" fontWeight="700" textAnchor="middle" fill="var(--color-bg)">3</text>
                        {m.label && spot ? <text x={spot.x} y={spot.y + 9} fontSize="9.5" fontWeight="600" fill="var(--color-warn)" stroke="var(--color-bg)" strokeWidth="3" strokeLinejoin="round" paintOrder="stroke" data-angle-label="1">{m.label}</text> : null}
                      </g>
                    );
                  })}
                  {allSubPeaks.map((sp) => {
                    const px = x(sp.t);
                    const yTop = y(sp.top);
                    const yBot = y(sp.bot);
                    const gapSpan = Math.abs(yBot - yTop);
                    const topC = sp.topKind === "CE" ? "var(--color-up)" : "var(--color-down)";
                    const botC = sp.topKind === "CE" ? "var(--color-down)" : "var(--color-up)";
                    const gs = lay.spots.get(`${sp.key}|gap`);
                    return (
                      <g
                        key={sp.key}
                        data-subpeak-mark={sp.label2}
                        data-locked-gap-line={`${sp.label2}-${sp.label3}`}
                        style={{ cursor: sp.cycleId ? "pointer" : undefined }}
                        onPointerDown={sp.cycleId ? (e) => e.stopPropagation() : undefined}
                        onClick={sp.cycleId ? (e) => { e.stopPropagation(); setSelectedCycleId((cur) => (cur === sp.cycleId ? null : sp.cycleId)); } : undefined}
                      >
                        <title>{sp.title}</title>
                        <line
                          x1={px}
                          y1={gapSpan > 14 ? Math.min(yTop, yBot) + 7 : Math.min(yTop, yBot)}
                          x2={px}
                          y2={gapSpan > 14 ? Math.max(yTop, yBot) - 7 : Math.max(yTop, yBot)}
                          stroke="var(--color-warn)" strokeWidth="1.5" strokeDasharray="2 2.5"
                          markerStart={gapSpan > 14 ? "url(#gap-arrow-up)" : undefined}
                          markerEnd={gapSpan > 14 ? "url(#gap-arrow-down)" : undefined}
                        />
                        {gs ? (
                          <text
                            x={gs.x}
                            y={gs.y + 8.5}
                            fontSize="8.5"
                            fontWeight="600"
                            fill="var(--color-warn)"
                            stroke="var(--color-bg)"
                            strokeWidth="3"
                            strokeLinejoin="round"
                            paintOrder="stroke"
                          >
                            ₹{sp.gap.toFixed(1)}
                          </text>
                        ) : null}
                        <rect x={px - 10} y={yTop - 6} width="20" height="12" rx="6" fill={topC} stroke="var(--color-bg)" strokeWidth="1" />
                        <text x={px} y={yTop + 3} fontSize="7.5" fontWeight="700" textAnchor="middle" fill="var(--color-bg)">{sp.label2}</text>
                        <rect x={px - 10} y={yBot - 6} width="20" height="12" rx="6" fill={botC} stroke="var(--color-bg)" strokeWidth="1" />
                        <text x={px} y={yBot + 3} fontSize="7.5" fontWeight="700" textAnchor="middle" fill="var(--color-bg)">{sp.label3}</text>
                      </g>
                    );
                  })}
                  {/* Live dotted line connecting current CE LTP and current PE LTP at the right edge (stays on from cross to next cross, including when 2/3 is locked) */}
                  {liveGapActive && tail && tail.ce != null && tail.pe != null && tail.t >= view.t0 && tail.t <= view.t1 ? (() => {
                    const tx = x(tail.t);
                    const yCe = y(tail.ce);
                    const yPe = y(tail.pe);
                    const curGap = Math.abs(tail.ce - tail.pe);
                    const gs = lay.spots.get("live|gap");
                    return (
                      <g data-live-gap-line="1" data-live-gap-status={liveGapActive.status}>
                        <title>Live gap ₹{curGap.toFixed(2)} (CE {tail.ce.toFixed(2)} · PE {tail.pe.toFixed(2)}) · {liveGapActive.status}</title>
                        <line
                          x1={tx}
                          y1={yCe}
                          x2={tx}
                          y2={yPe}
                          stroke="var(--color-warn)"
                          strokeWidth="1.6"
                          strokeDasharray="2 3"
                        />
                        {gs ? (
                          <text
                            x={gs.x}
                            y={gs.y + 8.5}
                            fontSize="8.5"
                            fontWeight="600"
                            fill="var(--color-warn)"
                            stroke="var(--color-bg)"
                            strokeWidth="3"
                            strokeLinejoin="round"
                            paintOrder="stroke"
                          >
                            ₹{curGap.toFixed(1)}
                          </text>
                        ) : null}
                      </g>
                    );
                  })() : null}
                  {/* Forming widest-point mark (while 2/3 or 2.1/3.1 is forming) */}
                  {liveGapActive && (liveGapActive.status === "forming" || liveGapActive.status === "forming_sub") && liveGapActive.tMax != null && liveGapActive.topPeak != null && liveGapActive.botPeak != null && liveGapActive.tMax >= view.t0 && liveGapActive.tMax <= view.t1 ? (() => {
                    const g = liveGapActive;
                    const px = x(g.tMax!);
                    const yTop = y(g.topPeak!);
                    const yBot = y(g.botPeak!);
                    const gapSpan = Math.abs(yBot - yTop);
                    const nearTail = tail != null && Math.abs(px - x(tail.t)) <= 6;
                    const l2 = g.status === "forming_sub" ? `2.${g.subIndex}` : "2";
                    const l3 = g.status === "forming_sub" ? `3.${g.subIndex}` : "3";
                    const fs = lay.spots.get("forming|gap");
                    return (
                      <g data-forming-peak="1">
                        <title>Forming {l2}/{l3} live · widest gap ₹{g.maxGap.toFixed(2)} at {clock(g.tMax!)} IST (moves live until confirmed)</title>
                        {!nearTail ? (
                          <line
                            x1={px}
                            y1={gapSpan > 14 ? Math.min(yTop, yBot) + 8 : Math.min(yTop, yBot)}
                            x2={px}
                            y2={gapSpan > 14 ? Math.max(yTop, yBot) - 8 : Math.max(yTop, yBot)}
                            stroke="var(--color-warn)" strokeWidth="1.5" strokeDasharray="2 3"
                            markerStart={gapSpan > 14 ? "url(#gap-arrow-up)" : undefined}
                            markerEnd={gapSpan > 14 ? "url(#gap-arrow-down)" : undefined}
                          />
                        ) : null}
                        <circle cx={px} cy={yTop} r="6.5" fill="var(--color-bg)" stroke="var(--color-warn)" strokeWidth="1.6" strokeDasharray="2 1.5" />
                        <text x={px} y={yTop + 3} fontSize="7.5" fontWeight="700" textAnchor="middle" fill="var(--color-warn)">{l2}</text>
                        <circle cx={px} cy={yBot} r="6.5" fill="var(--color-bg)" stroke="var(--color-warn)" strokeWidth="1.6" strokeDasharray="2 1.5" />
                        <text x={px} y={yBot + 3} fontSize="7.5" fontWeight="700" textAnchor="middle" fill="var(--color-warn)">{l3}</text>
                        {fs ? (
                          <text x={fs.x} y={fs.y + 8.5} fontSize="8.5" fontWeight="600" fill="var(--color-warn)" stroke="var(--color-bg)" strokeWidth="3" strokeLinejoin="round" paintOrder="stroke">
                            Forming ₹{g.maxGap.toFixed(1)}
                          </text>
                        ) : null}
                      </g>
                    );
                  })() : null}
                  {lay.tris.map((q) => {
                    const c = q.leg === "CE" ? "var(--color-up)" : "var(--color-down)";
                    const spot = lay.spots.get(q.key);
                    return (
                      <g
                        key={q.key}
                        {...(q.up ? { "data-cycle-entry": q.point } : { "data-cycle-exit": q.point })}
                        style={q.cycleId ? { cursor: "pointer" } : undefined}
                        onPointerDown={q.cycleId ? (e) => e.stopPropagation() : undefined}
                        onClick={q.cycleId ? (e) => { e.stopPropagation(); setSelectedCycleId((cur) => (cur === q.cycleId ? null : q.cycleId!)); } : undefined}
                      >
                        <title>{q.title}</title>
                        <path d={tri(q.cx, q.cy, q.up)} fill={c} stroke="var(--color-bg)" strokeWidth="1" />
                        {spot ? <text x={spot.x} y={spot.y + 9} fontSize="9" fill={c} stroke="var(--color-bg)" strokeWidth="3" strokeLinejoin="round" paintOrder="stroke" >{q.tag}</text> : null}
                      </g>
                    );
                  })}
                </g>
              ) : null}
              {hover != null ? <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={PAD.t + plotH} stroke="var(--color-border-strong)" /> : null}
            </g>
          </svg>
        ) : null}
        {hoverStep ? (
          <div className="pointer-events-none absolute top-2 right-3 rounded-md bg-bg/90 px-2.5 py-1.5 text-xs shadow-[var(--shadow-border)]">
            <p className="text-muted">{clock(hoverStep.t)} IST · Strike {hoverStep.strike}</p>
            <p>
              <span className="text-up">CE {money(hoverStep.ce)}</span> · <span className="text-down">PE {money(hoverStep.pe)}</span> · gap{" "}
              {hoverStep.ce != null && hoverStep.pe != null ? signed(hoverStep.ce - hoverStep.pe) : "–"}
            </p>
          </div>
        ) : null}
        {selectedPeak ? (
          <PeakDetailCard peak={selectedPeak} onClose={() => setSelectedCycleId(null)} />
        ) : null}
      </div>

      <Legend showCycles={showCycles} showDesk={showDesk} tune={data?.tune} frame={data?.frame} history={data?.history} cut={data?.cut} server={!!model?.server} breadth={data?.symbol === "NIFTY" ? undefined : data?.breadth} skipped={data?.replay?.skipped} />

      <TradesByCircle
        trades={data?.allTrades ?? []}
        symbols={symbols}
        filter={tradeFilter}
        setFilter={setTradeFilter}
        onPick={(sym, from, to) => {
          if (sym !== symbol) setSymbol(sym);
          else zoomTo(from, to);
        }}
      />

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Paper vs Dhan, trade by trade</h2>
        {model?.checks.length ? (
          <div className="overflow-x-auto rounded-lg shadow-[var(--shadow-border)]">
            <table className="w-full min-w-[760px] text-xs">
              <thead className="text-left text-muted">
                <tr className="border-b border-border">
                  <th className="p-2">Trade</th>
                  <th className="p-2">Circle</th>
                  <th className="p-2">Paper buy</th>
                  <th className="p-2">Dhan buy</th>
                  <th className="p-2">Paper sell</th>
                  <th className="p-2">Dhan sell</th>
                  <th className="p-2">Check</th>
                </tr>
              </thead>
              <tbody>
                {model.checks.map((row) => (
                  <CheckRow key={row.trade.id} row={row} onPick={() => zoomTo(row.trade.entryTs - 12 * MINUTE, (row.trade.exitTs ?? row.trade.entryTs) + 12 * MINUTE)} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-muted">No paper trades stored for this day.</p>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">Circles ({model?.circles.length ?? 0})</h2>
        <ul className="divide-y divide-border rounded-lg text-xs shadow-[var(--shadow-border)]">
          {(model?.circles ?? []).map((c) => (
            <li key={c.id}>
              <button type="button" className="flex w-full flex-wrap items-start gap-x-3 gap-y-0.5 p-2 text-left hover:bg-surface-2" onClick={() => zoomTo(c.crossT - 15 * MINUTE, c.crossT + 15 * MINUTE)}>
                <span className="w-16 shrink-0 tabular-nums">{clock(c.t)}</span>
                <span className="w-24 shrink-0">{c.strike} {c.side ?? "–"}</span>
                <StatusChip status={c.status} />
                <span className="basis-full text-muted sm:basis-0 sm:grow">{c.note}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** "Weekly · exp 15 Dec" for NIFTY, "Monthly · exp 29 Dec" for stocks. */
function expiryNote(symbol: string, expiry: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return "";
  const [, m, d] = expiry.split("-").map(Number) as [number, number, number];
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1];
  return `${symbol === "NIFTY" ? "Weekly" : "Monthly"} · exp ${d} ${mon}`;
}

function symbolLabel(s: string): string {
  return s === "NIFTY" ? "Nifty" : s === "BANKNIFTY" ? "Bank Nifty" : s === "BHARTIARTL" ? "Airtel" : s;
}

/** 5m / 15m: keep the last close of each bucket (buckets counted from 09:15). */
function resample(segs: Pt[][], ms: number, open: number): Pt[][] {
  return segs.map((seg) => {
    const out: Pt[] = [];
    let key = Number.NaN;
    for (const p of seg) {
      const k = Math.floor((p.t - open - 1) / ms);
      if (k === key) out[out.length - 1] = p;
      else out.push(p);
      key = k;
    }
    return out;
  });
}

/** Paper trades of the day, grouped by the circle (instrument, strike, circle time) that triggered them. */
function TradesByCircle(props: {
  trades: NonNullable<CircleDay["allTrades"]>;
  symbols: string[];
  filter: string;
  setFilter: (v: string) => void;
  onPick: (symbol: string, from: number, to: number) => void;
}) {
  const shown = props.filter === "ALL" ? props.trades : props.trades.filter((t) => t.symbol === props.filter);
  const groups = groupByCircle(shown);
  const total = groups.reduce((sum, g) => sum + g.pnl, 0);
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium">Paper trades by circle ({groups.length})</h2>
        <select value={props.filter} onChange={(e) => props.setFilter(e.target.value)} className="h-8 rounded-full bg-surface px-3 text-xs shadow-[var(--shadow-border)]">
          <option value="ALL">All instruments</option>
          {props.symbols.map((s) => (
            <option key={s} value={s}>{symbolLabel(s)}</option>
          ))}
        </select>
        <span className={cn("text-xs tabular-nums", total >= 0 ? "text-up" : "text-down")}>Closed P&L {signed(total, 0)}</span>
        <span className="text-xs text-muted">Real orders only for instruments switched ON in Settings.</span>
      </div>
      {groups.length ? (
        <ul className="divide-y divide-border rounded-lg text-xs shadow-[var(--shadow-border)]">
          {groups.map((g) => (
            <li key={g.key}>
              <button
                type="button"
                className="flex w-full flex-wrap items-start gap-x-3 gap-y-0.5 p-2 text-left hover:bg-surface-2"
                onClick={() => props.onPick(g.symbol, g.circleTs - 15 * MINUTE, Math.max(...g.trades.map((t) => t.exitTs ?? t.entryTs)) + 15 * MINUTE)}
              >
                <span className="w-20 shrink-0 tabular-nums">◯ {clock(g.circleTs)}</span>
                <span className="w-32 shrink-0">{symbolLabel(g.symbol)} {g.strike}</span>
                <span className="grow">
                  {g.trades.map((t) => (
                    <span key={t.id} className="mr-3 inline-block tabular-nums">
                      {t.kind} buy {clock(t.entryTs)} @ {money(t.entry)}
                      {t.exitTs ? ` → sell ${clock(t.exitTs)} @ ${money(t.exit)} (${t.exitWhy ?? ""})` : " · open"}
                      {t.peak != null ? <span className="text-muted"> · peak {money(t.peak)}{t.exit != null ? ` (exit ${signed(t.exit - t.peak, 2)})` : ""}</span> : null}
                      {t.pnl != null ? <span className={t.pnl >= 0 ? "text-up" : "text-down"}> {signed(t.pnl, 0)}</span> : null}
                    </span>
                  ))}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted">No paper trades for this day{props.filter === "ALL" ? "" : ` on ${symbolLabel(props.filter)}`}.</p>
      )}
    </section>
  );
}

type StrikeMode = "auto" | number;

function PeakDetailCard({ peak, onClose }: { peak: PeakDetail; onClose: () => void }) {
  const topCls = peak.topKind === "CE" ? "text-up" : "text-down";
  const botCls = peak.botKind === "CE" ? "text-up" : "text-down";
  const wtPct = peak.bounceWeight != null ? Math.round(peak.bounceWeight * 100) : null;
  return (
    <div
      data-testid="peak-detail-card"
      data-peak-detail={peak.cycleId}
      className="border-t border-border bg-surface-2/80 px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5">
        <div className="flex flex-wrap items-center gap-2 font-medium">
          <span className="rounded-full bg-surface px-2 py-0.5 tabular-nums shadow-[var(--shadow-border)]">
            {peak.strike} · Cycle {peak.cycleNo ?? "–"}
          </span>
          <span className={topCls}>② {peak.topKind} top</span>
          <span className="text-muted">↔</span>
          <span className={botCls}>③ {peak.botKind} bot</span>
          <span className="text-warn tabular-nums font-semibold">
            Max gap ₹{peak.maxGap.toFixed(2)} ({peak.maxGapPct.toFixed(1)}%)
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close peak details"
          className="rounded-full bg-surface px-2 py-0.5 text-xs text-muted hover:text-fg shadow-[var(--shadow-border)]"
        >
          ×
        </button>
      </div>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3 tabular-nums">
        <div className="rounded-md bg-surface px-2.5 py-1.5 shadow-[var(--shadow-border)]">
          <p className="text-[11px] text-muted">Point ② ({peak.topKind} top) · Point ③ ({peak.botKind} bot)</p>
          <p className="mt-0.5">
            <span className={topCls}>② ₹{peak.topPx.toFixed(2)}</span> · <span className={botCls}>③ ₹{peak.botPx.toFixed(2)}</span>
          </p>
          <p className="text-[11px] text-muted">
            Peak {clock(peak.peakTs)} IST{peak.confirmTs ? ` · conf ${clock(peak.confirmTs)} IST` : ""}
          </p>
        </div>
        <div className="rounded-md bg-surface px-2.5 py-1.5 shadow-[var(--shadow-border)]">
          <p className="text-[11px] text-muted">Entry (3 in) · Exit (2 out)</p>
          <p className="mt-0.5">
            {peak.entry3 ? (
              <span>
                <span className="font-medium text-up">3 in (paper)</span> {peak.entry3.kind} fill ₹{(peak.entry3.fill ?? peak.entry3.px).toFixed(2)} @ {clock(peak.entry3.ts)} IST
              </span>
            ) : (
              <span className="text-muted">3 in: {peak.skipped ?? "none"}</span>
            )}
          </p>
          {peak.adds.length > 0 ? (
            <p className="mt-0.5 text-[11px]">
              {peak.adds.map((a) => (
                <span key={a.label} className="mr-2">
                  <span className="font-medium text-up">+{a.label}</span> ₹{a.fill.toFixed(2)} @ {clock(a.ts)} IST
                </span>
              ))}
            </p>
          ) : null}
          <p className="mt-0.5">
            {peak.exit2 ? (
              <span>
                <span className="font-medium text-down">2 out (paper)</span>{" "}
                {peak.exit2.otherStrike ? <span className="text-warn">{peak.exit2.strike} </span> : null}
                {peak.exit2.kind} ₹{(peak.exit2.fill ?? peak.exit2.px).toFixed(2)} @ {clock(peak.exit2.ts)} IST
                {peak.exit2.pnlReal != null ? ` · Paper after costs ${signed(peak.exit2.pnlReal, 0, "₹")}` : ""}
                {peak.exit2.otherStrike ? " (other strike)" : ""}
              </span>
            ) : (
              <span className="text-muted">2 out: —</span>
            )}
          </p>
        </div>
        <div className="rounded-md bg-surface px-2.5 py-1.5 shadow-[var(--shadow-border)]">
          <p className="text-[11px] text-muted">Live Volume Force · Angle</p>
          {wtPct != null ? (
            <p className="mt-0.5">
              <span className="font-medium">{peak.volLabel ?? "Live"}</span> · Force {signed(peak.volForce, 1)} · Wt {wtPct}% · Pred bounce ₹{money(peak.predBouncePx)}
            </p>
          ) : (
            <p className="mt-0.5 text-muted">No live volume recorded on this cycle</p>
          )}
          <p className="text-[11px] text-muted">{peak.angleSplitText ?? (peak.openAngleDeg != null ? `∠${Math.round(peak.openAngleDeg)}°` : "Angle —")}</p>
        </div>
      </div>
    </div>
  );
}

function buildLines(steps: Step[], byId: Map<string, TapeLeg>, view: Win) {
  const { ce, pe, joins, marks } = atmLines(steps);
  const ceSec: Pt[][] = [];
  const peSec: Pt[][] = [];
  let last = "";
  for (const step of steps) {
    const key = `${step.ceId}|${step.peId}`;
    if (key !== last) {
      for (const out of [ceSec, peSec]) out.push([]);
      last = key;
    }
    const m = step.t - MINUTE;
    if (m < view.t0 - MINUTE || m > view.t1) continue;
    const put = (slots: (number | null)[] | null | undefined, out: Pt[][]) => {
      if (!slots) return;
      slots.forEach((v, i) => {
        if (v != null) out[out.length - 1]!.push({ t: m + (i + 1) * 1000, v });
      });
    };
    const ce = byId.get(step.ceId)?.minutes.find((r) => r.t === m);
    const pe = byId.get(step.peId)?.minutes.find((r) => r.t === m);
    put(ce?.px, ceSec);
    put(pe?.px, peSec);
  }
  return { ce, pe, ceSec, peSec, joins, strikeMarks: marks };
}


/** One CE and one PE LTP line per ATM strike run: the stored 1-second prices of each minute, or that minute's close
 *  when no 1-second price is stored for it. A new strike (or a gap over 3 minutes) starts a new segment, so the line
 *  breaks at a strike change instead of jumping across. */
function ltpLines(steps: Step[], byId: Map<string, TapeLeg>): { ce: Pt[][]; pe: Pt[][] } {
  const ce: Pt[][] = [];
  const pe: Pt[][] = [];
  const rows = new Map<string, Map<number, TapeLeg["minutes"][number]>>();
  const rowOf = (id: string, t: number) => {
    let m = rows.get(id);
    if (!m) {
      m = new Map((byId.get(id)?.minutes ?? []).map((r) => [r.t, r]));
      rows.set(id, m);
    }
    return m.get(t);
  };
  let lastKey = "";
  let lastT = 0;
  for (const step of steps) {
    const key = `${step.ceId}|${step.peId}`;
    if (key !== lastKey || (lastT > 0 && step.t - lastT > 3 * MINUTE)) {
      ce.push([]);
      pe.push([]);
      lastKey = key;
    }
    lastT = step.t;
    const m = step.t - MINUTE;
    const put = (id: string, close: number | null, out: Pt[][]) => {
      const seg = out[out.length - 1]!;
      const slots = rowOf(id, m)?.px;
      let any = false;
      if (slots) {
        slots.forEach((v, i) => {
          if (v != null) {
            seg.push({ t: m + (i + 1) * 1000, v });
            any = true;
          }
        });
      }
      if (!any && close != null) seg.push({ t: step.t, v: close });
    };
    put(step.ceId, step.ce, ce);
    put(step.peId, step.pe, pe);
  }
  return { ce: ce.filter((s) => s.length), pe: pe.filter((s) => s.length) };
}

function nearestStep(steps: Step[], t: number): Step | null {
  let best: Step | null = null;
  for (const step of steps) if (!best || Math.abs(step.t - t) < Math.abs(best.t - t)) best = step;
  return best;
}

function timeTicks(view: Win): number[] {
  const span = view.t1 - view.t0;
  const step = span > 4 * 3600_000 ? 60 * MINUTE : span > 90 * MINUTE ? 30 * MINUTE : span > 40 * MINUTE ? 10 * MINUTE : 5 * MINUTE;
  const out: number[] = [];
  for (let t = Math.ceil(view.t0 / step) * step; t <= view.t1; t += step) out.push(t);
  return out;
}

function priceTicks(lo: number, hi: number): number[] {
  const raw = (hi - lo) / 5;
  const mag = 10 ** Math.floor(Math.log10(Math.max(raw, 0.01)));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}

type Box = { x: number; y: number; w: number; h: number };
type LabelItem = { key: string; w: number; h: number; cands: { x: number; y: number }[] };
const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
/** Each label takes its first candidate spot that lies inside the plot and touches no earlier label or mark; none fits = no label. */
function placeFirstFit(items: LabelItem[], obstacles: Box[], b: { x0: number; x1: number; y0: number; y1: number }): Map<string, { x: number; y: number }> {
  const placed: Box[] = [];
  const out = new Map<string, { x: number; y: number }>();
  for (const it of items) {
    for (const c of it.cands) {
      const box = { x: c.x, y: c.y, w: it.w, h: it.h };
      if (box.x < b.x0 || box.y < b.y0 || box.x + box.w > b.x1 || box.y + box.h > b.y1) continue;
      if (placed.some((p) => overlap(box, p)) || obstacles.some((o) => overlap(box, o))) continue;
      placed.push(box);
      out.set(it.key, c);
      break;
    }
  }
  return out;
}

function tri(cx: number, cy: number, up: boolean): string {
  const s = 4.5;
  return up ? `M${cx},${cy - s} L${cx + s},${cy + s} L${cx - s},${cy + s} Z` : `M${cx},${cy + s} L${cx + s},${cy - s} L${cx - s},${cy - s} Z`;
}

/** Labels that would overlap an earlier one are left out (the mark stays; hover/tap still zooms). */
function placeLabels<T>(items: T[], box: (item: T) => { x: number; y: number; w: number; h: number } | null): Set<T> {
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  const shown = new Set<T>();
  for (const item of items) {
    const b = box(item);
    if (!b) continue;
    if (placed.some((p) => b.x < p.x + p.w && p.x < b.x + b.w && b.y < p.y + p.h && p.y < b.y + b.h)) continue;
    placed.push(b);
    shown.add(item);
  }
  return shown;
}

function CircleMark({ c, x, y, right, label = true }: { c: Circle; x: number; y: number; right: number; label?: boolean }) {
  const color = c.status === "entered" ? "var(--color-accent)" : c.status === "confirmed" ? "var(--color-warn)" : "var(--color-subtle)";
  const big = c.status === "entered" || c.status === "confirmed";
  return (
    <g>
      <circle cx={x} cy={y} r={big ? 7 : 4.5} fill="none" stroke={color} strokeWidth={big ? 2.2 : 1.4} />
      {big && label ? (
        <text x={x + 150 > right ? x - 9 : x + 9} y={y - 9} textAnchor={x + 150 > right ? "end" : "start"} fontSize="10" fill="var(--color-fg)">
          {clock(c.t)} {c.strike} CE/PE {c.price.toFixed(2)}
        </text>
      ) : null}
    </g>
  );
}

function ZoomButton({ children, onClick, on }: { children: React.ReactNode; onClick: () => void; on?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={cn("h-9 min-w-9 rounded-full px-3 text-sm", on ? "bg-surface-2 text-fg" : "text-muted shadow-[var(--shadow-border)] hover:text-fg")}>
      {children}
    </button>
  );
}

function StatusChip({ status }: { status: Circle["status"] }) {
  const label = { entered: "Entered", confirmed: "Confirmed, not taken", weak: "Gap too small", faded: "Swapped back", mixed: "No rising leg" }[status];
  return (
    <span className={cn("w-36 shrink-0", status === "entered" ? "text-fg" : status === "confirmed" ? "text-warn" : "text-muted")}>{label}</span>
  );
}

function CheckRow({ row, onPick }: { row: Check; onPick: () => void }) {
  const t = row.trade;
  const verdict = { ok: "On the circle", late: "Late fill", "no-live": "No Dhan order", "no-circle": "No circle" }[row.verdict];
  return (
    <tr className="cursor-pointer border-b border-border last:border-0 hover:bg-surface-2" onClick={onPick} title={row.note}>
      <td className="p-2 whitespace-nowrap">
        <span className={t.kind === "CE" ? "text-up" : "text-down"}>{t.strike} {t.kind}</span>
        <span className="text-muted"> · {t.exitWhy ?? t.status}</span>
      </td>
      <td className="p-2 whitespace-nowrap">{row.circle ? `${clock(row.circle.t)} → ${clock(row.circle.confirmT!)}` : "–"}</td>
      <td className="p-2 whitespace-nowrap tabular-nums">{clock(t.entryTs)} @ {money(t.entry)}</td>
      <td className="p-2 whitespace-nowrap tabular-nums">
        {row.buy ? (
          <>
            {clock((row.buy.fillTs ?? row.buy.seenTs ?? row.buy.placedTs)!)} @ {money(row.buy.avgPrice)}
            <span className="text-muted"> ({signed(row.buyLagS, 0, "s")}, {signed(row.buySlip)}) #{row.buy.orderId}</span>
          </>
        ) : (
          "–"
        )}
      </td>
      <td className="p-2 whitespace-nowrap tabular-nums">{t.exitTs != null ? `${clock(t.exitTs)} @ ${money(t.exit)}` : "open"}</td>
      <td className="p-2 whitespace-nowrap tabular-nums">
        {row.sell ? (
          <>
            {clock((row.sell.fillTs ?? row.sell.seenTs ?? row.sell.placedTs)!)} @ {money(row.sell.avgPrice)}
            <span className="text-muted"> ({signed(row.sellLagS, 0, "s")}, {signed(row.sellSlip)}) #{row.sell.orderId}</span>
          </>
        ) : (
          "–"
        )}
      </td>
      <td className={cn("p-2 whitespace-nowrap", row.verdict === "ok" ? "text-up" : row.verdict === "late" ? "text-warn" : "text-muted")}>{verdict}</td>
    </tr>
  );
}

function Legend({ showCycles, showDesk, tune, frame, history, cut, server, breadth, skipped }: { showCycles: boolean; showDesk: boolean; tune?: CircleDay["tune"]; frame?: CircleDay["frame"]; history?: CircleDay["history"]; cut?: CircleDay["cut"]; server?: boolean; breadth?: CircleDay["breadth"]; skipped?: NonNullable<CircleDay["replay"]>["skipped"] }) {
  const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const exit = tune?.exit;
  const exitText = !exit
    ? ""
    : exit.mode === "dyn"
      ? ` · exit: stop ${exit.dyn?.kInit ?? "?"}× the contract's own 1-minute noise below entry until it is ${exit.dyn?.armK ?? "?"}× noise up, then sell when the LTP is ${exit.dyn?.k ?? "?"}× noise back from its peak (each distance ${exit.dyn?.floorPct ?? "?"}–${exit.dyn?.capPct ?? "?"}% of premium)${exit.dyn?.lockAt ? `, never below costs once ${exit.dyn.lockAt}× costs up` : ""}`
      : exit.mode === "watch"
        ? ` · exit: lead gives back max(₹${exit.giveMin}${exit.giveMinPct ? `, ${exit.giveMinPct}% of premium` : ""}, ${exit.givePct}% of gain) from its peak`
        : " · exit: turned (old rule)";
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
      <span><span className="text-up">━</span> CE · <span className="text-down">━</span> PE (single strike end-to-end; Auto follows live ATM; tap ②/③ for entry/exit & live volume force)</span>
      {showCycles ? (
        <span>
          <span className="text-fg">○</span> cross · <span className="text-fg">②</span> top <span className="text-fg">③</span> bottom at max gap · <span className="text-warn">∠</span> opening angle (tap: CE / PE) · <span className="text-fg">▲</span> 3 in · <span className="text-fg">▼</span> 2 out (tap a mark for its fill)
        </span>
      ) : null}
      <span>Pinch or wheel: zoom · drag: pan · Reset</span>
      {showDesk ? <span>Old desk: ◯ circle <span className="text-fg">bright</span> entered · <span className="text-warn">amber</span> confirmed, not taken · grey no entry</span> : null}
      {showDesk && tune ? (
        <span>
          Rule: {frame === "close" ? "confirmed 1m close" : `frame ${frame}`}, gap ≥ max(₹{tune.minGap}, {tune.minGapPct}%), {tune.confirmBars} close{tune.confirmBars > 1 ? "s" : ""}
          {exitText}
          {cut ? `  · entries ${hhmm(cut.firstEntry ?? 555)}–${hhmm(cut.lastEntry)}, square-off ${hhmm(cut.flat)}` : ""}
          {server ? " · replay with 1 s prices (server)" : " · replay on closes"}
        </span>
      ) : null}
      {showDesk && breadth?.mode === "contra" ? (
        <span className="text-warn">
          Isolated-cross gate ON: a circle is skipped (paper entry only) when more than {Math.round(breadth.maxAligned * 100)}% of the other Nifty 50 stocks' futures moved the same way over the last {breadth.mins} min.{" "}
          {skipped?.length ? `Skipped today: ${skipped.map((s) => `${clock(s.t)} ${s.side} ${s.strike} (${s.aligned}/${s.all} moved the same way)`).join(" · ")}` : server ? "No circle skipped on this day." : ""}
        </span>
      ) : null}
      {showDesk && history ? (
        <span>
          History {history.enabled ? "recording" : "off"} · keeps {history.keepDays} days{history.queued ? ` · ${history.queued} min queued` : ""}
          {history.dropped ? ` · ${history.dropped} min dropped` : ""}
        </span>
      ) : null}
    </div>
  );
}
