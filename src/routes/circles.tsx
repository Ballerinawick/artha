import { createFileRoute } from "@tanstack/react-router";
import { CircleChart } from "@/components/circle-chart";
import { DeskShell } from "@/components/desk-shell";

export const Route = createFileRoute("/circles")({
  component: function CirclesPage() {
    return (
      <DeskShell>
        <div className="mb-4 max-w-3xl">
          <h1 className="font-display text-2xl">Circles</h1>
          <p className="mt-1 text-sm text-muted">
            ATM call and put as the desk sees them, every circle, the paper trades and the real Dhan fills. Tap a trade or a circle to zoom in. This page only reads; it never sends an order.
          </p>
        </div>
        <CircleChart />
      </DeskShell>
    );
  },
});
