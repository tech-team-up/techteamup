# Hold all work

One switch for all the assistant's work, in the app's sidebar (phone: the account menu, and a strip while on).
[how-it-works.md](how-it-works.md) holds the full behaviour; this is the design record.

## Why one switch
When the model allowance runs out, or the owner wants everything to stop for any other reason, work has to
stop everywhere at once and come back in the same shape afterwards. Pausing every task and scheduled job
one by one from outside the app takes several moving parts that only an agent can run, has to be re-applied
on each pass, and has to be undone task by task. The switch does it in one place: the app holds admission
itself, so there is nothing to re-apply and nothing to restore by hand.

## What it covers
- Task turns, helpers, workers and their scheduled checks: the app's own run line and Pause.
- The agent's scheduled jobs that ask the app for a run slot before their agent starts (the agent-side
  run-slot add-on, see "Run slots" in how-it-works.md): a held one waits there, and a running one is cancelled
  on its next beat through the agent's own cron cancellation.
- Not covered: scheduled jobs that run a script with no agent (host health checks and watchdogs among
  them), jobs of agents without the run-slot add-on, the host's own timers, and chats with the assistant
  outside the app.

## Rules
- Nothing the app or a schedule would start by itself starts while it is on.
- What the owner does themselves goes ahead and stays let through until it is off: Resume, a message on a
  task, Run now, a task from their Ask box. A Send later message arriving on its own does not count.
- Turning it off carries on exactly the tasks it paused. The owner's own pauses and delays stay.
- The end time is optional. The suggested one is the soonest reset of a Claude account at its limit
  (from the usage add-on's reading); none is offered when no Claude account is at its limit, or without
  that reading.
- Let-through turns carry on with whatever model the agent can answer with; they never wait for Claude or
  hold themselves again.

## Display and execution reconciliation
A global hold is separate from a task's workflow status. Idle and queued Working tasks are shown as On hold in the held section, never counted as active Working. Their pending input, original status, individual pauses and delays remain untouched. Owner decisions and reviews stay visible. The API returns on_hold alongside the preserved workflow status, and a held Working task's status_label is On hold. A single-task Resume on this overlay lets through only that task.

Hold activation, restart and the minute safety pass examine actual live task turns and attached workers, including Done tasks. A Done task's last turn is stopped; a Done task with detached workers receives stop-only cleanup and is never restarted by releasing the hold.

## Work started outside the line
Jobs an agent starts on its own host and leaves running (a detached batch that sends messages, say) never pass through the app's line, so the app can't hold them. They should check the same switch before each action, by reading `work_hold` through the app's authenticated MCP tools, and fail closed: while held, or when the hold can't be read, don't act. A batch stopped this way is not replayed; what it had left stays in its own queue for the next permitted run. Host health checks, the app's own services and business data services are not task execution and stay on.
