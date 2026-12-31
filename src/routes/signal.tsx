import { createFileRoute } from "@tanstack/react-router";
import { DeskShell } from "@/components/desk-shell";
import { SignalPanel } from "@/components/signal-view";

export const Route = createFileRoute("/signal")({
  component: function SignalPage() {
    return (
      <DeskShell>
        <SignalPanel />
      </DeskShell>
    );
  },
});
