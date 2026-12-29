# Workers and images

Where the gateway, the GitHub worker, triage, the intake, the log watcher, the line, the probes, the crawler, the traffic generator, the dependency sense, the red-team harness and the admin service run. Part of the [factory plane](README.md#factory-plane).

- **v1:** one Deployment each in `factory` (`deploy/base/factory`), one replica.
- **Later:** Spaces or S3 for artifacts, a cloud secret store for the key.

What each may write:

| Store | Workers |
|---|---|
| The [event store](EVENT-STORE.md), each as its own role | The gateway, triage, the intake, the log watcher, the line, the probes, the crawler, the dependency sense, the red-team harness and the admin service |
| The artifacts volume, which the console mounts read-only | Triage, the probes, the crawler, the GitHub worker for its dry runs and the refusals it keeps, and the line for its runners' logs |
| The gateway's cassettes volume | The gateway alone |

The traffic generator writes to neither, and sends only its telemetry. The GitHub worker writes nothing to the event store: it reads Martin's autonomy level and whether the line is stopped there ([the deploy queue](GITHUB-WORKER.md#the-deploy-queue)).

## Images

Three images, built by `build.yml`, signed there by digest with cosign's keyless signing as that workflow on main, each with an SBOM of each platform from Syft attested beside it. Each is pinned by digest per profile in a pull request the App opens (ADR 0005; [supply chain](SUPPLY-CHAIN.md)).

| Image | What it is | Runs |
|---|---|---|
| `factory` | Distroless Node | The gateway, the GitHub worker, triage, the intake, the log watcher, the line, the traffic generator, the dependency sense, the red-team harness and the admin service; and the [scoreboard](SCOREBOARD.md#where-it-runs), in its own namespace |
| `factory-browser` | From the pinned Playwright image, with its own Node replaced by `mise.toml`'s, running as an unprivileged user | The probes, the crawler and the canary's journeys |
| `factory-runner` | Node, git, this repository's pnpm (from `mise.lock`), the Agent SDK | The [runners'](AGENT-RUNNERS.md) Jobs and the red-team harness's egress pod; the line and the harness are each given its pinned reference as `RUNNER_IMAGE` |

Chromium runs without its own sandbox, which the restricted Pod Security Standard refuses it, so the pod's other fences carry that. It sets text unhinted (`--font-render-hinting=none`, `BROWSER_LAUNCH` in `apps/factory/src/capture.ts`), as every browser the factory launches does, the console's browser tests included, and as Chrome on a desktop does. On Linux, Chromium would otherwise hint a web font fully, snapping each glyph's advance to a whole pixel, so small text would come out squeezed or stretched. System fonts, which the app uses, are set the same either way.

## Secrets

- **The gateway's cassettes** are on a volume only it mounts, so recordings of real reports stay in the cluster.
- **The gateway's keys.** `make up` creates a Secret for each provider's, from `TYPESAFE_API_KEY` and `ANTHROPIC_API_KEY` or the Keychain, through stdin and no file. Without TypeSafe's, the gateway replays every judgement, whatever its mode; without Anthropic's, it replays agents' calls to Claude only in a mode that replays, and refuses them otherwise ([modes](LLM-GATEWAY.md#modes-and-cassettes)).
- **The GitHub worker's key.** `make up` creates its Secret from the Keychain's `factory-github-app-key` the same way. With none, that worker only reads public repositories, unauthenticated ([without a key](GITHUB-WORKER.md#without-a-key)).
- **The traffic generator's signing key.** `make share-key`, which `make up` runs, makes it once, in the cluster and nowhere else: an Ed25519 key in the Secret `share-signing-key`, which only the generator mounts, with its public half in the app's ConfigMap `share-key` ([feature flags](FEATURE-FLAGS.md#the-shares-signed-ids)). With none, the generator sends no id.
- **Triage's token for judgements.** `make judgements-token`, which `make up` runs, makes it once, in the cluster and nowhere else: 32 random bytes in the Secret `judgements-token`, which only triage and the gateway name, and triage needs to start; without it the gateway answers every judgement 401 ([the gateway](LLM-GATEWAY.md#judgements)).
