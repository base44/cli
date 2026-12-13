import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

export default function TaskItem({ task, onToggle, disabled }) {
  const id = `task-${task.id}`;
  return (
    <li className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3" data-testid="task-item">
      <Checkbox id={id} checked={task.completed} disabled={disabled} onCheckedChange={(checked) => onToggle(task, checked === true)} />
      <label htmlFor={id} className={cn("flex-1 cursor-pointer", task.completed && "text-muted-foreground line-through")}>
        {task.title}
      </label>
    </li>
  );
}
