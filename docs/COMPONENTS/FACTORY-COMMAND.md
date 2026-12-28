# Factory command

`factory <group> <command>`: the factory's command line, and the entry point of each of its workers (spec 5.6 names it). `factory --help` prints every group's usage. Part of the [factory plane](README.md#factory-plane).

- **v1:** `apps/factory/src/cli.ts`, a module for each group in `apps/factory/src/commands`.
- **Later:** `factory keys`, for visitor keys (spec 5.6).

## What it does

- **Event logs.** It moves event-log folders in and out of the store, refusing to mix [samples](SAMPLES.md) with real events.
- **Evidence.** Its capture step (Playwright: a screenshot and where the probe looked) is how the probes keep evidence.
- **Admin.** `factory admin` runs the [admin service](ADMIN-SERVICE.md), and `factory admin enrol` prints a one-time code to enrol a passkey (`make enrol` runs it as its own role), revoking every passkey and session first with `--revoke-others`.
- **The line.** `factory line serve` runs the [line](ORCHESTRATOR.md). `factory line stop` and `factory line start` stop and start it as Martin's own role (`make stop-the-line` and `make start-the-line`, each with `REASON`), recording `--reason` if he gives one; the console's header does the same through the [admin service](ADMIN-SERVICE.md#stopping-and-starting-the-line). `factory line take`, `new-work` and `close` set what the line takes, switch new work and close a work item (`make take-the-line`, `make new-work`, `make close-work-item`). The autonomy level is a control of the console's alone ([admin service](ADMIN-SERVICE.md#the-lines-controls)).
- **Guardrails.** `factory guardrails` takes every guardrail's proof outside an attack and records each as the proofs' role, from a clean checkout of `main` (`make guardrails`, [guardrails](GUARDRAILS.md)).
- **Probes.** `factory probes run` runs the [probes](PROBES-AND-CRAWLER.md), and `factory probes once` prints what each check finds without writing to the inbox.
