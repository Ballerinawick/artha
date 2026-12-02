import { createFileRoute } from "@tanstack/react-router";
import { DeskShell } from "@/components/desk-shell";
import { SettingsPanel } from "@/components/settings-view";

export const Route = createFileRoute("/settings")({
  component: function SettingsPage() {
    return (
      <DeskShell>
        <div className="mb-4 max-w-3xl">
          <h1 className="font-display text-2xl">Settings</h1>
          <p className="mt-1 text-sm text-muted">Real orders per instrument. Everything starts OFF. Paper trading runs either way.</p>
        </div>
        <SettingsPanel />
      </DeskShell>
    );
  },
});
