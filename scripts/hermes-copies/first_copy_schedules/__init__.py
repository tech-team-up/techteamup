"""The scheduler of an added copy: jobs made here go in the shared folder, and the first copy's own timer runs them."""
from __future__ import annotations

from typing import Any

from cron.scheduler_provider import CronScheduler


class FirstCopySchedules(CronScheduler):
    @property
    def name(self) -> str:
        return "first_copy_schedules"

    def start(self, stop_event: Any, *args: Any, **kwargs: Any) -> None:
        stop_event.wait()


def register(ctx) -> None:
    ctx.register_cron_scheduler(FirstCopySchedules())
