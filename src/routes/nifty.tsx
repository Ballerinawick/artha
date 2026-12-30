import { createFileRoute } from "@tanstack/react-router";
import { DeskShell } from "@/components/desk-shell";
import { NiftyPanel } from "@/components/nifty-view";

export const Route = createFileRoute("/nifty")({
  component: function NiftyPage() {
    return (
      <DeskShell>
        <div className="mb-4 max-w-3xl">
          <h1 className="font-display text-2xl">NIFTY Paper Desk</h1>
          <p className="mt-1 text-sm text-muted">
            Live NIFTY paper position, entries, 3.1/3.2 averaging adds, exits, and profit after costs. This page only reads and never sends a real order.
          </p>
        </div>
        <NiftyPanel />
      </DeskShell>
    );
  },
});
