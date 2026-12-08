import { createFileRoute } from "@tanstack/react-router";
import { DeskShell } from "@/components/desk-shell";
import { CyclesPanel } from "@/components/cycles-view";

export const Route = createFileRoute("/cycles")({
  component: function CyclesPage() {
    return (
      <DeskShell>
        <div className="mb-4 max-w-3xl">
          <h1 className="font-display text-2xl">Cycles</h1>
          <p className="mt-1 text-sm text-muted">
            Every circle-to-circle cycle of NIFTY and each stock: how many, the gap in ₹ and %, how long, and the entries, exits and holds inside each. Recorded data for the strategy to learn from. This page only reads; it never sends an order.
          </p>
        </div>
        <CyclesPanel />
      </DeskShell>
    );
  },
});
