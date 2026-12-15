import { createFileRoute } from "@tanstack/react-router";
import { DeskShell } from "@/components/desk-shell";
import { V5Panel } from "@/components/v5-view";

export const Route = createFileRoute("/v5")({
  component: function V5Page() {
    return (
      <DeskShell>
        <div className="mb-4 max-w-3xl">
          <h1 className="font-display text-2xl">v5 P&amp;L</h1>
          <p className="mt-1 text-sm text-muted">
            The updated cycle system on its own: buy the bottom leg at point 3, sell it at the next cycle's point 2 (and buy that cycle's point 3), or square off at 15:15. Paper trades only, with real-cost charges. This page only reads; it never sends an order.
          </p>
        </div>
        <V5Panel />
      </DeskShell>
    );
  },
});
