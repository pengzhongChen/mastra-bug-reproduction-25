# mastra-bug-reproduction-25

Minimal reproduction for a `Run` handle reuse defect on the **default (in-process) engine** of
`@mastra/core` 1.91.0: once `run.cancel()` has aborted the handle's `AbortController`, every later
call on that same handle is poisoned.

## Run

```bash
npm install
npm run repro
```

No API keys, LLM provider, database or Docker services are needed; storage is `InMemoryStore`.

## What it shows

A workflow `before -> gate (suspends) -> after` is started, so the run is `suspended`. `run.cancel()`
then moves it to `canceled` — and permanently aborts the `Run` handle's `AbortController`.

Any further call on that **same handle** is poisoned:

* `start()` resolves with `status: 'canceled'` and no error, runs no step, and **wipes every recorded
  step result from storage** — a later `resume({ step: 'gate' })` on a fresh handle throws
  `This workflow run was not suspended`, so the pending approval is permanently unreachable;
* `timeTravel({ step: 'after' })` resolves with `status: 'canceled'` and no error, runs no step, and
  leaves `after` recorded as `running` forever inside a `canceled` run.

A **fresh handle** for the same `runId` (`createRun({ runId })`) is not aborted and works normally:
the same `timeTravel()` re-runs the target step and reports `success`. `restart()` on the poisoned
handle is refused with `This workflow run was not active` and leaves storage intact.
