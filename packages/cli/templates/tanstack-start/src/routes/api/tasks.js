import { createFileRoute } from "@tanstack/react-router";

// A server route: a raw HTTP endpoint next to the pages, for URLs something other
// than this app's own code requests (webhooks, feeds, public APIs). The app's pages
// call server functions instead (src/lib/server-fns.js). Handlers get the same
// `context.getBase44()` as server functions. Never define routes under /api/apps or
// /api/app-logs — those belong to the Base44 platform.
//
//   curl <app-url>/api/tasks   →   { "open": 2, "done": 1 }
export const Route = createFileRoute("/api/tasks")({
  server: {
    handlers: {
      GET: async ({ context }) => {
        const tasks = await context.getBase44().entities.Task.list("-created_date", 500);
        const done = tasks.filter((task) => task.completed).length;
        return Response.json({ open: tasks.length - done, done }, { headers: { "cache-control": "no-store" } });
      },
    },
  },
});
