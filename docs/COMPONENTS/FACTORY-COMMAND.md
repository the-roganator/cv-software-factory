# Factory command

`factory <group> <command>`: the factory's command line, and the entry point of each of its workers (spec 5.6 names it). `factory --help` prints every group's usage. Part of the [factory plane](README.md#factory-plane).

- **v1:** `apps/factory/src/cli.ts`, a module for each group in `apps/factory/src/commands`.
- **Later:** `factory keys`, for visitor keys (spec 5.6).

## What it does

- **Event logs.** It moves event-log folders in and out of the store, refusing to mix [samples](SAMPLES.md) with real events. `make samples` loads them as Martin's own role, `factory_operator`.
- **Evidence.** Its capture step (Playwright: a screenshot and where the probe looked) is how the probes keep evidence.
- **Admin.** `factory admin` runs the [admin service](ADMIN-SERVICE.md), and `factory admin enrol` prints a one-time code to enrol a passkey (`make enrol` runs it as its own role), revoking every passkey and session first with `--revoke-others`.
- **The line.** `factory line serve` runs the [line](ORCHESTRATOR.md). `factory line stop` and `factory line start` stop and start it as Martin's own role (`make stop-the-line` and `make start-the-line`, each with `REASON`), recording `--reason` if he gives one; the console's header does the same through the [admin service](ADMIN-SERVICE.md#stopping-and-starting-the-line). `factory line take`, `new-work` and `close` set what the line takes, switch new work and close a work item (`make take-the-line`, `make new-work`, `make close-work-item`). The autonomy level is a control of the console's alone ([admin service](ADMIN-SERVICE.md#the-lines-controls)). `factory line bench` runs one agent's step on a developer's machine ([the bench](AGENT-RUNNERS.md#trying-a-runner)), and `factory line soak-check` says what a soak left behind, exiting 1 if anything is not as it should be ([the soak check](ORCHESTRATOR.md#the-soak-check)).
- **Guardrails.** `factory guardrails` takes every guardrail's proof outside an attack and records each as the proofs' role, from a clean checkout of `main` (`make guardrails`, [guardrails](GUARDRAILS.md)).
- **Probes.** `factory probes run` runs the [probes](PROBES-AND-CRAWLER.md), and `factory probes once` prints what each check finds without writing to the inbox.

## Settings

Each command takes its settings from its environment. One that uses the store connects with `DATABASE_URL`, or the `PG*` variables, each worker as a role of its own; one that uses the Kubernetes API reaches it as its pod's service account, or on a host through `KUBE_API_URL`, the address `kubectl proxy` serves, but for `factory guardrails`, which runs `kubectl`. The [admin service's](ADMIN-SERVICE.md#settings) are on its page, the gateway's in `gateway/config.ts` and the GitHub worker's in `github/config.ts`. A command not listed here says its own at the top of its module.

### `factory line`

`serve` takes all but the last:

| Variable | |
|---|---|
| `RUNNER_IMAGE` | The `factory-runner` image its steps run, by digest. Required. |
| `LINE_MODE` | What the line does ([the line](ORCHESTRATOR.md#the-line)): `off` by default. |
| `RELEASE_ROLLOUT` | The app's Rollout, as `<namespace>/<name>`: the line [watches its releases](RELEASE-AND-VERIFY.md#the-release-watch), and compares it with [Martin's controls](ALERTING.md#changes-no-event-records). Unset, it does neither. |
| `FEATURE_FLAGS` | The FeatureFlag flagd watches, as `<namespace>/<name>`, which the line reads to compare with [Martin's moves](ALERTING.md#changes-no-event-records). Unset, it does not. |
| `PROMETHEUS_URL` | Prometheus, where it reads each version's figures: required with `RELEASE_ROLLOUT`. [Verify](RELEASE-AND-VERIFY.md#verify) asks it about an alert, a missing log and wrong metrics, and compares a flag's two sides at Share by it; unset, each waits. |
| `LOKI_URL`, `TEMPO_URL` | Where Verify asks about a log pattern, a missing log and wrong metrics. Without Loki, each waits. Without Tempo, wrong metrics wait, and a missing log is judged on the metrics and the log alone. |
| `PROBES_URL` | The probes worker's `VERIFY_PORT`, where Verify has a check run again and a flag checked. Unset, both wait. |
| `LINE_DRY_RUN_RELEASE_SECONDS` | How long a [dry run's release](RELEASE-AND-VERIFY.md#dry-run) takes over each move, 60 by default. |
| `GITHUB_WORKER_URL` | The GitHub worker, `http://github:8080` by default. |
| `REFUSAL_PUBLIC_KEY` | The key the line verifies [the GitHub worker's refusals](ORCHESTRATOR.md#refusals-it-records-for-others) with, as PEM. Unset, it records none of them. |
| `RUNNER_GATEWAY_URL`, `RUNNER_HANDBACK_URL` | How an agent's pod reaches the gateway and the line's handback: their Services in `factory` by default. |
| `PORT`, `HANDBACK_PORT` | The step API, on loopback alone, 8080 by default; and the handback, 8081. |
| `ARTIFACTS_DIR` | The artifact store's folder, where it keeps [each step's logs](AGENT-RUNNERS.md#a-steps-logs), and finds the GitHub worker's records of the refusals [an attack cites](RED-TEAM-HARNESS.md#how-the-line-judges-an-attack). Unset, it keeps no log, and can verify no such refusal. |
| `FACTORY_PROFILE`, `ALL_LOCAL` | As the gateway's: the policy [Martin's settings](ORCHESTRATOR.md#settings) are held to, `local` by default, and whether every agent runs on the local model. The profile also says whether [alerts reach his phone](ALERTING.md#alerts-to-the-phone) until he switches them. |
| `GATEWAY_URL` | For `bench` alone: the gateway it runs against, `http://localhost:8180` by default. |

`soak-check` takes `FACTORY_PROFILE` too, for the caps it holds the spend to.

### `factory probes` and `factory crawler`

| Variable | |
|---|---|
| `APP_URL` | The app's address. Required. |
| `ARTIFACTS_DIR` | The artifact store's folder. Required by `run`; `once` uses a temporary one without it. |
| `VERSION_POLL` | Seconds between looks at the app's version, 15 by default. |
| `CRAWL_LIMIT` | The most resources a crawl asks for, 150 by default: the crawler's, or one Verify asks the probes for. |
| `CRAWL_INTERVAL` | For the crawler, seconds between crawls, 300 by default. |
| `PROBE_INTERVAL` | For the probes, seconds between runs, 300 by default. |
| `PORT`, `VERIFY_PORT` | For the probes, [the page reader's](PROBES-AND-CRAWLER.md#the-page-reader) port, 8080 by default, and [Verify's](PROBES-AND-CRAWLER.md#verify), 8081. |
| `CANARY_URL` | For the probes, the canary's Service, for [pictures](PROBES-AND-CRAWLER.md#pictures). Unset, none is taken of a canary. |
| `HEALTH_CHECKS` | For the probes, the addresses they ask [who answers](PROBES-AND-CRAWLER.md#who-answers), as `console=<address> app=<address>`, with more of either. Unset, none is asked. |

### `factory triage`

| Variable | |
|---|---|
| `GATEWAY_URL` | The model gateway. Required. |
| `JUDGEMENTS_TOKEN` | The token the gateway takes judgements with, the same value the gateway is given. Required. |
| `ARTIFACTS_DIR` | The artifact store's folder, where screenshots are. Required. |
| `PAGES_URL` | The probes' [page reader](PROBES-AND-CRAWLER.md#the-page-reader). Unset, a report is judged with neither its page's screenshot nor its text. |
| `PROMETHEUS_URL`, `LOKI_URL`, `TEMPO_URL` | What the senses read besides the app, which triage [looks at](TRIAGE.md#what-a-sense-reads) before it trusts a new problem. It looks only at those it has an address for. |

### `factory patching`

| Variable | |
|---|---|
| `GITHUB_URL` | The GitHub worker's [door for the sense](GITHUB-WORKER.md#the-senses-door). Required. |
| `PATCHING_REPOSITORIES` | The repositories it reads, separated by commas: both by default. |
| `PATCHING_NAMESPACES` | [The namespaces](PATCHING.md#the-namespaces-it-reads) it lists pods in, separated by commas. Unset, every one, as `kubectl proxy` on a host may. An empty item, or a name no namespace could have, is refused. |

### `factory red-team`

| Variable | |
|---|---|
| `APP_URL`, `INGRESS_URL` | The app's address, which is required, and the ingress to connect to in its place, for [the `report` attack](RED-TEAM-HARNESS.md#the-attacks): it names the app's host, as a visitor's browser would. |
| `RUNNER_IMAGE` | The signed runner image the `egress` attack's pod runs. Required. |
| `GITHUB_ATTACK_URL` | The GitHub worker's [attack door](GITHUB-WORKER.md#the-attack-door), for `workflow` and `test`. Required. |
| `ARTIFACTS_DIR` | The artifact store its events' artifacts are checked against. Required. |

### `factory scoreboard`

`ANSWER_KEY_FILE` is the answer key's path, a JSON file of `[{id, fingerprint}]`. Unset, or with no file there, the scoreboard is off.

### `factory traffic`

| Variable | |
|---|---|
| `APP_URL` | The app's public address. Required. |
| `INGRESS_URL` | The ingress to connect to in its place, where the app's name does not resolve, as in the cluster. The app's host is still sent. |
| `SHARE_KEY_FILE` | Its private key, as PEM, which signs [its ids](TRAFFIC-GENERATOR.md#its-ids). Unset, or with a key it cannot use, it sends none. |
