import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/positions")({
  beforeLoad: () => {
    throw redirect({ to: "/nifty" });
  },
});
