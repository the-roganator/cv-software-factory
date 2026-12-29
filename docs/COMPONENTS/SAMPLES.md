# Samples

What the console shows in development and in its tests, where there is no real work. Part of the [factory plane](README.md#factory-plane).

- **v1:** twenty-six hand-written work items (`packages/samples`), typed against the events.

## What they cover

Seven are fixes as the line makes them:

- rounds of review;
- a wait for Martin's merge;
- the four ways a mechanism holds a fix;
- a run on the local model.

Their screenshots are real: the app, with each sample's change made in a scratch copy.

The work items are of every kind but a planner's finding and a red-team attack, and those that have closed cover every outcome but no change and an attack's. None is an attack, as Martin launches each live: the console's browser tests bring their own (`apps/console/test/attacks`).

Around the fixes are:

- releases step by step, some carrying two work items and some none, with rollbacks, aborts, one the analysis could not judge, a dry run and a canary still in flight;
- a fix that persisted and went round again, and a ticket reopened;
- improvements, from a spec waiting for Martin to a flag on for everyone, one of them turned off at Checks;
- refusals, among them the gateway's at a work item's cap, admission control's, and the GitHub worker's, each signed and one changed afterwards;
- a run of `make guardrails` whose egress proof did not hold (`packages/samples/src/proofs.ts`), and the dependency sense's days (`packages/samples/src/patching.ts`).

The scoreboard counts them against an invented key.

## How they are kept

- Exported as an event log that `make check` keeps current, each event with the store's role that would append it (`packages/samples/src/roles.ts`), so the console reads who recorded a refusal from the samples as it does from the store. `events.ndjson` holds each event's public view, which the console, its tests and the replay site read as they read any log. Beside it, `private.ndjson` holds each event's own summary and payload where its public view changes them (a visitor's words, a withheld move's package), so `make samples` (`factory events load`) appends a sample as a real event is appended: its payload checked against its schema, and its public view made by the store, never taken from the log. A test loads them and holds every public view the store made to the log's. The samples are invented, so the private half is published with the rest; the export refuses one that holds an address or anything shaped like a secret but the one the samples make up for the redactor.
- Checked against the answer key in the private repository.

The cluster's store holds real events (`make real-store`).
