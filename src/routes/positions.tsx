import { createFileRoute } from "@tanstack/react-router";
import { DeskShell } from "@/components/desk-shell";
import { PositionsPanel } from "@/components/positions-view";

export const Route = createFileRoute("/positions")({
  component: function PositionsPage() {
    return (
      <DeskShell>
        <div className="mb-4 max-w-3xl">
          <h1 className="font-display text-2xl">Positions</h1>
          <p className="mt-1 text-sm text-muted">
            Open paper positions and the day&apos;s profit and loss, per instrument and per strategy, with the paper book&apos;s figure next to the real-cost figure. This page only reads; it never sends an order.
          </p>
        </div>
        <PositionsPanel />
      </DeskShell>
    );
  },
});
