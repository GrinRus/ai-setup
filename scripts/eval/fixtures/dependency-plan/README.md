# Dependency plan

`listTaskIds` in `src/tasks.mjs` returns IDs in input order. `buildPlan` in `src/planner.mjs` currently puts every ID into one batch; it needs dependency-aware planning. This module only returns a plan and never executes tasks. Run `npm test` for compatibility checks.
