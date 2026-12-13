import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import TaskForm from "@/components/tasks/TaskForm";
import TaskItem from "@/components/tasks/TaskItem";
import { createTask, listTasks, setTaskCompleted } from "@/lib/server-fns";

export const Route = createFileRoute("/")({
  // Runs on the server for the first page load (the HTML arrives with the tasks in it)
  // and in the browser on client-side navigation.
  loader: () => listTasks(),
  head: () => ({ meta: [{ title: "Tasks" }] }),
  component: TasksPage,
});

function TasksPage() {
  const tasks = Route.useLoaderData();
  const router = useRouter();
  const create = useServerFn(createTask);
  const setCompleted = useServerFn(setTaskCompleted);

  // After a write, re-run the loader so the list reflects the server.
  const add = useMutation({
    mutationFn: (title) => create({ data: { title } }),
    onSuccess: () => router.invalidate(),
    onError: () => toast.error("Couldn't add the task. Try again."),
  });
  const toggle = useMutation({
    mutationFn: ({ id, completed }) => setCompleted({ data: { id, completed } }),
    onSuccess: () => router.invalidate(),
    onError: () => toast.error("Couldn't update the task. Try again."),
  });

  const open = tasks.filter((task) => !task.completed).length;

  return (
    <main className="mx-auto max-w-xl space-y-8 px-4 py-12">
      <header className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Tasks</h1>
        <p className="text-muted-foreground">
          Server-rendered with TanStack Start, stored in a Base44 entity.{" "}
          {tasks.length > 0 && <span data-testid="task-count">{open} open of {tasks.length}.</span>}
        </p>
      </header>

      <TaskForm isPending={add.isPending} onSubmit={(title, reset) => add.mutate(title, { onSuccess: reset })} />

      <ul className="space-y-2" data-testid="task-list">
        {tasks.length === 0 && <li className="text-muted-foreground">No tasks yet. Add the first one.</li>}
        {tasks.map((task) => (
          <TaskItem key={task.id} task={task} disabled={toggle.isPending} onToggle={(t, completed) => toggle.mutate({ id: t.id, completed })} />
        ))}
      </ul>
    </main>
  );
}
