// A task with its own worker running is Working, never Waiting (OWN_WORKER_RULE).
// A worker attached to a Waiting task used to leave it Waiting, and the task's next summary-only
// update was then refused for a Waiting it never asked for. Now the worker moves the task to Working
// and the wait it had is kept on the task (held_wait), so when the worker ends and only the outside
// party's step is left, status "waiting" alone puts it back as it was: same party, same start, same
// give-up date and Done except line.

export function heldWait(task) {
  try {
    const h = JSON.parse(task?.held_wait || 'null');
    return h && h.waiting_on ? h : null;
  } catch {
    return null;
  }
}

// Moves a Waiting task to Working and keeps its wait. Returns the wait kept, or null when the task
// was not Waiting (nothing changed).
export function holdWait(db, task, why, at = Date.now()) {
  if (task?.status !== 'waiting') return null;
  const held = {
    waiting_on: task.waiting_on || '',
    waiting_since: task.waiting_since || null,
    check_at: task.check_at || null,
    give_up_at: task.give_up_at || null,
    done_except: task.done_except || '',
  };
  const moved = db.prepare("UPDATE tasks SET status = 'working', held_wait = ?, needs = '', check_at = NULL, give_up_at = NULL, done_except = '', updated_at = ? WHERE id = ? AND status = 'waiting'")
    .run(JSON.stringify(held), at, task.id).changes;
  if (!moved) return null;
  db.prepare('INSERT INTO waiting_log (task_id, at, what, reason, by) VALUES (?, ?, ?, ?, ?)')
    .run(task.id, at, 'Working while its own worker runs; the wait is kept for when it ends', why || '', 'app');
  return held;
}

// What the agent is told when the task was moved (one sentence it can act on).
export function heldNote(ref, held, worker) {
  return `${ref} was Waiting on ${held.waiting_on}; with its own worker ${worker} running it is Working now (a task with its own worker running is never Waiting), and this was applied. The wait is kept: when the worker has ended and only ${held.waiting_on}'s step is left, task_update(status "waiting") puts it back as it was (add check_at if its next check has passed).`;
}
