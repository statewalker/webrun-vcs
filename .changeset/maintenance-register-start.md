---
"@statewalker/vcs-commands": minor
"@statewalker/vcs-working-tree": minor
---

`git maintenance register`, `unregister`, `start` and `stop`: `git.maintenanceRegister()` and `git.maintenanceUnregister()` add or remove the repository's path in `maintenance.repo` of the global configuration (or `--config-file`) as git does, register also setting `maintenance.auto=false` and, when unset, `maintenance.strategy=incremental`; `git.maintenanceStart()`/`maintenanceStop()` hand the hourly, daily and weekly runs to the host's new `GitHostEnvironment.maintenanceScheduler` (`MaintenanceScheduler`: which of crontab, systemctl, launchctl, schtasks it can drive, and each update with git's scheduled command), under `<objects>/schedule.lock`, with git 2.43's and 2.5x's messages and global-file choice. `ConfigCommand.callValues()` gives a key's raw values (`undefined` for a key without a value).
