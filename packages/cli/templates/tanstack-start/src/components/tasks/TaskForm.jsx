import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export default function TaskForm({ onSubmit, isPending }) {
  const handleSubmit = (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const title = new FormData(form).get("title")?.toString().trim();
    if (title) onSubmit(title, () => form.reset());
  };

  return (
    <form onSubmit={handleSubmit} className="flex gap-2" data-testid="task-form">
      <Input name="title" placeholder="Add a task…" maxLength={200} required autoComplete="off" data-testid="task-title" />
      <Button type="submit" disabled={isPending} data-testid="task-submit">
        <Plus className="h-4 w-4" />
        Add
      </Button>
    </form>
  );
}
