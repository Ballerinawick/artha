import { createFileRoute } from "@tanstack/react-router";

/**
 * GET /api/live?symbol=NIFTY&ms=500 — Server-Sent Events: the live CE and PE prices of the pair the paper strategy
 * watches (NIFTY: weekly parity ATM), pushed from the watcher's Dhan tick feed, at most once per `ms` (250–2000) and only
 * when a price changed; "mark" when a paper trade or cycle of the symbol changed; "ping" every 15 s (so a quiet market is not mistaken for a dead stream).
 * Read only: it never sends an order. The browser's EventSource reconnects by itself (retry 3 s).
 */
const MAX_CLIENTS = 60;
let clients = 0;

export const Route = createFileRoute("/api/live")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const symbol = (url.searchParams.get("symbol") ?? "NIFTY").toUpperCase();
        const signalView = url.searchParams.get("view") === "signal";
        if (!(signalView && symbol === "ALL") && !/^[A-Z][A-Z0-9&-]{0,19}$/.test(symbol)) return new Response("bad symbol", { status: 400 });
        if (clients >= MAX_CLIENTS) return new Response("busy", { status: 503, headers: { "retry-after": "10" } });
        const { liveSnapshot, liveSubscribe, liveThrottle, liveVersion, sseFrame, livePricesOf, liveSymbols } = await import("@/lib/dhan/live-bus");
        const every = liveThrottle(url.searchParams.get("ms"));
        const rawStrike = Number(url.searchParams.get("strike"));
        const wantedStrike = Number.isFinite(rawStrike) && rawStrike > 0 ? rawStrike : null;
        // view=signal: also push the latest price of every contract (symbol=ALL: every symbol). Signal page, read only.
        const enc = new TextEncoder();
        let timer: ReturnType<typeof setInterval> | null = null;
        let ping: ReturnType<typeof setInterval> | null = null;
        let off: (() => void) | null = null;
        let closed = false;
        const stop = () => {
          if (closed) return;
          closed = true;
          clients = Math.max(0, clients - 1);
          if (timer) clearInterval(timer);
          if (ping) clearInterval(ping);
          off?.();
        };
        clients += 1;
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            const send = (s: string) => {
              if (closed) return;
              try { ctrl.enqueue(enc.encode(s)); } catch { stop(); }
            };
            send("retry: 3000\n\n");
            send(sseFrame("ping", { t: Date.now() })); // at once: the client shows "streaming" and proxies flush the headers
            let seen = -1;
            let last = "";
            let n = 0;
            const push = () => {
              const v = liveVersion(symbol);
              if (v === seen) return;
              seen = v;
              const snap = liveSnapshot(symbol, Date.now(), wantedStrike);
              if (!snap) return;
              // Only when the pair or one of its two prices/quotes changed (other legs' ticks are not sent).
              const key = `${snap.strike}|${snap.atmStrike}|${snap.ce?.ltp}|${snap.ce?.bid}|${snap.ce?.ask}|${snap.ce?.vol}|${snap.pe?.ltp}|${snap.pe?.bid}|${snap.pe?.ask}|${snap.pe?.vol}|${snap.gap?.status}|${snap.gap?.maxGap?.toFixed(2)}|${snap.gap?.subPeaks?.length ?? 0}`;
              if (key === last) return;
              last = key;
              send(sseFrame("px", snap, ++n));
            };
            let lastAll = "";
            const pushAll = () => {
              if (!signalView) return;
              const syms = symbol === "ALL" ? liveSymbols() : [symbol];
              const list: [string, string, number, number, number][] = [];
              for (const sy of syms) for (const p of livePricesOf(sy).values()) list.push([sy, p.kind, p.strike, p.ltp, p.t]);
              if (!list.length) return;
              const key = JSON.stringify(list);
              if (key === lastAll) return;
              lastAll = key;
              send(sseFrame("all", { symbol, px: list }));
            };
            push();
            pushAll();
            timer = setInterval(() => { push(); pushAll(); }, every);
            ping = setInterval(() => send(sseFrame("ping", { t: Date.now() })), 15_000);
            off = liveSubscribe((e) => { if (e.symbol === symbol || (signalView && symbol === "ALL")) send(sseFrame("mark", e)); });
            request.signal.addEventListener("abort", () => { stop(); try { ctrl.close(); } catch { /* closed */ } });
          },
          cancel() { stop(); },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          },
        });
      },
    },
  },
});
