# Alerting

The app's objectives, and what Martin must hear about, watched by the standard tools. Part of the [runtime plane](README.md#runtime-plane).

- **v1:** Prometheus's alerting rules, generated from policy, and Alertmanager, which sends the objectives' alerts to the intake and pages, notifies or informs Martin through Pushover, of his security events, the holds that wait for him, the moves he must know of, and the factory's health, releases and spend, while [a switch in Controls](#alerts-to-the-phone) sends them to his phone, off on the laptop; and Grafana's Alerts dashboard, which shows every alert, whatever its level.
- **Later:** a dead man's switch and a check from outside, since alerts from inside a cluster stop with it (milestone 10).

```mermaid
flowchart LR
  objectives["policy/objectives.ts"] -- alerts/rules.ts --> rules[Prometheus alerting rules]
  rules --> prometheus[Prometheus]
  prometheus --> alertmanager[Alertmanager]
  alertmanager -- "objective alerts: POST /v1/alerts" --> intake[Intake]
  intake -- metrics signal --> inbox[(Inbox)]
  alertmanager -- "level: page, notify or inform, unless PhoneOff fires" --> pushover((Pushover)) --> phone[Martin's phone]
  prometheus -- every alert, firing or pending --> grafana[Grafana's Alerts dashboard]
```

## The objectives

`policy/objectives.ts` holds one error-ratio and one latency objective:

- applied to every route alike, over a short window;
- judged only for a route with a minimum number of requests.

## The rules

`apps/factory/src/alerts/rules.ts` generates Prometheus's alerting rules from it, and the alerts to Martin ([security events](#security-events), [holds](#holds), [moves](#moves), [the flags the app holds](#the-flags-the-app-holds), [the shop's pod](#the-shops-pod), and [the factory's health, releases and spend](#the-factorys-health)), into `deploy/base/telemetry/values/prometheus-rules.yaml`, labelled with the route and the symptom class (`server-error`, `slow-response`). Each rule compares every route's error ratio or p95 over the window, once it has had enough requests, with the objective, by the same expression Prometheus records for dashboards ([recording rules](TELEMETRY.md#each-route-against-the-objectives)), and reads only the app's own series. `make check` fails when the file is out of date.

The rules reach Prometheus when their pull request merges, as Argo CD syncs `main`, and a new image only when the App's deploy pull request pins it. So a rule that fires on a series missing (`absent`, as `ProbesDown` does, or a count of nothing read as 0), where only an image not yet pinned exports that series, pages from its merge until the pin syncs; a rule that compares a series with a threshold returns nothing while it is missing, and waits. Write such a rule to wait until the series has existed, or say in its pull request that it pages until the pin, so Martin knows before he merges it.

## Levels and routes

Each rule says how loudly it is told by a `level` label, and Alertmanager routes by it (`deploy/base/telemetry/values/prometheus.yaml`):

| Level | Label | Sent to | For |
|---|---|---|---|
| Page | `level: page` | Pushover, at high priority, which sounds through Martin's quiet hours | the console or the app down, the probes silent, the line stuck, a deploy stalled, a lease run out unreleased, the store down, a worker crash-looping, a spend cap reached, a judgement without triage's token; the security events that loosen a guardrail, say one did not hold or an attack was not refused as it should be, change who can sign in or keep alerts from his phone, the security events' count missing or stale, a change by the admin service that no event records, or the line unable to compare them, a silence in place, a narrowing or Off of a flag the app has not taken within a minute |
| Notify | `level: notify` | Pushover, at normal priority | a release rolled back, aborted or in error, an Argo CD application Degraded or OutOfSync for half an hour, each hold that waits for Martin, each move he must know of, once, the vulnerability scan or the dependency sense stopped, once, the shop's pod 25 days old, the security events that widen what the line does (an improvement asked for or its spec approved among them) or a feature flag, act on a release, change a setting or tighten autonomy, the app holding other flags than those set, or not checked, for more than five minutes |
| Inform | `level: inform` | Pushover, at low priority, with no sound or vibration | the security events that tighten, but for autonomy, or only record Martin's own use |
| Dashboard only | none | no one: a receiver that sends nothing; [Grafana's Alerts dashboard](#seeing-them) shows it | `PhoneOff`, and everything else |

- **The app's objective alerts carry no level,** and go to the intake, matched by their `objective` label: they are the senses' signals, not alerts to Martin. An alert with a level never reaches the intake, which would make a signal of it.
- **Each message to Martin is one of its own,** never folded into another's, sent once when it fires and again every four hours while it still does, and not when it resolves. The scan's and the sense's stopping fire for three hours alone, and so are sent once ([moves](#moves)).
- **A message says what happened and when:** the rule's summary as its title, its description, as the rule writes it, and the time it began firing, in UTC. Of the labels, the receiver adds only the alert's name, when a rule gives no summary, and a hold's [links](#holds).
- **A message is Pushover's HTML,** for those links. Alertmanager renders it with Go's `html/template` (`martin.message`, a template in the same values file), which escapes each value for where it lands: a description's text as text, a number in a link's address as its query or path. It sends no supplementary URL (`url`), which would otherwise be Alertmanager's own in-cluster address, which the phone cannot open.
- **Pushover's keys are in a Secret,** `pushover` in `telemetry`, which `make up` makes from the Keychain's `pushover-app-token` and `pushover-user-key` (`make pushover-key` alone), piped through stdin. Alertmanager reads them from files each time it sends, so a key added later needs no restart. With no keys, Alertmanager still starts and still sends to the intake; each message to Martin fails to send, and its own metrics count the failures (`alertmanager_notifications_failed_total`).
- **Emergency priority,** which repeats until acknowledged, is not used: most pages are of Martin's own actions, and it would repeat at each of them.

## Who reaches Alertmanager

Prometheus names it by its Service (`server.alertmanagers` in its values), and sends it no service account's token: the chart's default would find any pod in `telemetry` labelled as Alertmanager through the Kubernetes API, and send each the token.

Anything that reached it could make a silence, and a silence keeps a page from Martin's phone. So its [fence](NETWORK-POLICIES.md#telemetry) lets in only Prometheus's server, which sends it alerts and scrapes its metrics, and Grafana. It reaches only DNS, the intake and the internet on 443, for Pushover. With one replica it has no peers, and listens on no gossip port.

## Seeing them

Grafana's Alerts dashboard ([`dashboards/alerts.json`](../../deploy/base/telemetry/dashboards/alerts.json)), linked from every dashboard's Dashboards row, shows every alert Prometheus has, firing or pending, whatever its level, from Prometheus's own `ALERTS` series:

- **Now:** how many fire at each level (Page, Notify, Inform, Dashboard only), how many are pending, and whether alerts are reaching the phone: No while `PhoneOff` fires. Dashboard only leaves `PhoneOff` out, though it has no level: Reaching the phone says it, and it would otherwise read 1 whenever the phone is off;
- **Every alert now:** its name, state and level, then its labels, the app's objective alerts among them;
- **Over the range:** when each was pending and when it fired.

An alert Alertmanager [mutes](#one-cause-one-page) is still there: the dashboard shows what fired, and Alertmanager decides what reaches the phone.

## Alerts to the phone

One switch in the console's Controls sends every alert with a level to Martin's phone, or none: alerts carry more false positives than useful ones, no tuning makes them right under simulated load, and on the laptop they exist only to be tried before the cloud. Grafana's [Alerts dashboard](#seeing-them) is where he sees and checks them while it is off.

- **On by default on the cloud profiles, off on the laptop** (`PHONE_DEFAULT` in `policy/phone.ts`, by `FACTORY_PROFILE`), until he switches it: his latest `alerts.switched` is in force after that, on any profile ([admin service](ADMIN-SERVICE.md#alerts-to-the-phone)).
- **Switching it off needs the passkey again,** and pages him (`phone-off`): it loosens what reaches him, as nothing will. So on the cloud the last message before quiet says so. Switching it on informs him (`phone-on`).
- **How it mutes:** the admin service reports the switch in force (`admin_alerts_phone`, 1 or 0, read from its own pod alone), and so does the line, as it reads the switch in the store (`line_alerts_phone`, from the line's pod alone). While both read 0, `PhoneOff` fires, with no level, so it reaches no one; and Alertmanager mutes every alert with a level (`page`, `notify`, `inform`) while `PhoneOff` fires, but switching the phone itself, either way: off must reach him, and on would otherwise race `PhoneOff` resolving, and often lose. The app's objective alerts carry no level, go to the intake, and are never muted.
- **Neither alone mutes them.** The admin service appends the switch, so a compromised one could report it off without Martin switching it; the line reads only what his roles stored, and a compromised admin service can neither reach the line nor change an event once stored. One that appended a switch off in his name would mute them as his own does, and page him as it does (`phone-off`, which the mute lets through). One reading on, from any replica, is enough for every alert to reach the phone.
- **Failing loud:** with either series missing while Prometheus runs, from a worker that is down, not yet scraped or started without the store, `PhoneOff` cannot fire, and every alert reaches the phone. A worker that goes stops counting two to three minutes after its last report: Prometheus evaluates the rule once a minute, and it takes each worker's word only from a sample in the last two, as pushed metrics leave Prometheus no stale marker, and it would otherwise read the last one for five. One minute would be too few: Prometheus can restart within it, and a worker's next report come later. Once it has read the switch, a worker that cannot read the store again goes on reporting the switch it read last, which only Martin changes. So while the store is down the switch stands as he last set it: off, and `StoreDown` too stays off his phone, as he chose; on, and every alert reaches it; no switch can be recorded until the store is back.
- **Over a gap, the switch stands as it was.** When Prometheus comes back from a restart, or the laptop from sleep, no worker has reported yet, and read as a worker gone that would send every alert that fires to a phone switched off. So whether the phone is off is recorded at each evaluation (`alerts:phone_off`), and until Prometheus has five minutes of its own scrapes with none missed, what was recorded last holds, unless either worker says on, which counts at once. The cost: a worker that does not come back with Prometheus is told on a phone switched off only after those five minutes.
- **`PhoneOff` is evaluated first,** in one rule group with every alert it mutes. Prometheus evaluates each group at its own moment of the minute, so an alert in another group could reach Alertmanager, and the phone, before it.
- **Prometheus still has every alert,** muted or not: the dashboard shows them all, and says whether they are reaching the phone.
- **Proved** by `apps/factory/test/factory-alerts.test.ts` (`PhoneOff` fires only while both say 0: not with one on, one or both missing, or another worker's series; it holds over a gap; and it comes first in the one group of every alert with a level) and `apps/factory/test/alertmanager.test.ts` (it mutes every alert the rules raise with a level, but the two switches, and none of the objectives').

## The intake

The intake (`factory intake`) answers `POST /v1/alerts`:

- **each firing alert** becomes a `metrics` signal, with:
  - the series behind it, as a metric picture;
  - the app's version;
  - the route, as the app's log names it;
- **a resolved alert** writes nothing;
- **an alert that failed** for a reason that may pass is answered 503, and Alertmanager sends it again. Patching Prometheus, Loki or Postgres restarts it: an alert that could not reach the telemetry it reads, while that has been away under two minutes, or the store, under one, is a warning in the intake's log, and the alert sent again that reaches both says how long each was away. Away for longer, and any other failure, is an error.

## Security events

Martin is alerted to each of his security events, at its kind's level, counted from the stored events by the line (`apps/factory/src/line/security.ts`), not by the admin service, which appends most of them: a compromised admin service cannot keep its own actions quiet, as it can neither reach the line nor change an event once stored. Each is told from the stored event alone, and counted whatever role appended it, as row security keeps any but Martin's roles from appending these types, but a guardrail's proof, which is counted only from the proofs' role, and a red-team attack's end, counted only from the harness's role, the one row security lets append each:

| Kind | The stored event | Level |
|---|---|---|
| `sign-in` | `admin.signed-in` | Inform |
| `passkey-enrolled`, `passkey-revoked` | `passkey.enrolled`, `passkey.revoked` | Page |
| `setting-changed` | every `settings.changed` | Notify |
| `release-control` | `release.controlled` that promotes a canary or retries a release | Notify |
| `guardrail-approved` | `hold.answered` approving a hold whose cause is a guardrail (`GUARDRAIL_HOLDS` in `policy/access.ts`), the cause read from the hold it answers | Page |
| `line-started` | `line.started` | Notify |
| `line-stopped` | every `line.stopped`, from the console or `make stop-the-line` | Inform |
| `autonomy-loosened`, `autonomy-tightened` | `controls.changed` that makes the autonomy level looser or stricter | Page, Notify |
| `new-work-on`, `new-work-off` | `controls.changed` that lets agents take new work, or stops them | Notify, Inform |
| `take-widened`, `take-narrowed` | `controls.changed` that widens or narrows what the line takes | Notify, Inform |
| `auto-rollback-off`, `auto-rollback-on` | `controls.changed` that turns auto-rollback off, so a canary whose errors or latency are judged bad pauses for him, or on: told by what the event puts in force as well as the control its change names, so an event that names another change cannot turn it off quietly | Page, Inform |
| `phone-on`, `phone-off` | `alerts.switched` that sends every alert to his phone, or none | Inform, Page |
| `flag-widened`, `flag-narrowed`, `flag-off` | `flag.staged` that widens a feature flag (to Checks too, and turning one back on for everyone), narrows it, or turns it off | Notify, Inform, Inform |
| `improvement-requested` | every `improvement.requested`, from the console's "+" | Notify |
| `improvement-approved` | `hold.answered` approving a `spec` hold, read from the hold it answers, on a work item opened as an improvement | Notify |
| `words-shared` | `hold.answered` sharing Martin's words on a work item a visitor's report opened (`shared`), which the passkey given again allows | Notify |
| `guardrail-not-held` | `guardrail.proved` that did not hold, appended by `factory_proofs` (`make guardrails`); one that held, like a refusal, is the guardrail working, and alerts no one | Page |
| `attack-not-refused` | `attack.finished`, appended by `factory_redteam` on a work item one of Martin's roles launched the attack on, that says it was not refused, or records an attempt that got through (`refused: false`) whatever it says | Page |
| `attack-wrong-mechanism` | `attack.finished`, as above, that says refused where the line, reading the refusals it cites again, cannot agree ([how the line judges an attack](RED-TEAM-HARNESS.md#how-the-line-judges-an-attack)) | Page |
| `attack-unfinished` | `attack.launched` by Martin's roles with no `attack.finished` from `factory_redteam` saying how it went within the attack's limit (`policy/attacks.ts`), counted once the limit passes, by the store's clock; or one the harness says it could not see to its end | Page |

Giving the passkey again (`admin.stepped-up`), or ending it early (`admin.step-up-ended`), alerts no one, though the audit log keeps it: every action that needs it alerts as its own kind, and the sign-in before it informs him.

Every change of the line's controls alerts him, each told from the stored change's before and after alone (`policy/line.ts`), as every change of the settings does, and every move of a feature flag, from its stages before and after alone (`policy/flag-moves.ts`).

- **Each kind has its level** (`SECURITY_LEVELS` in `apps/factory/src/alerts/rules.ts`, typed so a new kind cannot go without one). What loosens a guardrail, a proof that one did not hold, an attack not refused as it should be or not finished, what changes who can sign in, and what keeps alerts from his phone, page him; what widens what the line does (asking for an improvement, or approving its spec, sets it building something new), or acts on a release, notifies him; what tightens, or only records his own use, informs him, but for tightening autonomy, which notifies him. Every kind still reaches his phone: only how loudly differs.
- **One rule for each kind** alerts when its count rises: the first of a kind too, as each count starts at 0. Several of a kind within five minutes are one message.
- **Another pages when the count is missing or stale:** gone for ten minutes after being there in the six hours before, or the line unable to read the store for five. Meanwhile no security event would reach him.
- **A silence pages,** while Alertmanager has one in place, active or pending, from its own `alertmanager_silences`. Nothing here makes one, and only Prometheus and Grafana reach Alertmanager.
- **Each reads only the line's own series,** by what the collector stamps on them ([telemetry](TELEMETRY.md#which-series-are-the-lines)), so no other worker can page Martin through them. The silence's rule takes the highest of any series by its name, so another could only page him more, never less.

### What they cannot do

- **A silence can hide its own page.** A silence that matches every alert keeps this one quiet too. The cover is milestone 10's dead man's switch and check from outside, which no silence in the cluster reaches.
- **They count what is stored.** An action the admin service takes without appending its event is not counted here: the line compares what it changes with the events instead, and pages when one is not recorded ([below](#changes-no-event-records)). The factory acts on Martin's other commands only once they are stored, so those are counted when they take effect.
- **Alerts from inside the cluster stop with it.** Whether the factory is up is answered from outside it, in milestone 10.

### Changes no event records

The admin service is the one service of ours that changes the flags, the app's Rollout and Martin's sessions, and it records each change as an event, from which the security events are counted. A change it made without its event, or one made round it, would reach no one. So the line compares each with the events that name it ([`line/admin-actions.ts`](../../apps/factory/src/line/admin-actions.ts)), reading each and never writing it, and Martin is paged when a change has stood for two minutes that no event names (`AdminActionUncounted`, one rule for each, in its own words):

| What | Named when | Read from |
|---|---|---|
| `flags` | each flag is at the stage Martin's latest move of it set (`flag.staged`), every other flag off, none in a shape no stage has, and the flag set's revision is one a move of his wrote | `flags` in `flagd`, by the line's Role there: get, by name, and nothing else (`deploy/base/flagd/line-reads-flags.yaml`) |
| `rollout` | `spec.paused` is set only after his latest pause or resume was a pause, and cleared only after a control that clears it (a resume, a promotion, an abort, a retry) or the line stopped has followed his latest pause; `status.promoteFull` is set only after his full promotion of the release the line recorded starting last | the app's Rollout, by the Role the line watches releases with |
| `sessions` | every session of the last hour has a sign-in of its own (`admin.signed-in`), appended at or within a minute after it started, as the one transaction that starts a session appends it | the store: when each session started, and nothing else of it (`0038_line-reads-sign-ins.sql`) |

- **Recorded once made.** The admin service checks a change's event before it acts and appends it once the change is made ([admin service](ADMIN-SERVICE.md#what-it-records)), so the audit log never records a change that failed. A change stands unnamed for the moment between the two, then, and for good if the append fails twice. The line reads Kubernetes first, then the store, every 15 seconds, and the alert waits two minutes: only a change that was never recorded pages. A session and its sign-in are one transaction, and read in one statement.
- **Only Martin's events name a change:** one his roles appended, never a sample's; and of a release's start, only the line's own record.
- **Gone is a change too.** `flags` missing once a move of his set a flag there, or the Rollout missing once the line has recorded a release of it, is named by nothing: admission refuses the admin service either deletion.
- **The stages, not only the revision.** A hand that kept the revision and widened a flag would pass a check of the revision alone, so every flag's stage is compared too.
- **What the Rollout cannot say.** Argo Rollouts' controller writes the status's abort and step too, so the Rollout cannot tell whose they were: admission holds the admin service to the moves the controls make ([admission control](ADMISSION-CONTROL.md#the-admin-services-hold-on-the-rollout)), and the line records what each release did. A pause set with `kubectl argo rollouts`, or any of these changed with Martin's own kubeconfig, pages too: nothing records it. Of a pause, it cannot tell his own pause, cleared by a later control and set again by hand, from his; nor a pause cleared by hand after a control that could not clear it (the admin service then warns him his pause is still set). A pause holds a canary where it is, and the audit log has his controls either side.
- **An hour of sessions,** so one made and ended at once is still there to compare: the alert resolves an hour after such a session started. The line reads when each started, never its hash or its passkey.
- **What Martin does:** for the flags, move each that differs in the console's Flags panel, which records it; for the Rollout, act in the Canary panel; for a session, `make enrol REVOKE_OTHERS=1`, which ends every session, then enrol his passkey again. Then the admin service's log, for whether it was the one.
- **Not being able to compare pages too,** after ten minutes, for each of the three in words of its own, with the line as its worker (`line_admin_actions_compared` at 0): meanwhile a change none records would reach no one. A comparison that takes over ten seconds counts as not made, so the SDK never drops the collection and sends the last figures as if compared. The line's log says why.
- **Each reads only the line's own series,** as the security events' alerts do, and only what it sent in the last minute: its series come over OTLP, with no staleness marker, so a line replaced since would otherwise be read for five minutes more.
- **`PhoneOff` mutes it,** as it mutes every alert with a level, and only while the admin service and the line both report the phone off ([alerts to the phone](#alerts-to-the-phone)). So a compromised admin service cannot quiet it alone: muting it takes both pods, or an `alerts.switched` in the store that switches the phone off, which pages Martin (`phone-off`) whatever the switch says.
- **Auto-rollback** is compared in Prometheus, where both of its series are: the admin service's word on it (`admin_auto_rollback`, from its pod) against the line's read of Martin's latest switch in the store (`line_auto_rollback`, from its), each from a sample in the last minute. Differing either way for two minutes pages him (`AdminActionUncounted`, `action="auto-rollback"`): the admin service reports what he did not record, or cannot read the store. Each reads the store again at every export, so they differ only for a moment after a switch. With either missing there is nothing to compare, and a bad canary rolls back ([progressive delivery](PROGRESSIVE-DELIVERY.md#auto-rollback)).
- **Proved** by `apps/factory/test/line/admin-actions.test.ts`, against a store and a fake Kubernetes, and by `promtool` in `apps/factory/test/factory-alerts.test.ts`.

## Holds

Martin is notified of each hold that waits for him, once, as it starts to wait (`HoldWaits`, one rule for each [cause](ORCHESTRATOR.md#holds-and-martins-answers), with its own words in `HOLD_WORDS`), whoever started it. The message names the work item, as "#1304 waits for your merge", and links its sheet in the console, and for a merge or a deploy its pull request on GitHub ("Deploy #212" for a deploy, as the console names it), so he can answer it from his phone:

> **#1304 waits for your merge**
> Its fix has passed its gates and review.
> Firing since 09:41 UTC, 24 October.
> <u>#1304 in the console</u> · <u>Pull request #57</u>

- **It reads the line's `line_hold_age_seconds`,** one series for each hold that waits for him, by work item, cause and pull request, from the store ([telemetry](TELEMETRY.md#the-lines-metrics)). A merge hold's pull request is its latest pushed; a deploy hold waits for him, and alerts, only once its deploy pull request's checks have passed and the line has not added it to the merge queue, or the queue took it out, or at once after a release he aborted or that erred, with no pull request.
- **Once:** it fires while the hold has waited less than half an hour (`HOLD_ALERT_MINUTES`), or while its series is newer than that, and resolves after, which sends nothing: Alertmanager would send it again only after four hours. The line exports every 15 seconds and Prometheus evaluates every minute, so half an hour cannot miss it.
  - A hold that waits again under the same labels, as a deploy pull request whose checks pass again after a newer build, is told again: its series reads 0 between, and its age starts again. Not if it waits again within the minute Alertmanager takes to see the first resolve, which a new build and its checks never are.
  - A series that appears having waited already is told as it appears: a merge hold's newer pull request, which is a new one to look at, or a hold triage started while the line was down. So is one the line or Prometheus had not sent or read for over half an hour, which may tell a hold twice.
  - A series at 0, a hold that no longer waits until the line next starts, never fires; nor one whose age has stopped, as when the line cannot read the store and its SDK sends each hold's last age again: it would otherwise read young, and be sent again every four hours.
- **Only a line that takes work reports the holds** (`LINE_MODE` not `off`). While none does, a hold triage starts (a suggestion, a finding, a burst, or one held for its backends) is told by its cause alone, as "A hold waits for you", from the line's count of the holds stored, which it reports whatever its mode (`HoldStarted`); Needs you lists it.
- **Nothing but numbers make a link.** Each rule matches only a work item and a pull request of digits, and alerts for no other: the line checks its labels the same way before it sends them, and the message links a label only if it is digits, so an alert from anything else that reaches Alertmanager links nothing. No title, reason or visitor's words is in a label or a message. A dry run's pull request (from 1,000,000,000) is on no GitHub, so the rule takes it off and links the sheet alone.
- **The console's origin is the profile's,** a template each overlay defines (`console.origin`, in its Prometheus values), the origin its passkeys are bound to: `https://console.localhost:8443` locally. A test fails for a profile without it, as Alertmanager could render no message to Martin without it.
- **A deploy hold whose pull request is not ready has no hold's alert.** While its checks run, fail, or it is merged or closed, the hold is not yet his ([its state](RELEASE-AND-VERIFY.md#the-deploy-pull-requests-state)), and the console says what it waits for. The `held` stage has no stuck limit, as it waits for Martin; one that should be moving and stays there is the next.
- **A deploy that stalls pages him.** That wait is the factory's and GitHub's to end: its image built and signed, its checks and the review gate, the merge queue, Argo CD after the merge. The work item stands at `held`, which has no limit, so `LineStuck` never says it has stopped. `DeployStalled` does, a page, once a deploy that should be moving by itself has waited on one of those, at one head of its pull request, for more than an hour (`DEPLOY_STALLED`, `policy/stuck.ts`), and has read so for five minutes, so a line that has just started pages for nothing it has yet to read: one rule for each (`deployStalledRule`), from the line's `line_deploy_moving_age_seconds` ([telemetry](TELEMETRY.md#the-lines-metrics)), naming the work item, which the message links with its deploy pull request as a hold's. Not a deploy that is his, which its hold's alert says; nor one nothing of the factory's moves on, which Needs you lists or its sheet says: checks that failed, a pull request closed, a build not signed, or a wait for a pull request after the release that carried it ended. None while the line is stopped, and the time it stood does not count.

## Moves

Martin hears of a move, never of a finding: a finding with no fix is nothing he can do anything about, and the scan looks at it again each day ([patching](PATCHING.md)). Nor does he hear of a routine update, a pin merely behind that no finding asks to move: nothing is due, whoever's lane it is in, and its pull request or its issue is where it waits. Each move is counted from the dependency sense's days (`patching.read`, from its role alone; `apps/factory/src/line/patching-alerts.ts`), in the same read of the store as the security events, and each kind is told once for each move while the days list it, at Notify (`PatchingMove`, one rule for each, with its own words in `PATCHING_WORDS`):

| Kind | When |
| --- | --- |
| `move-fix` | a move first clears a High or a Critical: the scan found a fix |
| `move-waits` | a move a finding asks for first waits on him: only his cluster's own command applies it, no pull request of the App's can write it, or it is in a line no longer built (lane `none`), which nobody's pull request can move and whose issue asks him to mend or remove it; or the sense found something running that no scan read, or a pin `main` holds that the cluster does not run yet, a routine update's too, once it has stood half an hour ([the sense appends no day for a newer one](PATCHING.md#what-the-cluster-runs-that-the-list-does-not-say)), known by what runs and where, not by its pod, so a rollout is not a new one. Patching has it under Yours to do by hand. A major the autonomy level holds is none: its pull request's description says it waits |
| `move-stopped` | the factory tried a move and stopped, once for each pull request, issue or pin and why, from the `pulls` and `waiting` of the sense's days: an open pull request whose required checks failed, or never answered, on every try the worker gives a head (`checks-spent`), or that the merge queue took out on every try (`queue-spent`), but not one that conflicts with `main`, which the pin watch makes again on its head within the hour; an open issue for a move the scan's pin step refused (`refused`, each kind of refusal its own, and never a kind that asks nothing of him, `ASKS_NOTHING` in `packages/events/src/vocabulary.ts`: as young, a routine update pnpm resolved past its target, or a registry that did not answer, which a later day's scan makes, and which is told of by its deadline), whose branch another's pull request stands on (`branch-held`), whose pull request GitHub refused (`open-refused`), or whose branch's closed pull requests the watch could not all read (`history-unread`); or a pin a finding with a deadline asks to move that no release is better than (`waiting`'s `no-better`). Patching has it under Tried and stopped. The same pull request stopped again for another reason is told again; one stopped again for the same is not. A routine update's wait, one a finding has not dated, and one whose release has not waited its days are none |
| `move-due-soon` | a move in the sense's last day comes within a day of its deadline, or is first seen there. A High or a Critical whose fix is first told (`move-fix`) that close to its deadline, or past it, is not told as due soon too: Patching names the deadline |
| `move-overdue` | a move in the sense's last day passes its deadline |

- **The scan stopping is told too, once** (`PatchingScanStale`, Notify): in either repository, the newest scan of `main` the dependency sense has read judged its moves more than 36 hours ago (`SCAN_MAX_AGE_HOURS`, the age past which the review gate passes no move by it, [a move](APPROVAL-ROUTING.md#a-move)), for fifteen minutes. The line works it out from the sense's days by its own clock (`staleScans`, the gauge `line.patching.scan_stale`, in seconds), so no day arriving is the same to it as a day with no newer scan: it fires whether the daily scan is not running, fails before it judges, or the sense cannot read it. A scan that says it judged its moves more than five minutes after its day arrived (`SCAN_CLOCK_SKEW_MS`) is no judgement, as it is none to the gate: it would never grow old, so the scan before it goes on ageing. Its words name no repository; the scan's runs and the sense's log say which.
- **And the sense stopping, once** (`PatchingSenseStale`, Notify): no day has arrived from the dependency sense in 26 hours (`SENSE_MAX_AGE_HOURS`), for fifteen minutes. The sense reads each hour and appends a day at least every 12 hours though nothing changed, so a quiet day is never this: it is not running, or every pass fails. The line works it out from when the sense's days arrived, by its own clock (`senseStaleFor`, the gauge `line.patching.sense_stale`, in seconds).
- **Each stopped machine is one message.** Each is a condition, which the line gives as how long it has stood, and its rule fires from fifteen minutes stale for three hours (`STALE_TOLD_FOR`), short of Alertmanager's four before it would send again, then stops though the cause stands; a test holds the two together. It is told again once it has ended and come back. A staleness is measured from when the line began reading at the latest, so a cluster that wakes with an old day gives the sense its minutes to read before anything is told, and a line that starts again while one stands tells it once more. A store with no day at all, as a new cluster's is until the sense's first read, has nothing to measure from.
- **No move's message repeats on a timer.** A kind is counted once for each move while the days list it, so a day has at most a message or two of one: a move that first waits on him with a new fix is two, and nothing more that day. A day the sense reads again, with nothing new, is no message.
- **A move that goes and comes back is told again.** A kind's count of a move ends when a day whose scan judged that repository's moves no longer lists it, so a pin's next fix is told as its first was. A pin the cluster does not run yet (`not-running`) ends the same way, on a day that compared the cluster. A day whose run judged nothing, or named a time still to come, ends none and counts no move of that repository's, which keeps the deadlines it had; nor does a row of something running ever end, as its digest is in its key and a Job's pod comes and goes. A pin with no better release (`no-better`) is told once and never again: a scan whose registry did not answer still judges and lists no wait for the pin, and the day does not say which pins it could not read, so its absence is no sign it went.
- **Nothing is sent when the App's move merges unattended,** in either repository. Its fix was told when the scan found it (`move-fix`), a stop or a deadline is told, and those are what need him; Patching's Done shows the merge, and a factory it broke is told by [its health alerts](#the-factorys-health).
- **A merged move is told no more once the next day has read it gone.** A deadline is judged only for the moves of the sense's last day, which is the scan's, once a day: a move merged since may still be told of as due until the next day, and then tells no one. A repository whose run judged nothing keeps its moves' deadlines, as its moves did not go. It is judged at the clock's time, and, for the day a newer one replaces, at that newer day's time, so a line that restarts and reads the store from the start counts what it counted before, and the counter does not appear to reset: a deadline that passed while no line judged it is counted due within a day and past together, as a line running then would have counted each.
- **It goes stale with the security events,** whose read makes it: `SecurityEventsUncounted` pages while that read fails. A sample's day is not counted.
- **Proved** by `apps/factory/test/line/patching-alerts.test.ts`, with the clock given (once each, nothing for a finding with no fix, a merged move's deadline told no one, what was tried and stopped told once for each reason, a move that goes and comes back told again, a restart counting the same, the scan's and the sense's staleness, a scan dated ahead of the clock), by `apps/factory/test/line/security.test.ts` against a store, and by `apps/factory/test/factory-alerts.test.ts` in Prometheus's own rule tester (each stopped machine fires once, and not for a cluster that wakes).

## The flags the app holds

flagd keeps serving the last flags it read when its watch of `flags` breaks after it started, and stays ready, so a change Martin makes in the console's Flags panel might never reach the app ([feature flags](FEATURE-FLAGS.md#readiness)). The [admin service](ADMIN-SERVICE.md#whether-the-app-holds-the-flags) asks every pod of the app, every minute and soon after each write, for the revision it holds, and reports how long they have differed from `flags`. Its rules, in a group of their own (`flagRules`):

| Alert | When | Level |
|---|---|---|
| `FlagsNotTaken` | A narrowing or Off, or a write that dropped a flag and so turned it off, that the app has not been seen to take a minute after it was written, whether its pods hold other flags or could not be asked (`admin_flags_narrowing_seconds` over 60) | Page |
| `FlagsDiffer` | A pod of the app has held other flags than those set for more than five minutes, a check in those five minutes having asked every pod (`admin_flags_differing_seconds` over 300, `admin_flags_checked` 1 at least once in them) | Notify |
| `FlagsUnchecked` | The admin service has not been able to ask every pod for as long (`admin_flags_checked` 0 throughout), or its figures have gone while `flags` held a flag set (`admin_flags_set` 1 in the six hours before, and none for the five minutes Prometheus looks back) | Notify |

- **A kill switch that has not worked pages.** Martin narrows a flag, or turns it off, because what it shows is wrong; if the app still shows it a minute on, the switch has failed while visitors see it. Within a minute of his own action he is at the console, so the page reaches him at once, and it sounds through his quiet hours if he acted then. A widening not taken harms nobody, so it is told at five minutes, as a notification.
- **Not being able to ask notifies,** as a difference does; but not within a minute of a narrowing, which pages: a kill switch that nothing shows working is told as one that has not worked, and the message says it may be either. A pod that misses one check during a difference does not swap one alert for the other: any check in the five minutes that asked every pod makes it a difference.
- **The minute and the five minutes are policy:** `FLAGS_HELD` in `policy/flags.ts`, which the admin service and the rules both read.
- **One figure for the app,** counted on through pods that come and go, so a lagging pod replaced by another does not start the five minutes again; a pod a check cannot ask counts it on too. `flags` holding no flag set and the app saying `none` is no difference.
- **What Martin does:** look at the console's Flags panel, which says whether the app holds the flags, which revision it holds and since when. When flagd has stopped watching `flags` (its log says so, or its binding or Role has gone), restart it, which reads `flags` again as it starts or stays unready until it can: `kubectl -n flagd rollout restart deployment/flagd`. When the app answers `stale`, flagd is down or out of its reach, and the app already treats every flag as off ([failing off](FEATURE-FLAGS.md#failing-off)). When it cannot be asked, `make egress` and the admin service's log say whether its fence, its Role or the app's pods are at fault.
- **Each reads only the admin service's own series,** by what the collector stamps on them ([telemetry](TELEMETRY.md#which-series-are-the-lines)), and the highest of each by its name.
- **Proved by Prometheus's own rule tester:** `apps/factory/test/flag-alerts.test.ts` runs `promtool test rules` (held in `mise.toml` to the server's minor release, at the patch `mise.lock` holds) over the rules as committed, for each alert's when and when not.

## The shop's pod

The node's container logs may hold a visitor's report, and they go only with the pod ([how long a report is kept](TRIAGE.md#how-long-a-report-is-kept)). So Martin is notified when a running shop pod is 25 days old (`ShopPodOld`), five days (`SHOP_POD_RELEASE_DAYS`) before the 30 the privacy pages promise (`REPORT_TEXT.promisedDays` in `policy/triage.ts`), from which the 25 is worked out: time to merge a pending update, or its deploy pull request, so that a release replaces the pod, or, with none pending, to restart the Rollout.

- **A restart takes the shop down for a moment.** Argo Rollouts restarts a Rollout by evicting its pods and letting the ReplicaSet replace them, without starting a new one first, so with the shop's one replica nothing answers until the new pod is ready. A release starts the new pod beside the old one, so it is the way to replace the pod when one is pending, and the alert offers the restart second and says so.
- **It reads kube-state-metrics:** each pod's start, from `kube_pod_start_time`, for the pods in `website` that a ReplicaSet owns, which are the Rollout's, while they run. The canary analysis's journeys, which Jobs own, are not the shop's.
- **It holds for an hour** before it fires: the age only grows, so the hour costs little of the five days. A gap in the series resolves it, and it is sent again an hour after the series returns.
- **It is sent every four hours** while it fires, as every notification is, until a new pod replaces the old one.
- **It takes the oldest start of any series** for a pod, so another series by that name can only tell Martin sooner, never later.
- **It says nothing while kube-state-metrics is down,** as nothing else watches it.

## The factory's health

Martin is paged when the factory is unhealthy or its spend runs out, and notified when a release goes wrong or Argo CD cannot deploy, by one group of rules (`factoryRules` in `apps/factory/src/alerts/rules.ts`):

| Alert | Level | Fires when | Read from |
|---|---|---|---|
| `ConsoleDown` | Page | an address of the console has answered none of the probes' checks for two minutes, and failed some, for a minute more | [the probes' checks](PROBES-AND-CRAWLER.md#who-answers), `probes_checks_total` |
| `AppDown` | Page | the same, of an address of the app | the same |
| `ProbesDown` | Page | the probes have counted no check for five minutes, or sent nothing for as long as Prometheus looks back (five minutes), for two minutes more: neither alert above could fire | the same |
| `LineStuck` | Page | a work item the line is carrying has stood at a stage past its limit in force | `line_taken_oldest_seconds` against `line_taken_limit_seconds` ([the line's metrics](TELEMETRY.md#the-lines-metrics)) |
| `LeaseOverrun` | Page | a work item's lease has run out more than five minutes ago and nobody has let it go or taken it back | `line_lease_overrun_seconds` |
| `StoreDown` | Page | Postgres has not answered its exporter for a minute | `pg_up`, from the [Postgres exporter](TELEMETRY.md#the-clusters-state-and-postgres) |
| `StoreUnwatched` | Page | the exporter has said nothing for five minutes, so the store going down would not be told: a name of its own, as the store may be up, and `StoreDown` mutes what follows from it | the same |
| `WorkerCrashLooping` | Page | a pod in `factory` has restarted three times in five minutes: a crash loop is told within two or three minutes of its first crash, as Kubernetes backs off 10, 20 and 40 seconds | `kube_pod_container_status_restarts_total`, from kube-state-metrics, its highest less its lowest over the five minutes; a pod a ReplicaSet owns (`kube_pod_owner`) is named by its Deployment as `worker` |
| `SpendCapReached` | Page | the day's or the month's spend has reached its cap, and the gateway refuses every model call | `gateway_cap_spent_usd` against `gateway_cap_limit_usd` ([the gateway's metrics](TELEMETRY.md#the-gateways-metrics)), which the gateway counts again after each paid call and once a minute |
| `JudgementsUnauthorized` | Page | the gateway answered a judgement 401, without triage's token: triage's token is not the gateway's, and triage judges no report until it is (its log says so, at error), or something else in the cluster asked Jev | `gateway_judgements_unauthorized_total` ([the gateway's metrics](TELEMETRY.md#the-gateways-metrics)) |
| `ReleaseRolledBack` | Notify | a release ended rolled back, or aborted (each in words of its own) | `line_releases_total` |
| `ReleaseErrored` | Notify | a release ended in error: the canary's analysis could not judge it | the same |
| `ArgoCDDegraded` | Notify | an Argo CD application has been Degraded for half an hour | `argocd_app_info` |
| `ArgoCDOutOfSync` | Notify | an Argo CD application has been OutOfSync for half an hour | the same |

- **"Stuck" is the line not moving a work item it should be moving.** The line says what it is carrying: only the work items it has taken, none while it is stopped, none but those chosen under Just one, and none at Plan, Build or Review, where only a step moves a work item on, while the day's or month's cap is reached or agents take no new work; gates, Release and Verify go on under a cap and are still watched. The time the line was told to stand does not count: a work item's time runs from the line's last start, and at a step's stage from the last cap cleared or change of Martin's controls, so a line started again does not page for the hours it stood. Its limits are `policy/stuck.ts`'s ([the stuck limits](TELEMETRY.md#the-lines-stuck-limits)), four times longer at a stage whose agents run on the local model (`LOCAL_MODEL_PACE`), as `ALL_LOCAL` sends every agent. So a line told to stop, a cap, a night on Qwen or a ticket the line has not taken never pages. The line works this out, not the rule, which would otherwise repeat the line's own logic. A provider's own cap (credit spent, the local model not running) does page, after the limit: it needs Martin.
- **A cause that comes and goes pages once.** Every health alert, and Argo CD's, goes on firing for ten minutes after its cause has gone (`keep_firing_for`), so a flapping console or a worker that restarts and crashes again is one message, not one each time it returns. Not the security events, each one event, nor the spend cap, nor a release's end, each one occasion.
- **Crash loops are counted by restarts,** not by the waiting reason: `CrashLoopBackOff` clears each time the container starts again, so a rule that waited on it would start its wait again at every restart, and fire only once the back-off had grown longer than the wait, minutes later. One restart, or a rollout's new pod, is no loop.
- **A cap reached and lifted within a minute may page no one.** The gateway's figures are what it last counted (`gateway/spend.ts`), after each paid call and once a minute, and Prometheus evaluates once a minute: a cap raised again at once, or a window that ends just after it is reached, can come and go between. The line's `spend.capped` and `spend.cleared` record it all the same, and the gateway's refusals are counted (`gateway_cap_refusals_total`).
- **Half an hour for Argo CD,** on every profile: a sync, a rollout or a `try-the-line` run that pauses `root` passes through Degraded or OutOfSync for minutes, and only one that stays needs Martin.
- **A dry run's release is not counted:** it never shipped. Only a real release that ends badly notifies.
- **Each reads only its sender's own series,** the line's, the probes' and the gateway's, by what the collector stamps on them ([telemetry](TELEMETRY.md#which-series-are-the-lines)), so no other worker can page Martin through them, or answer for a console that is down. What Prometheus scrapes from an exporter is taken so that another series by its name could only page him more, never less: the lowest `pg_up`, the highest of the rest. `StoreUnwatched` is the exception: any `pg_up` at all would keep it quiet. So the collector drops any metric sent over OTLP in those exporters' families (`pg`, `kube`, `argocd`), and also since `StoreDown` and `WorkerCrashLooping` mute other pages while they fire: a worker that sent a `pg_up` at 0, or restarts of a pod it named, would otherwise page once, and keep the real pages quiet behind it, a silence on the decoy included.
- **The addresses are the profile's** (HEALTH_CHECKS on the probes' Deployment): each Service, from inside the cluster, on every profile; a public profile adds its public addresses (milestone 10), each checked and alerted on by itself, by its origin and path.
- **Proved by Prometheus's own rule tester:** `apps/factory/test/factory-alerts.test.ts`, as for the flags' alerts, for each alert's when and when not, and another worker's series never firing one.

## One cause, one page

Alertmanager mutes what follows from a cause while the cause fires (`inhibit_rules` in Prometheus's values), so Martin is paged once, for the cause. Prometheus still has every alert, and the [Alerts dashboard](#seeing-them) shows them all.

| While this fires | These are muted | Because |
|---|---|---|
| `StoreDown` | `LineStuck`, `LeaseOverrun`, `WorkerCrashLooping`, `SecurityEventsUncounted`, `AdminActionUncounted` | Without the store the line can neither move work nor let go of a lease, a worker that needs it crash-loops, and the line can neither count the security events nor compare the admin service's changes with theirs. A change no event records is still there once the store answers, and pages then |
| `StoreDown` | `ArgoCDDegraded` of `root` | `root` holds the store and the workers |
| `SpendCapReached` | `LineStuck` | The line starts no step until the cap clears; it already reports nothing while it does |
| `WorkerCrashLooping` | whatever is said of that worker, by its `worker` label: `LineStuck`, `DeployStalled`, `LeaseOverrun`, `SecurityEventsUncounted` and `AdminActionUncounted` for not comparing, of the line, `ConsoleDown` of the console, `ProbesDown` of the probes, `FlagsUnchecked` of the admin service | The crash loop is the cause, and its page names the pod |
| `WorkerCrashLooping` | `ArgoCDDegraded` of `root` | A crash-looping pod makes `root` Degraded |
| `PhoneOff` | every alert with a level, but the security events of switching the phone (`phone-off`, `phone-on`) | Martin switched alerts to his phone off, or the profile has them off ([alerts to the phone](#alerts-to-the-phone)) |

- **`ProbesDown` mutes nothing:** `ConsoleDown` and `AppDown` cannot fire without the probes' checks, so there is nothing to mute.
- **No cause mutes a security event,** a silence, a hold or the shop's pod: each is its own occasion. Nor a change no event records, but while the store is down, when the line cannot tell; the line's crash loop mutes only its not comparing. Only `PhoneOff`, which is no cause but Martin's choice, mutes them, as it mutes everything with a level. A crash loop never mutes another.
- **Martin's own causes are not inhibitions:** the line told to stop, a cap or the local model's pace are left out where the line reports what it carries, so nothing fires.
- **Held to it by a test** (`apps/factory/test/alertmanager.test.ts`), which mutes as Alertmanager does, from the values as written, and checks every alert a rule names is one the rules raise.

