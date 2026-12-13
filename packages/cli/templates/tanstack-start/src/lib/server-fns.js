import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

// Server functions: RPCs the pages call. Each runs on the server as the visitor
// through `context.getBase44()` (wired in src/start.js), so the Task entity's
// access rules (base44/entities/task.jsonc) apply exactly as they would in the browser.

const toTask = ({ id, title, completed, created_date }) => ({ id, title, completed: !!completed, created_date });

export const listTasks = createServerFn({ method: "GET" }).handler(async ({ context }) => {
  const tasks = await context.getBase44().entities.Task.list("-created_date", 100);
  return tasks.map(toTask);
});

export const createTask = createServerFn({ method: "POST" })
  .validator(z.object({ title: z.string().trim().min(1).max(200) }))
  .handler(async ({ data, context }) => toTask(await context.getBase44().entities.Task.create(data)));

export const setTaskCompleted = createServerFn({ method: "POST" })
  .validator(z.object({ id: z.string().min(1).max(64), completed: z.boolean() }))
  .handler(async ({ data: { id, completed }, context }) =>
    toTask(await context.getBase44().entities.Task.update(id, { completed })),
  );
