import { createFileRoute, redirect } from "@tanstack/react-router";

// The old Position page is gone (ten1): the app opens on Circles.
export const Route = createFileRoute("/")({
  beforeLoad: () => {
    throw redirect({ to: "/circles" });
  },
});
