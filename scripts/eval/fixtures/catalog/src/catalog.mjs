export function listTasks(tasks, status) {
  return tasks.filter(task => status === undefined || task.status === status);
}
