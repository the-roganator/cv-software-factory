# One entry point for the factory. `make` on its own lists the targets.

CLUSTER := software-factory
CONTEXT := k3d-$(CLUSTER)
# The volume k3s's data directory lives on, outside the node, so the cluster can move to a new k3s (deploy/k3d/cluster.yaml).
STATE := k3d-$(CLUSTER)-state
# Where k3d writes Traefik's HelmChartConfig on the node (deploy/k3d/cluster.yaml's `files`), and `make up` after it.
TRAEFIK_CONFIG := /var/lib/rancher/k3s/server/manifests/custom/traefik-config.yaml
# Where k3d writes the Gateway API CRD chart's HelmChartConfig, which stops k3s v1.37.3 installing it in a loop.
GATEWAY_API_CRD_CONFIG := /var/lib/rancher/k3s/server/manifests/custom/gateway-api-crd-config.yaml
KUBECTL := kubectl --context $(CONTEXT)
# mise.toml holds Argo CD's CLI to the minor release this chart runs (its appVersion): move them together.
ARGOCD_CHART := 10.20.14
# The Postgres the console's live browser tests run beside, as in CI: the cluster's, whose one pin is its StatefulSet's.
POSTGRES := $(shell sed -nE 's/^ +image: (postgres:[^ ]+@sha256:[0-9a-f]{64})$$/\1/p' deploy/base/postgres/statefulset.yaml | head -1)
# The branch, or commit, Argo CD deploys this repository's deploy/ from, the charts' values with it (root's patch, in
# deploy/argocd/root.yaml). `make up REVISION=my-branch` tries a change there before it merges, as platform.yml makes
# a cluster from a pull request's commit; the app's repository is still read from its main.
REVISION ?= main
# Set by the platform check alone (.github/workflows/platform.yml): root also takes deploy/argocd/platform-check.yaml's
# patches, which leave out what would read GitHub from the check's cluster. Never set on a cluster of Martin's.
PLATFORM_CHECK ?=
# The registries file k3s pulls through, when the cluster is made (`k3d cluster create --registry-config`): the
# platform check gives it deploy/k3d/ci-registries.yaml, CI's copies in GHCR. Unset, each image comes from its own.
K3D_REGISTRIES ?=
# The private checkout, which holds the answer key: `make up` gives the scoreboard each entry's id and fingerprint.
PRIVATE_DIR ?= $(CURDIR)/../cv-software-factory-private
# The workers whose store roles, one each, are members of `factory_worker`
# (packages/store/migrations/0022_worker-roles.sql).
STORE_WORKERS := triage line gateway probes crawler intake logs
# The local certificate authority behind the console's HTTPS, outside the repository (scripts/local-ca.ts).
LOCAL_CA = $(or $(shell node scripts/local-ca.ts dir),$(error node cannot say where the local CA is: run 'mise install'))

# $(call as-martin,role,command): run a command on the host as one of Martin's own roles in the store, through a
# port-forward to Postgres: `operator` for his commands, which only his roles may append
# (packages/store/migrations/0023_martins-commands.sql), and `enrol` for `factory admin enrol`. Its password is in a
# Secret no pod reads, made here if it holds none, and set on the role here as the database's owner
# (packages/store/src/operator.ts), so it works on any cluster as soon as it is made. A store not yet migrated has no
# operator, and the owner appends there; it cannot enrol at all.
as-martin = $(call password,factory,postgres-$(1)) && \
	{ $(KUBECTL) -n factory port-forward svc/postgres 15432:5432 >/dev/null 2>&1 & forward=$$!; \
	trap 'kill $$forward' EXIT; sleep 2; \
	secret() { $(KUBECTL) -n factory get secret "$$1" -o jsonpath='{.data.password}' | base64 -d; }; \
	export PGHOST=127.0.0.1 PGPORT=15432 PGDATABASE=factory; \
	role="$$(secret postgres-$(1) | PGUSER=factory PGPASSWORD="$$(secret postgres)" \
		node packages/store/src/operator.ts factory_$(1))" && \
	if [ "$$role" = factory ]; then from=postgres; else from=postgres-$${role\#factory_}; fi && \
	PGUSER="$$role" PGPASSWORD="$$(secret $$from)" $(2); }
as-operator = $(call as-martin,operator,$(1))

# $(call namespace,name): create a namespace unless it exists, and never touch one that does. Argo CD makes each of ours
# from deploy/base/namespaces.yaml, with its pod security label; applying a bare Namespace over one would take that
# label, and Argo CD's tracking, away until Argo CD synced it again, and pods there would be admitted without the
# restricted profile meanwhile. One made here gets them when Argo CD syncs it. Made only when the cluster says there is
# none: any other failure to read it stops here.
namespace = { made="$$($(KUBECTL) get namespace $(1) -o name --ignore-not-found)" && \
	{ [ -n "$$made" ] || $(KUBECTL) create namespace $(1) >/dev/null; }; }

# $(apply-secret): apply the Secret on stdin, server-side, which keeps its data in the Secret alone: a client-side apply
# keeps a copy in the Secret's last-applied annotation too, and a server-side apply over one takes that copy away.
apply-secret = $(KUBECTL) apply --server-side --field-manager=make --force-conflicts -f -

# $(call password,namespace,name[,key[,more]]): give a Secret a random password under key (`password` unless named), made
# once, with any more data. Made only when the cluster says the Secret holds none there: a Secret with an empty one, or
# none, is made again, and any other failure to read it stops here. The password goes through stdin, never a command
# line, and is checked before it is stored, so a failed openssl stops here rather than store an empty one that each
# later run would keep.
password = $(call namespace,$(1)) && \
	{ held="$$($(KUBECTL) -n $(1) get secret $(2) -o jsonpath='{.data.$(or $(3),password)}' --ignore-not-found)" && \
	{ [ -n "$$held" ] || { fresh="$$(openssl rand -hex 24)" && [ -n "$$fresh" ] && printf %s "$$fresh" | \
		$(KUBECTL) -n $(1) create secret generic $(2) --from-file=$(or $(3),password)=/dev/stdin $(4) --dry-run=client -o yaml | \
		$(apply-secret) >/dev/null; }; }; }

# $(call empty-flags[,--dry-run=server]): leave `flags` in `flagd` with no flag and no revision, as Argo CD makes it, or
# ask the cluster whether it may. A change, never a deletion, which admission refuses and flagd would not follow; and a
# JSON patch, as a merge patch to `{}` takes nothing away. A cluster with no `flags`, or not its kind yet, has nothing to
# empty; any other failure to read it stops here.
empty-flags = { held= && \
	kind="$$($(KUBECTL) get crd featureflags.core.openfeature.dev -o name --ignore-not-found)" && \
	{ [ -z "$$kind" ] || held="$$($(KUBECTL) -n flagd get featureflags.core.openfeature.dev flags -o name --ignore-not-found)"; } && \
	{ [ -z "$$held" ] || $(KUBECTL) -n flagd patch featureflags.core.openfeature.dev flags --type json \
		-p '[{"op":"replace","path":"/spec/flagSpec/flags","value":{}}]' $(1) >/dev/null; }; }

# How long `make up` waits for root, and then every Application, to sync: long enough for a new cluster, which pulls
# about 3 GB of images before root syncs, 15 minutes' worth at 30 Mbit/s. One that has them syncs in moments.
SYNC_TIMEOUT ?= 15m

# $(deployed): wait for Argo CD to have deployed everything, then say where it is. An Application reads healthy before
# it has deployed anything, so wait for each to sync before its health; root syncs first, and then every other
# Application exists. Then everything healthy, except the website, whose health is its release's
# (scripts/wait-deployed.sh). All the while, each Application still Progressing is refreshed every 15 seconds: Argo CD
# refreshes none when its CRDs are established, and a sync wave would otherwise wait minutes for that
# (scripts/refresh-while.sh).
define deployed
@echo "Waiting for Argo CD to deploy everything (a few minutes the first time)..."
@KUBECTL="$(KUBECTL)" scripts/refresh-while.sh sh -c ' \
	$(KUBECTL) -n argocd wait application/root --for=jsonpath="{.status.sync.status}"=Synced --timeout=$(SYNC_TIMEOUT) >/dev/null && \
	$(KUBECTL) -n argocd wait applications --all --for=jsonpath="{.status.sync.status}"=Synced --timeout=$(SYNC_TIMEOUT) >/dev/null && \
	KUBECTL="$(KUBECTL)" scripts/wait-deployed.sh'
@$(MAKE) --no-print-directory status
endef

# $(cluster-held): refuse while another session holds the cluster (`try begin` takes it, `try end` gives it back: the
# try-the-line skill), naming the holder; the holder itself (TRY_HOLDER) goes ahead, and FORCE=1 goes ahead anyway.
# It looks at the lock as the target starts and does not hold it: it stops a session that did not know, and does not
# serialise two that race.
define cluster-held
@node scripts/cluster-lock.ts check $(if $(FORCE),--force)
endef

.DEFAULT_GOAL := help
.PHONY: help cluster-node up down upgrade-cluster upgrade-toolchain gateway-key github-key pushover-key scoreboard-secrets worker-secrets share-key refusal-key scan-state-key judgements-token check check-static check-tests status sim sim-in-turn e2e e2e-in-turn zap zap-in-turn egress admission-ready eval samples real-store bench-down tidy stop-the-line start-the-line take-the-line new-work close-work-item enrol guardrails drill-vulnerability

help: ## List the targets
	@awk 'BEGIN { FS = ":.*## " } /^[a-z0-9-]+:.*## / { printf "  \033[1m%-16s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

# The cluster's node alone, made when there is none, without Argo CD or anything it deploys: `make up` makes it first,
# and the platform check makes it in a step of its own, to pull Argo CD's images into it before the install
# (scripts/platform-pull-first.sh).
cluster-node:
	@docker info >/dev/null 2>&1 || { echo "Docker isn't running. Start OrbStack (or another runtime) and try again."; exit 1; }
	$(cluster-held)
	@# The cluster's state lives off its node, on a volume made first, which k3d leaves when it deletes the cluster:
	@# `make upgrade-cluster` moves the cluster to a new k3s on it. One left without a cluster is a move's that stopped.
	@k3d cluster list $(CLUSTER) >/dev/null 2>&1 || { \
		if docker volume inspect $(STATE) >/dev/null 2>&1; then \
			echo "  $(STATE) holds a cluster's state, and there is no cluster: 'make upgrade-cluster' makes it again on it, 'make down' deletes it."; exit 1; fi; \
		docker volume create --label software-factory.cluster=$(CLUSTER) $(STATE) >/dev/null && \
		{ k3d cluster create --config deploy/k3d/cluster.yaml $(if $(K3D_REGISTRIES),--registry-config $(K3D_REGISTRIES)) || { docker volume rm $(STATE) >/dev/null; exit 1; }; }; }

up: cluster-node ## Create the local cluster; Argo CD then deploys everything from main (or REVISION=<branch>); refused while another session holds it (FORCE=1)
	@# A cluster without the console's HTTPS port gets it in place: k3d makes the cluster's load balancer again, and keeps
	@# everything in the cluster, the store included. The load balancer's configured ports, so a stopped one counts too.
	@docker inspect -f '{{json .HostConfig.PortBindings}}' k3d-$(CLUSTER)-serverlb | grep -q '"443/tcp"' || { \
		echo "  This cluster has no HTTPS port: adding 127.0.0.1:8443, which restarts its load balancer and nothing else."; \
		k3d cluster edit $(CLUSTER) --port-add 127.0.0.1:8443:443@loadbalancer; }
	@# The Kubernetes API's binding is fixed when the cluster is made, and `k3d cluster edit` cannot move it: a cluster
	@# made before deploy/k3d/cluster.yaml bound it to 127.0.0.1 still publishes it on every interface. Said, not mended:
	@# only a cluster made again moves it, which `make upgrade-cluster` does, keeping the store.
	@# Each address it is published on, a line each; with none, or no load balancer to read, it says nothing.
	@hosts="$$(docker inspect -f '{{range index .HostConfig.PortBindings "6443/tcp"}}{{println .HostIp}}{{end}}' k3d-$(CLUSTER)-serverlb 2>/dev/null)"; \
	if [ -n "$$hosts" ] && printf '%s\n' "$$hosts" | grep -qvx '127\.0\.0\.1'; then \
		echo "  This cluster's Kubernetes API is published beyond 127.0.0.1. Only a cluster made again binds it there: 'make upgrade-cluster', which keeps everything in it."; fi
	@# Traefik's HelmChartConfig, which turns off its version check (deploy/k3d/cluster.yaml): k3d writes it only as it
	@# makes a cluster, so one made before gets it here, in the same place, where k3s applies it and starts Traefik again.
	@docker exec k3d-$(CLUSTER)-server-0 test -e $(TRAEFIK_CONFIG) || { \
		echo "  This cluster's Traefik checks for new releases: writing its HelmChartConfig, which restarts Traefik and nothing else."; \
		config="$$(yq -e '.files[] | select(.destination == "k3s-manifests-custom/traefik-config.yaml") | .source' deploy/k3d/cluster.yaml)" || { \
			echo "  deploy/k3d/cluster.yaml has no file for k3s-manifests-custom/traefik-config.yaml: nothing written." >&2; exit 1; }; \
		printf '%s\n' "$$config" | \
			docker exec -i k3d-$(CLUSTER)-server-0 sh -c 'mkdir -p $(dir $(TRAEFIK_CONFIG)) && cat >$(TRAEFIK_CONFIG).part && mv $(TRAEFIK_CONFIG).part $(TRAEFIK_CONFIG)'; }
	@# The Gateway API CRD chart's HelmChartConfig (deploy/k3d/cluster.yaml), likewise: without it k3s v1.37.3 installs
	@# that chart again every few seconds. Written, k3s installs it once, and nothing restarts.
	@docker exec k3d-$(CLUSTER)-server-0 test -e $(GATEWAY_API_CRD_CONFIG) || { \
		echo "  This cluster installs the Gateway API CRDs in a loop: writing their HelmChartConfig, which installs them once."; \
		config="$$(yq -e '.files[] | select(.destination == "k3s-manifests-custom/gateway-api-crd-config.yaml") | .source' deploy/k3d/cluster.yaml)" || { \
			echo "  deploy/k3d/cluster.yaml has no file for k3s-manifests-custom/gateway-api-crd-config.yaml: nothing written." >&2; exit 1; }; \
		printf '%s\n' "$$config" | \
			docker exec -i k3d-$(CLUSTER)-server-0 sh -c 'mkdir -p $(dir $(GATEWAY_API_CRD_CONFIG)) && cat >$(GATEWAY_API_CRD_CONFIG).part && mv $(GATEWAY_API_CRD_CONFIG).part $(GATEWAY_API_CRD_CONFIG)'; }
	helm upgrade --install argocd argo-cd --repo https://argoproj.github.io/argo-helm --version $(ARGOCD_CHART) \
		--kube-context $(CONTEXT) --namespace argocd --create-namespace \
		--values deploy/argocd/values.yaml --wait --timeout 5m --hide-notes
	@# Passwords live only in the cluster: made here once, never committed.
	@$(call password,factory,postgres)
	@$(call password,factory,postgres-console)
	@$(call password,factory,postgres-metrics)
	@$(call password,factory,postgres-admin)
	@# The proofs' role, which `make guardrails` connects as from the Mac; the migrate Job sets it.
	@$(call password,factory,postgres-proofs)
	@# The red-team harness's role, which is no member of the workers'; the migrate Job sets it.
	@$(call password,factory,postgres-redteam)
	@# The dependency sense's role, which is no member of the workers' either; the migrate Job sets it.
	@$(call password,factory,postgres-patching)
	@# The GitHub worker's role, which reads the autonomy level and whether the line is stopped, and nothing else; the
	@# migrate Job sets it.
	@$(call password,factory,postgres-github)
	@$(MAKE) --no-print-directory worker-secrets
	@$(MAKE) --no-print-directory gateway-key
	@$(MAKE) --no-print-directory github-key
	@$(MAKE) --no-print-directory pushover-key
	@$(MAKE) --no-print-directory scoreboard-secrets
	@$(MAKE) --no-print-directory share-key
	@$(MAKE) --no-print-directory refusal-key
	@$(MAKE) --no-print-directory judgements-token
	@$(call password,telemetry,grafana-admin,admin-password,--from-literal=admin-user=admin)
	@$(MAKE) --no-print-directory local-tls
	@# The revision quoted whole, then with what a sed replacement reads (`&`, `\`, the `|` it is delimited by) escaped.
	revision='$(subst ','\'',$(REVISION))'; revision="$$(printf '%s' "$$revision" | sed 's/[&|\\]/\\&/g')" && \
		sed -E -e "s|^( *targetRevision: )main$$|\\1$$revision|" -e "s|^( *value: )main$$|\\1$$revision|" deploy/argocd/root.yaml | \
		{ if [ -n '$(PLATFORM_CHECK)' ]; then yq '.spec.source.kustomize.patches += load("deploy/argocd/platform-check.yaml")'; \
		else cat; fi; } | \
		$(KUBECTL) apply -f -
	$(deployed)

down: ## Delete the local cluster, and everything in it; refused while another session holds it (FORCE=1)
	$(cluster-held)
	k3d cluster delete $(CLUSTER)
	@# Its state, and any copy a move kept: k3d deletes neither.
	@volumes="$$(docker volume ls -q --filter label=software-factory.cluster=$(CLUSTER))"; \
		[ -z "$$volumes" ] || docker volume rm $$volumes >/dev/null
	@echo "  The local certificate authority stays, trusted, for the next 'make up'. 'make untrust-ca' removes it."

upgrade-cluster: ## Move the local cluster to the k3s deploy/k3d/cluster.yaml pins, keeping everything in it (KEEP=1 keeps the copy taken first; BACK=1 goes back to it); refused while another session holds it (FORCE=1)
	@docker info >/dev/null 2>&1 || { echo "Docker isn't running. Start OrbStack (or another runtime) and try again."; exit 1; }
	$(cluster-held)
	@scripts/upgrade-cluster.sh $(CLUSTER) deploy/k3d/cluster.yaml $(if $(BACK),back,upgrade)
	@# Everything `make up` makes once (the keys, the passwords, the console's certificate, Argo CD and root) is in
	@# the state the move kept, so it waits for Argo CD alone.
	$(deployed)

upgrade-toolchain: ## Move mise and every tool in mise.toml to its newest release as old as minimum_release_age, here and on this machine, then check them (DRY=1 says what would move); from a clean worktree of main
	@mise exec -- node scripts/upgrade-toolchain.ts $(if $(DRY),--dry-run)

.PHONY: local-tls untrust-ca

# The console's HTTPS: a local certificate authority that may sign for `localhost` names only, made once and kept
# outside the repository; the Mac's trust in it, for TLS servers only, asked for once; and its certificate for the
# console, renewed in its last 30 days, in the Secret Traefik serves it from. Declining the trust prompt leaves the
# console behind a browser warning, and the admin sign-in unusable, until the next `make up` asks again.
local-tls: ## Make the console's certificate (and its local authority) if due, have the Mac trust it, and give it to Traefik
	@node scripts/local-ca.ts issue
	@node scripts/local-ca.ts trust
	@$(call namespace,factory)
	@$(KUBECTL) -n factory create secret tls console-tls --cert="$(LOCAL_CA)/tls.crt" --key="$(LOCAL_CA)/tls.key" \
		--dry-run=client -o yaml | $(apply-secret) >/dev/null

untrust-ca: ## Stop the Mac trusting the local certificate authority, and delete it; the next `make up` makes another
	@node scripts/local-ca.ts untrust

# The gateway's keys, TypeSafe's and Anthropic's, from the environment or the macOS Keychain, go to the cluster and
# nowhere else: each is piped through stdin, never written to a file or put on a command line. Without one this makes no
# Secret, and leaves one made before. A gateway with no TypeSafe key replays every judgement, and one with no Anthropic
# key refuses agents' calls to Claude, as it runs in `record` here (docs/COMPONENTS/LLM-GATEWAY.md). Restart the gateway
# after changing a key: it reads them when it starts.
gateway-key:
	@key="$${TYPESAFE_API_KEY:-$$(security find-generic-password -s typesafe-api-key -w 2>/dev/null)}"; \
		if [ -n "$$key" ]; then \
			printf %s "$$key" | $(KUBECTL) -n factory create secret generic typesafe --from-file=api-key=/dev/stdin --dry-run=client -o yaml | \
				$(apply-secret) >/dev/null && echo "  The gateway has the TypeSafe key, so it records what Jev answers."; \
		else echo "  No TypeSafe key (TYPESAFE_API_KEY, or the Keychain's typesafe-api-key): the gateway only replays judgements, unless the cluster has a key already."; fi
	@key="$${ANTHROPIC_API_KEY:-$$(security find-generic-password -s anthropic-api-key -w 2>/dev/null)}"; \
		if [ -n "$$key" ]; then \
			printf %s "$$key" | $(KUBECTL) -n factory create secret generic anthropic --from-file=api-key=/dev/stdin --dry-run=client -o yaml | \
				$(apply-secret) >/dev/null && echo "  The gateway has the Anthropic key, so agents' calls reach Claude."; \
		else echo "  No Anthropic key (ANTHROPIC_API_KEY, or the Keychain's anthropic-api-key): agents' calls to Claude are refused, unless the cluster has one already."; fi

# The factory's GitHub App key, from the environment (GITHUB_APP_PRIVATE_KEY, as PEM) or the macOS Keychain (base64,
# because the Keychain prints a value with newlines as hex), goes to the cluster the same way: through stdin, decoded on
# the way. Without it the GitHub worker reads and writes nothing. Restart the worker after changing the key.
github-key:
	@if [ -n "$${GITHUB_APP_PRIVATE_KEY:-}" ] || security find-generic-password -s factory-github-app-key >/dev/null 2>&1; then \
			{ if [ -n "$${GITHUB_APP_PRIVATE_KEY:-}" ]; then printf '%s\n' "$$GITHUB_APP_PRIVATE_KEY"; \
				else security find-generic-password -s factory-github-app-key -w | base64 -d; fi; } | \
				$(KUBECTL) -n factory create secret generic github-app --from-file=private-key=/dev/stdin --dry-run=client -o yaml | \
				$(apply-secret) >/dev/null && echo "  The GitHub worker has the App's key, so it acts as the factory in GitHub."; \
		else echo "  No App key (GITHUB_APP_PRIVATE_KEY, or the Keychain's factory-github-app-key): the GitHub worker reads and writes nothing."; fi

# Pushover's application token and Martin's user key, from the environment (PUSHOVER_APP_TOKEN, PUSHOVER_USER_KEY) or
# the macOS Keychain, go to Alertmanager the same way: through
# stdin, as one Secret's two entries, never written to a file or put on a command line. Without both there is no
# Secret, and any made before is deleted: Alertmanager still comes up and still sends the app's objective alerts to the intake, but nothing reaches
# Martin's phone. Alertmanager reads the keys each time it sends, so a change needs no restart.
pushover-key: ## Give Alertmanager Pushover's keys from the Keychain (pushover-app-token, pushover-user-key)
	@token="$${PUSHOVER_APP_TOKEN:-$$(security find-generic-password -s pushover-app-token -w 2>/dev/null)}"; \
		user="$${PUSHOVER_USER_KEY:-$$(security find-generic-password -s pushover-user-key -w 2>/dev/null)}"; \
		if [ -n "$$token" ] && [ -n "$$user" ]; then \
			$(call namespace,telemetry) && \
			printf 'app-token=%s\nuser-key=%s\n' "$$token" "$$user" | \
				$(KUBECTL) -n telemetry create secret generic pushover --from-env-file=/dev/stdin --dry-run=client -o yaml | \
				$(apply-secret) >/dev/null && echo "  Alertmanager has Pushover's keys, so pages and notifications reach Martin's phone."; \
		else $(KUBECTL) -n telemetry delete secret pushover --ignore-not-found >/dev/null || \
				echo "  Could not delete the old pushover Secret: Alertmanager may still page with the keys it had."; \
			echo "  No Pushover keys (PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY, or the Keychain's pushover-app-token and pushover-user-key): nothing reaches Martin's phone."; fi

# The scoreboard's Secrets (deploy/base/scoreboard). Its role's password, made once, is in two: `factory`'s, for the
# migrations that set it, and the scoreboard's own, for its pod. The answer key, each entry's id and fingerprint and
# nothing else, goes from the private checkout to the cluster through stdin, checked as the scoreboard checks it, never
# written to a file. Without the checkout there is no key, and any key written before is deleted: the scoreboard is off.
# It reads the key when it starts, so this restarts it. The migrations set the role's password from `factory`'s Secret
# when Argo CD next syncs, so on a cluster made before the scoreboard, run this before the deploy that brings it.
scoreboard-secrets: node_modules ## Give the scoreboard its password, and the answer key from the private checkout (PRIVATE_DIR)
	@$(call namespace,scoreboard)
	@$(call password,factory,postgres-scoreboard)
	@password="$$($(KUBECTL) -n factory get secret postgres-scoreboard -o jsonpath='{.data.password}' | base64 -d)" && \
		[ -n "$$password" ] && printf %s "$$password" | \
		$(KUBECTL) -n scoreboard create secret generic postgres --from-file=password=/dev/stdin --dry-run=client -o yaml | \
		$(apply-secret) >/dev/null
	@if [ -d "$(PRIVATE_DIR)/defects" ]; then \
			key="$$(node scripts/answer-key.ts "$(PRIVATE_DIR)")" && printf %s "$$key" | \
				$(KUBECTL) -n scoreboard create secret generic answer-key --from-file=key.json=/dev/stdin --dry-run=client -o yaml | \
				$(apply-secret) >/dev/null && echo "  The scoreboard has the answer key, so it counts the tickets."; \
		else $(KUBECTL) -n scoreboard delete secret answer-key --ignore-not-found >/dev/null && \
			echo "  No private checkout at $(PRIVATE_DIR): no answer key, and the scoreboard is off."; fi
	@$(KUBECTL) -n scoreboard delete pod -l app.kubernetes.io/name=scoreboard --ignore-not-found >/dev/null

# The traffic generator's signing key, for a flag's share stage (docs/COMPONENTS/FEATURE-FLAGS.md): an Ed25519 key
# pair, made once. The private key is the Secret share-signing-key in `factory`, which only the generator mounts; once
# made, that Secret is the source, and the app's ConfigMap share-key in `website`, its public key and nothing else, is
# written again from it each time. Each goes through stdin, never a file or a command line. Admission lets only this
# user, the local kubeconfig's, write share-key (deploy/base/admission/website/share-key.yaml). The generator reads its
# key when it starts, so a new one restarts it; the app reads share-key as its own pull request says.
share-key: ## Give the traffic generator its signing key, made once, and the app its public half (the ConfigMap share-key)
	@for namespace in factory website; do $(call namespace,$$namespace) || exit 1; done
	@# Made only when the cluster says there is none: any other failure to read it stops here, and keeps the key.
	@made="$$($(KUBECTL) -n factory get secret share-signing-key -o name --ignore-not-found)" || exit 1; \
	if [ -z "$$made" ]; then \
		key="$$(node scripts/share-key.ts new)" && [ -n "$$key" ] && printf '%s\n' "$$key" | \
			$(KUBECTL) -n factory create secret generic share-signing-key --from-file=private-key=/dev/stdin >/dev/null && \
		$(KUBECTL) -n factory delete pod -l app.kubernetes.io/name=traffic --ignore-not-found >/dev/null && \
		echo "  The traffic generator has a new signing key, so it signs an id on each request."; fi
	@public="$$($(KUBECTL) -n factory get secret share-signing-key -o jsonpath='{.data.private-key}' | base64 -d | \
			node scripts/share-key.ts public)" && printf '%s\n' "$$public" | \
		$(KUBECTL) -n website create configmap share-key --from-file=public-key=/dev/stdin --dry-run=client -o yaml | \
		$(KUBECTL) apply -f - >/dev/null && echo "  The app has the generator's public key, in share-key."

# The key each repository's scan seals its state with (apps/factory/src/vulnerabilities/state.ts, ADR 0026): 32 random
# bytes for each, made once, through stdin and never a file on the Mac. The cluster's copy, the Secret scan-state-key in
# `factory`, is the GitHub worker's and the one this reads; each repository's `scan-state` environment, which only main
# may use (scripts/github-settings.ts makes it), is given the same key again each time, as SCAN_STATE_KEY. A key made
# anew opens no state sealed before it: the next scan reads the alerts, and seals with the new one. The worker reads
# its keys as it starts, so a new one starts it again, before GitHub is given it: a run that stops there has done so.
# The two repositories as policy/repositories.ts reads FACTORY_REPOSITORY and APP_REPOSITORY, and checks them: the real
# two unless those name copies.
scan-state-key: ## Give each repository's scan and the GitHub worker the key the scan's state is sealed with, made once
	@$(call namespace,factory)
	@repositories="$$(node scripts/github-settings.ts --repositories)" || exit 1; \
	for repository in $$repositories; do name="$${repository#*/}"; \
		held="$$($(KUBECTL) -n factory get secret scan-state-key -o "jsonpath={.data.$$name}" --ignore-not-found)" || exit 1; \
		if [ -z "$$held" ]; then \
			key="$$(node apps/factory/src/vulnerabilities/state.ts new)" && [ -n "$$key" ] || exit 1; \
			$(KUBECTL) -n factory get secret scan-state-key -o name --ignore-not-found | grep -q . || \
				$(KUBECTL) -n factory create secret generic scan-state-key >/dev/null || exit 1; \
			printf '{"data":{"%s":"%s"}}' "$$name" "$$(printf %s "$$key" | base64)" | \
				$(KUBECTL) -n factory patch secret scan-state-key --type merge --patch-file /dev/stdin >/dev/null || exit 1; \
			echo "  $$repository has a new key for its scan's state."; \
			$(KUBECTL) -n factory delete pod -l app.kubernetes.io/name=github --ignore-not-found >/dev/null && \
			echo "  The GitHub worker starts again with it." || exit 1; \
		fi; \
		$(KUBECTL) -n factory get secret scan-state-key -o "jsonpath={.data.$$name}" | base64 -d | \
			gh secret set SCAN_STATE_KEY --env scan-state --repo "$$repository" >/dev/null && \
			echo "  $$repository's scan-state environment has its key." || exit 1; \
	done

# The GitHub worker's key for signing its refusals (apps/factory/src/github/refusals.ts): an Ed25519 key pair, made once,
# as share-key's is. The private key is the Secret refusal-signing-key in `factory`, which only the GitHub worker reads;
# once made, that Secret is the source, and the ConfigMap refusal-key in `factory`, its public key and nothing else, is
# written again from it each time, for the line to verify each refusal it records and the console each it shows. Each
# goes through stdin, never a file or a command line. Admission lets only this user, the local kubeconfig's, write
# refusal-key (deploy/base/admission/factory/refusal-key.yaml). Each pod reads its key when it starts: a new Secret
# restarts the worker, the line and the console, and a public key that was missing or not the Secret's restarts the line
# and the console.
refusal-key: ## Give the GitHub worker its key for signing refusals, made once, and the line and console its public half
	@$(call namespace,factory)
	@# Made only when the cluster says there is none: any other failure to read it stops here, and keeps the key.
	@made="$$($(KUBECTL) -n factory get secret refusal-signing-key -o name --ignore-not-found)" || exit 1; \
	if [ -z "$$made" ]; then \
		key="$$(node scripts/share-key.ts new)" && [ -n "$$key" ] && printf '%s\n' "$$key" | \
			$(KUBECTL) -n factory create secret generic refusal-signing-key --from-file=private-key=/dev/stdin >/dev/null || exit 1; \
	fi; \
	was="$$($(KUBECTL) -n factory get configmap refusal-key -o jsonpath='{.data.public-key}' --ignore-not-found)" || exit 1; \
	public="$$($(KUBECTL) -n factory get secret refusal-signing-key -o jsonpath='{.data.private-key}' | base64 -d | \
			node scripts/share-key.ts public)" && printf '%s\n' "$$public" | \
		$(KUBECTL) -n factory create configmap refusal-key --from-file=public-key=/dev/stdin --dry-run=client -o yaml | \
		$(KUBECTL) apply -f - >/dev/null && echo "  The line has the GitHub worker's public key, in refusal-key." || exit 1; \
	if [ -z "$$made" ]; then \
		$(KUBECTL) -n factory delete pod -l 'app.kubernetes.io/name in (github,line,console)' --ignore-not-found >/dev/null && \
		echo "  The GitHub worker has a new key, so it signs each refusal it answers."; \
	elif [ "$$was" != "$$public" ]; then \
		$(KUBECTL) -n factory delete pod -l 'app.kubernetes.io/name in (line,console)' --ignore-not-found >/dev/null && \
		echo "  refusal-key was missing or not the GitHub worker's, so the line and the console start again with the right one."; fi

# Triage's caller token for the gateway's judgements (docs/COMPONENTS/LLM-GATEWAY.md#judgements): 32 random bytes in hex,
# in the Secret judgements-token in `factory`, which only triage and the gateway name, through stdin and never a file or
# a command line. Made once, and made again only when the Secret holds no token this target would make (none, or one
# shorter than 32 hex characters); any failure to read it stops here, and keeps it. Both read it when they start, so a
# new one restarts both: triage needs it to start, and the gateway answers every judgement 401 until it has it.
# Restarting the gateway cuts any agent's call in flight; it happens only when the token is made. A token kept is applied
# again as it is, which takes away any copy of it an earlier client-side apply left in the Secret's annotation.
judgements-token: ## Give triage and the gateway the token judgements take, made once
	@$(call namespace,factory)
	@held="$$($(KUBECTL) -n factory get secret judgements-token -o jsonpath='{.data.token}' --ignore-not-found)" || exit 1; \
	bytes="$$(printf %s "$$held" | base64 -d | wc -c)" && others="$$(printf %s "$$held" | base64 -d | tr -d 0-9a-f | wc -c)" || exit 1; \
	if [ "$$bytes" -lt 32 ] || [ "$$others" -ne 0 ]; then token="$$(openssl rand -hex 32)" && [ -n "$$token" ] || exit 1; new=1; \
	else token="$$(printf %s "$$held" | base64 -d)"; new=; fi; \
	printf %s "$$token" | \
		$(KUBECTL) -n factory create secret generic judgements-token --from-file=token=/dev/stdin --dry-run=client -o yaml | \
		$(apply-secret) >/dev/null || exit 1; \
	if [ -n "$$new" ]; then \
		$(KUBECTL) -n factory delete pod -l 'app.kubernetes.io/name in (gateway,triage)' --ignore-not-found >/dev/null && \
		echo "  Triage and the gateway have a new judgements token, so triage's judgements are taken and no one else's."; fi

# A password for each worker's own role in the store, in a Secret of its own, made once: the migrate Job sets each role's
# password from it as Argo CD syncs. Each goes through stdin, never on a command line. On a cluster made before the
# workers had roles, run this before the deploy whose image brings their migration, or their roles have no password
# until the sync after it.
worker-secrets: ## Give each worker that uses the store a password for its own role
	@for worker in $(STORE_WORKERS); do $(call password,factory,postgres-$$worker) || exit 1; done

egress: ## Prove the fences: only the gateway, the GitHub worker and Kyverno leave the cluster; the scoreboard reaches Postgres alone, and no service account of ours may read its Secrets (needs the workers running)
	scripts/egress.sh

admission-ready: ## Say whether every image the guarded namespaces run is signed, so admission control can enforce
	scripts/admission-ready.sh

# Runs a target's work in its turn: on a Mac, one set of tests runs at a time (scripts/test-lock.ts).
IN_TURN = @node scripts/test-lock.ts "make $@" $(MAKE) --no-print-directory

# All of the tests, whatever SHARD the shell or the command line says.
check: ## Lint, type-check, test, build the browser code, check generated files are current, render the manifests
	$(IN_TURN) check-static check-tests SHARD=

# CI runs the two halves of `make check` side by side, and the tests in parts (check.yml).
check-static: ## All of `make check` but the tests
	pnpm exec biome ci --error-on-warnings
	pnpm exec tsc
	pnpm exec tsc -p apps/console/web
	pnpm exec tsc -p apps/console/e2e
	node docs/design/system/build.ts --check
	node packages/samples/src/export.ts --check
	node apps/factory/src/alerts/rules.ts --check
	node apps/factory/src/release/analysis.ts --check
	pnpm --filter @software-factory/console build --logLevel warn
	node apps/console/scripts/budget.ts
	@# Argo CD renders each profile's overlay from main, so one that doesn't render must not get there.
	@for overlay in deploy/overlays/*/; do kustomize build $$overlay >/dev/null || exit 1; done

check-tests: ## The unit and database tests; SHARD=1/3 runs the first of three parts
	pnpm exec vitest run --project unit --project database $(if $(SHARD),--shard $(SHARD))

sim: node_modules ## Run the patching simulation's scenarios (.claude/skills/patching-harness/sim), in minutes; TESTS="1 7a" runs those tests alone, CHANGED=1 those of the files changed, JOBS=4 at once; ARGS goes to vitest
	$(IN_TURN) sim-in-turn

sim-in-turn:
	$(if $(TESTS)$(CHANGED),node .claude/skills/patching-harness/sim/run.ts $(if $(CHANGED),--changed) $(if $(JOBS),--jobs $(JOBS)) $(TESTS),pnpm exec vitest run --project simulation $(ARGS))

# The browser tests run in the pinned Playwright image, so their snapshots match wherever they run, on mise.toml's Node:
# Dockerfile.browser's `playwright` stage, built from that file alone, as the probes' image is built on it.
# The live tests' Postgres is the store tests' throwaway kind (packages/store/test/postgres.ts): its data goes with it,
# so it writes without waiting for the disk. UPDATE=1 runs no live test, so starts none. CPUS=1.5 gives the browsers
# as little CPU as CI's runner, and ARGS goes to Playwright, which then runs only the console's tests: a file, a name or
# both, ARGS='e2e/doors.spec.ts -g "<name>" --repeat-each=50'.
e2e: ## Run every browser test CI runs, in the pinned Playwright image beside a throwaway Postgres; UPDATE=1 rewrites the snapshots
	$(IN_TURN) e2e-in-turn

e2e-in-turn:
	@set -e; net=software-factory-e2e-$$$$; db=$$net-postgres; url=; \
	trap 'docker rm -f -v $$db >/dev/null 2>&1 || true; docker network rm $$net >/dev/null 2>&1 || true' EXIT; \
	trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM; \
	image=$$(docker build --load --quiet --target playwright - < apps/factory/Dockerfile.browser); [ -n "$$image" ]; \
	docker network create $$net >/dev/null; \
	if [ -z "$(UPDATE)" ]; then \
		docker run -d --name $$db --network $$net -e POSTGRES_USER=factory -e POSTGRES_PASSWORD=test $(POSTGRES) \
			-c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null; \
		tries=0; until docker exec $$db psql -q -h 127.0.0.1 -U factory -c 'select 1' >/dev/null 2>&1; do \
			tries=$$((tries + 1)); [ $$tries -lt 240 ] || { echo "Postgres did not start in a minute" >&2; exit 1; }; sleep 0.25; done; \
		url=postgres://factory:test@$$db:5432/postgres; \
	fi; \
	docker run --rm --init --ipc=host --network $$net $(if $(CPUS),--cpus=$(CPUS)) -e UPDATE=$(UPDATE) \
		-e TEST_DATABASE_URL=$$url -v "$(CURDIR):/src:ro" \
		-v "$(CURDIR)/apps/console/e2e/snapshots:/out/snapshots" -v "$(CURDIR)/apps/console/e2e-results:/out/results" \
		$$image /src/apps/console/e2e/in-docker.sh $(ARGS)

zap: node_modules ## ZAP's baseline scan of the console with Martin's session, as CI runs it (Docker, and Playwright's Chromium)
	$(IN_TURN) zap-in-turn

zap-in-turn:
	pnpm --filter @software-factory/console exec playwright install --only-shell chromium
	pnpm --filter @software-factory/console build --logLevel warn
	node apps/console/zap/scan.ts

eval: node_modules ## Run triage's evaluation set against Jev live, recording its cassettes; RUNS=3 shows the drift
	@TYPESAFE_API_KEY="$${TYPESAFE_API_KEY:-$$(security find-generic-password -s typesafe-api-key -w 2>/dev/null)}" \
		node apps/factory/scripts/eval.ts --runs $(or $(RUNS),1)

# The artifacts copier runs the Postgres image the cluster runs, read from its StatefulSet: the image's one pin.
define apply-artifacts-copier
sed "s|image: postgres$$|image: $$($(KUBECTL) -n factory get statefulset postgres -o jsonpath='{.spec.template.spec.containers[0].image}')|" \
	deploy/k3d/artifacts-copier.yaml | $(KUBECTL) apply -f - >/dev/null
endef

samples: node_modules ## Load the sample work items into the cluster's store, with their times moved so the last is now
	@# Screenshots first, into the artifacts volume, through a pod that mounts it for a moment (and not one still
	@# going from an earlier run).
	@$(KUBECTL) -n factory delete pod artifacts-copier --ignore-not-found --wait >/dev/null
	@$(apply-artifacts-copier)
	@$(KUBECTL) -n factory wait pod/artifacts-copier --for=condition=Ready --timeout=2m >/dev/null
	@# No macOS metadata files in the archive (COPYFILE_DISABLE); Linux ignores the setting.
	@COPYFILE_DISABLE=1 tar -C packages/samples/log/artifacts -cf - . | \
		$(KUBECTL) -n factory exec -i artifacts-copier -- tar -C /var/lib/factory/artifacts -xf -
	@$(KUBECTL) -n factory delete pod artifacts-copier --wait=false >/dev/null
	@# Then the events, as Martin, through a port-forward to Postgres: the samples hold his commands too.
	@$(call as-operator,ARTIFACTS_DIR=packages/samples/log/artifacts node apps/factory/src/cli.ts events load packages/samples/log)
	@echo "  Console  https://console.localhost:8443"

tidy: ## Free Docker's disk, which the clusters share: images no container uses and the checkout pins neither, build cache unused for a week or past 10 GB, anonymous volumes no container holds (DRY=1 says what)
	@mise exec -- node scripts/tidy.ts $(if $(DRY),--dry-run)

bench-down: ## Take the bench down: stop its host gateway (:8180) and remove its throwaway Postgres containers (sf-bench-*), saying what each cost
	@.claude/skills/try-the-line/bin/bench-down.sh

real-store: node_modules ## Replace the cluster's store with an empty one for real events, every flag off and its line to start paused (FORCE=1 if it holds some, or another session holds the cluster)
	$(cluster-held)
	@# Nothing is dropped if the cluster would refuse to empty the flags after it. It may still fail then, and says so.
	@$(call empty-flags,--dry-run=server)
	@# As the database's owner, through a port-forward: only the owner may drop the schema.
	@$(KUBECTL) -n factory port-forward svc/postgres 15432:5432 >/dev/null 2>&1 & forward=$$!; \
		trap 'kill $$forward' EXIT; sleep 2; \
		PGHOST=127.0.0.1 PGPORT=15432 PGDATABASE=factory PGUSER=factory \
		PGPASSWORD="$$($(KUBECTL) -n factory get secret postgres -o jsonpath='{.data.password}' | base64 -d)" \
		node packages/store/src/real-store.ts $(if $(FORCE),--force)
	@# The flags go with the moves that staged them: the line pages Martin of a flag no move in its store names. First of
	@# what follows the store, so a later step that fails leaves none behind.
	@$(call empty-flags) || { echo "The store is empty, but the flags are not: run this again (FORCE=1 if it refuses)." >&2; exit 1; }
	@# The old store's work items go with their runners: a volume, and the step's Jobs, of a work item the new line never
	@# heard of would stay for ever, each holding a share of the runners' quota. The job-token Secrets go with their volume.
	@# Waited for, pods first, as the quota counts each until it is gone. The new store's line is not started, so it
	@# starts no step that would make one again.
	@$(KUBECTL) -n runners delete jobs,persistentvolumeclaims -l factory.mrogan.dev/work-item --cascade=foreground --timeout=2m
	@# The samples' screenshots go too, and the console starts again from an empty history.
	@$(KUBECTL) -n factory delete pod artifacts-copier --ignore-not-found --wait >/dev/null
	@$(apply-artifacts-copier)
	@$(KUBECTL) -n factory wait pod/artifacts-copier --for=condition=Ready --timeout=2m >/dev/null
	@$(KUBECTL) -n factory exec artifacts-copier -- find /var/lib/factory/artifacts -mindepth 1 -delete
	@$(KUBECTL) -n factory delete pod artifacts-copier --wait=false >/dev/null
	@# New work off, as Martin's: his first Start starts the line paused, the senses and triage queueing tickets for him
	@# to take (make take-the-line, then make new-work ON=1) instead of the line taking every one.
	@$(call as-operator,node apps/factory/src/cli.ts line new-work off)
	@$(KUBECTL) -n factory rollout restart deployment/console >/dev/null
	@echo "  Console  https://console.localhost:8443"
	@echo "  The store holds no passkey: make enrol. Then make start-the-line; the line takes nothing until make new-work ON=1."

stop-the-line: node_modules ## Stop the line: agents stop, workers take nothing new, a canary in flight aborts if its stable version has a pod (REASON="...")
	@# Both halves run whichever fails: a canary is aborted even if the store cannot be reached, and the other way round.
	@{ $(call as-operator,node apps/factory/src/cli.ts line stop $(if $(REASON),--reason '$(subst ','\'',$(value REASON))')); } || failed=1; \
		KUBECTL="$(KUBECTL)" scripts/abort-canaries.sh || failed=1; exit $${failed:-0}

start-the-line: node_modules ## Start the line, first on a new store or again; workers take what waited in the inbox (REASON="...")
	@$(call as-operator,node apps/factory/src/cli.ts line start $(if $(REASON),--reason '$(subst ','\'',$(value REASON))'))

# What the line takes, as the console's Controls set it, through the same check, keeping every other control: one of
# ONLY (a work item's number, added to Just one), DROP (one taken back out of it before the line takes it), NEXT (how
# many, from now) or EVERY=1. From Martin's command line, it needs no passkey.
take-the-line: node_modules ## Set what the line takes: ONLY=<work item>, DROP=<work item>, NEXT=<how many> or EVERY=1
	@[ -z "$(EVERY)" ] || [ "$(EVERY)" = 1 ] || { echo "EVERY takes 1: EVERY=1." >&2; exit 2; }; \
	set -- $(if $(ONLY),one '$(subst ','\'',$(value ONLY))') $(if $(DROP),drop '$(subst ','\'',$(value DROP))') $(if $(NEXT),next '$(subst ','\'',$(value NEXT))') $(if $(EVERY),every); \
	if [ "$$#" -eq 0 ] || { [ "$$1" = every ] && [ "$$#" -ne 1 ]; } || { [ "$$1" != every ] && [ "$$#" -ne 2 ]; }; then \
		echo "Give one of ONLY=<work item>, DROP=<work item>, NEXT=<how many> or EVERY=1." >&2; exit 2; fi; \
	$(call as-operator,node apps/factory/src/cli.ts line take "$$@")

# The console's switch for new work, from Martin's command line, through the same check, keeping every other control:
# off, the line takes no ticket and starts no step, while triage goes on queueing tickets. It needs no passkey.
new-work: node_modules ## Let agents take new work, or stop them: ON=1 or OFF=1
	@case "$(ON)$(OFF)" in 1) ;; *) echo "Give one of ON=1 or OFF=1." >&2; exit 2;; esac
	@$(call as-operator,node apps/factory/src/cli.ts line new-work $(if $(ON),on,off))

# A work item nothing holds for him, closed as Martin's, from his command line, with the same role, as the console's
# Close does: a try's invented report, one he is done with, or one a take left on the line. A discard with his reason,
# whose pull request and issue the line closes whatever it takes; refused if it is not open, held, or merged. The values
# are quoted whole, `$`, quotes and all, and the number checked, before they reach a shell that holds Martin's role.
close-work-item: node_modules ## Close a work item nothing holds for him, as Martin's: ONLY=<work item> (REASON="...")
	@only='$(subst ','\'',$(value ONLY))'; case "$$only" in ''|*[!0-9]*) echo "Give ONLY=<work item>, its number." >&2; exit 2;; esac; \
	$(call as-operator,node apps/factory/src/cli.ts line close "$$only" $(if $(REASON),--reason '$(subst ','\'',$(value REASON))'))

# The vulnerability drill's pull requests, in order, and the two entries in policy/vulnerabilities.ts its pin needs,
# checked as `make check` holds them and to expire the next day (UTC): it opens nothing (scripts/drill-vulnerability.ts).
drill-vulnerability: node_modules ## Print a drill's pull requests and its exceptions: PACKAGE= VERSION= ADVISORY= RATING=critical|lower (EXPIRES= REASON=)
	@node scripts/drill-vulnerability.ts --package='$(subst ','\'',$(value PACKAGE))' --version='$(subst ','\'',$(value VERSION))' \
		--advisory='$(subst ','\'',$(value ADVISORY))' --rating='$(subst ','\'',$(value RATING))' \
		$(if $(EXPIRES),--expires='$(subst ','\'',$(value EXPIRES))') $(if $(REASON),--reason='$(subst ','\'',$(value REASON))')

# The proofs' role, through a port-forward of its own (as-martin's is 15432, which the drill's stop and start use), with
# its password from the Secret `make up` makes. Every proof is taken from this checkout, which must be main's head,
# clean; the drill asks first; nothing runs on a schedule (apps/factory/src/commands/guardrails.ts).
guardrails: node_modules ## Take every guardrail's proof but the attacks, and record each in the store, from a clean main (PROOFS="egress bypass" for some)
	@secret() { $(KUBECTL) -n factory get secret "$$1" -o jsonpath='{.data.password}' | base64 -d; }; \
	password="$$(secret postgres-proofs)" && [ -n "$$password" ] || { echo "No postgres-proofs Secret: run make up." >&2; exit 2; }; \
	{ $(KUBECTL) -n factory port-forward svc/postgres 15433:5432 >/dev/null 2>&1 & forward=$$!; \
	trap 'kill $$forward' EXIT; sleep 2; \
	PGHOST=127.0.0.1 PGPORT=15433 PGDATABASE=factory PGUSER=factory_proofs PGPASSWORD="$$password" KUBE_CONTEXT=$(CONTEXT) \
		node apps/factory/src/cli.ts guardrails $(foreach proof,$(PROOFS),--only $(proof)); }

enrol: node_modules ## Print a one-time code to enrol a passkey on the console (REVOKE_OTHERS=1: revoke every passkey and session first)
	@$(call as-martin,enrol,node apps/factory/src/cli.ts admin enrol $(if $(REVOKE_OTHERS),--revoke-others))

# The factory command runs on the host, so loading the samples needs the dependencies: installed on first use, and
# again when the lockfile changes.
node_modules: pnpm-lock.yaml
	pnpm install --frozen-lockfile
	@touch node_modules

status: ## Show what is running, and where to open it
	@if ! k3d cluster list $(CLUSTER) >/dev/null 2>&1; then echo "No cluster. Run 'make up'."; else \
		$(KUBECTL) -n argocd get applications -o custom-columns='APPLICATION:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status'; \
		echo; \
		echo "  Deployed from $$($(KUBECTL) -n argocd get application root -o jsonpath='{.spec.source.targetRevision}') at $$($(KUBECTL) -n argocd get application root -o jsonpath='{.status.sync.revision}' | cut -c1-7)"; \
		echo "  Console  https://console.localhost:8443  $$(curl -sf --cacert "$(LOCAL_CA)/ca.crt" https://console.localhost:8443/version || echo '(not up yet)')"; \
		echo "  Website  http://website.localhost:8080   $$(curl -sf http://website.localhost:8080/version || echo '(not up yet)')"; \
		echo "  Grafana  http://grafana.localhost:8080"; \
		echo "  Argo CD  http://argocd.localhost:8080    read-only; the admin password is in the argocd-initial-admin-secret Secret"; \
	fi
