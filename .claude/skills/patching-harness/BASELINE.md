# The merges a baseline puts back

`FACTORY_REVERTS` and `APP_REVERTS` in [`baseline.env`](baseline.env) name the merges a baseline reverts, and each has its row here, in the order it is reverted. A row says what the merge had moved a pin to and what it goes back to, and what needs that: the test that starts from the old pin ([`TESTS.md`](TESTS.md)), or an older revert or a staged patch that applies only once this one is made. How a baseline is made is in [`SKILL.md`](SKILL.md#a-baseline), and how the lists move to a newer `main` in [taking a newer main](SKILL.md#taking-a-newer-main).

## The factory

Kyverno's chart (test 5) is put back by `staged/factory/04-kyverno-3.9.1.patch`, to the chart its images at v1.19.1 ran under: `main` took out the comment beside its pin (#1597).

| Commit | Pull request | Puts back | For |
|---|---|---|---|
| `1ec46ef0` | #1601 | release-please taken out of the factory -> back in its manifest and the lockfile | the reverts of 964a6d2a and c23e4aa2 below and staged/factory/22-…, which move its lines |
| `e52012e9` | #1605 | argo-cd 10.20.14 -> back to 10.20.13 in the Makefile | test 17, and the argo-cd reverts below |
| `65d96820` | #1604 | loki 22.6.1 -> back to 22.6.0 | test 4, and the loki reverts below |
| `7c7fc807` | #1603 | grafana 15.5.4 -> back to 15.5.3 | test 4, and the grafana reverts below |
| `b30a7ab8` | #1589 | diff 10.0.1 -> back | the reverts below, whose lockfile lines it rewrote |
| `0bfe4bcd` | #1592 | vite 8.4.6, the Claude Agent SDK 0.3.358 -> back | the reverts below, whose lockfile lines it rewrote |
| `900e282a` | #1588 | js-yaml, minimatch in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `aac19e98` | #1576 | the sidecar pins taken out of loki's and grafana's values -> back in them | the reverts of d26bb00a and 0412ae41 below, whose lines it takes out |
| `de16644e` | #1570 | the Claude Agent SDK 0.3.357 -> back | the reverts below, whose lockfile lines it rewrote |
| `a29784dc` | #1553 | @grpc/grpc-js in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `574d7f75` | #1566 | grafana 15.5.3 -> back to 14.9.0 | test 4, and the grafana reverts below |
| `d4dd7d1a` | #1545 | argo-cd 10.20.13 -> back to 10.20.12 in the Makefile | test 17, and the argo-cd reverts below |
| `af6bcd6f` | #1540 | loki 22.6.0 -> back to 21.6.7 | test 4, and the loki reverts below |
| `d17a09a8` | #1542 | node 24.24.0-trixie-slim's newer digest, at both its images -> back | tests 29 and 30, and the node reverts below |
| `1824d70e` | #1541 | prometheus 31.3.1 -> back to 31.3.0 | test 2, and the prometheus reverts below |
| `48d4183e` | #1535 | Biome 2.6.12 -> back | the reverts below, whose lockfile lines it rewrote; staged/factory/05-… puts it where main has it |
| `df9c6f61` | #1531 | the Claude Agent SDK in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `efdba9c4` | #1528 | the Claude Agent SDK 0.3.355 -> back | the reverts below, whose lockfile lines it rewrote |
| `5b673aca` | #1525 | the Claude Agent SDK 0.3.354 -> back | the reverts below, whose lockfile lines it rewrote |
| `9efc60ec` | #1519 | vite 8.4.5 in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `a8a2abe2` | #1502 | fast-check 5.0.1, OpenTelemetry's instrumentations -> back | the reverts below, whose lockfile lines it rewrote |
| `964a6d2a` | #1504 | cosign, the Agent SDK, release-please 17.13.1 -> back | the reverts below, whose lockfile lines it rewrote |
| `a4ae8578` | #1505 | typescript 7.1.2 -> back | the revert of 021701ea below, whose manifest lines it rewrote; staged/factory/06-… puts it where main has it |
| `19ff8cf1` | #1501 | pnpm 12.30.1, gh and six packages -> back | the reverts below, whose lockfile lines it rewrote |
| `839aed7d` | #1497 | hono in the lockfile -> back | test 7a, and the reverts below |
| `54f6a5ac` | #1493 | pnpm 12.29.0, four tools and five packages -> back | the reverts below, whose lockfile lines it rewrote |
| `c23e4aa2` | #1494 | release-please 17.12.1 -> back | the reverts below, whose lockfile lines it rewrote; staged/factory/22-… puts it at 17.12.1 |
| `44113ed4` | #1475 | the Claude Agent SDK in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `837d2ac0` | #1479 | Biome 2.6.11 -> back | the reverts below, whose lockfile lines it rewrote; staged/factory/05-… puts it where main has it |
| `d4ebc69c` | #1470 | playwright v1.66.1-noble and its library -> back | test 6 |
| `2a3b4d56` | #1467 | argo-cd 10.20.12 -> back in the Makefile | test 17 |
| `d26bb00a` | #1465 | loki's k8s-sidecar 2.18.0 -> back | test 4, the chart's values as its pin had them |
| `0412ae41` | #1464 | grafana's k8s-sidecar 2.18.0 -> back | test 4, the chart's values as its pin had them |
| `fc1462db` | #1463 | postgres 18.7-alpine3.24 -> back | test 1 |
| `4ccf5683` | #1461 | prometheus 31.3.0 -> back | test 2 |
| `1c1f311d` | #1455 | semver in the lockfile -> back | staged/factory/'s patches 09 and 22, written on the lines it changed |
| `ae1c1060` | #1462 | k3s v1.37.4 -> back to v1.37.3, under the staged v1.37.1 | test 14a |
| `1c94a7df` | #1452 | opentelemetry-collector 0.185.0 -> back | test 3 |
| `47fd5654` | #1449 | postgres 18.7's newer digest -> back | test 1 |
| `99bd7e81` | #1446 | prometheus 31.2.0 -> back to 31.1.0 | test 2 |
| `0c94b381` | #1450 | @types/node 24.19.5 in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `54f00360` | #1448 | loki 21.6.7 -> back to 21.6.6 | test 4 |
| `f97c7086` | #1447 | grafana 14.9.0 -> back to 14.8.0 | test 4 |
| `1435b92c` | #1432 | @sigstore/verify in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `659dd580` | #1428 | playwright v1.66.0-noble and its library -> back | test 6 |
| `d6b515d6` | #1429 | postgres in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `804ea732` | #1422 | two lockfile packages -> back | the reverts below, whose manifest lines it rewrote |
| `269e85d7` | #1421 | argo-cd 10.20.9 -> back to 10.20.4 in the Makefile | test 17 |
| `a44ac960` | #1420 | prometheus 31.1.0 -> back to 31.0.2 | test 2 |
| `c82c414e` | #1416 | vite in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `139871bf` | #1403 | Dependabot's production group -> back | the reverts below, whose lockfile lines it rewrote |
| `ef7dffa3` | #1409 | lefthook in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `da2c1fd9` | #1408 | node 24.24.0 -> back to 24.23.0, at its images, in mise.toml and mise.lock | tests 29, 30 |
| `b1255d4c` | #1398 | loki 21.6.6 -> back to 21.6.5 | test 4 |
| `77ce5458` | #1397 | grafana 14.8.0 -> back to 14.7.1 | test 4 |
| `3e43e28b` | #1399 | three lockfile packages -> back | the reverts below, whose lockfile lines it rewrote |
| `ccc55e4d` | #1396 | postgres 18.7's newer digest -> back | test 1 |
| `6475d317` | #1392 | opentelemetry-collector 0.184.3 -> 0.184.1 | test 3 |
| `81d581a5` | #1393 | three lockfile packages -> back | the reverts below, whose lockfile lines it rewrote |
| `0547e495` | #1390 | distroless nodejs24 nonroot's newer digest -> back | the node revert below, whose Dockerfile lines it rewrote |
| `167b4fe7` | #1387 | grafana 14.7.1 -> back to 14.7.0 | test 4 |
| `7dd18e8c` | #1371 | prometheus 31.0.2 -> back to 30.0.1 | test 2 |
| `374c5022` | #1376 | release-please in the lockfile -> back | the revert of 6cf1248c below, whose manifest lines it rewrote |
| `73889609` | #1370 | loki 21.6.5 -> back to 21.6.4 | test 4 |
| `5596f108` | #1372 | @biomejs/biome in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `40236190` | #1367 | five lockfile packages -> back | the revert of 66fae861 below, whose manifest lines it rewrote |
| `c8d37aa9` | #1356 | vite in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `f2cd633f` | #1343 | grafana 14.7.0 -> back to 14.6.1 | test 4 |
| `2e653c10` | #1342 | argo-cd 10.20.4 -> back to 10.20.0 in the Makefile | test 17 |
| `6cf1248c` | #1330 | postgres in the lockfile -> back | staged/factory/'s patches 20 and 22, written on the lines it changed |
| `32fe4360` | #1328 | node 24.23.0 -> back to 24.22.3, at both its images, in mise.toml and mise.lock | tests 29, 30 |
| `decf586a` | #1327 | playwright v1.65.2-noble and its library -> back | test 6 |
| `316c90f8` | #1317 | loki 21.6.4 -> back to 21.6.0 | test 4 |
| `5e925eab` | #1316 | opentelemetry-collector 0.184.1 -> 0.183.2 | test 3 |
| `b0dceedf` | #1308 | minimatch in the lockfile -> back | staged/factory/'s patch 21, written on the lines it changed |
| `39d5625f` | #1301 | cross-spawn in the lockfile -> back | staged/factory/'s patch 22, written on the lines it changed |
| `2c840155` | #1246 | two lockfile packages -> back | the reverts below, whose lockfile lines it rewrote |
| `5c45ff75` | #1243 | loki 21.6.0 -> back to 21.2.3 | test 4 |
| `2dc00b0a` | #1244 | opentelemetry-collector 0.183.2 -> 0.182.0 | test 3 |
| `b25f13fe` | #1241 | grafana 14.6.1 -> back to 14.4.1 | test 4 |
| `021701ea` | #1234 | two routine lockfile updates -> back | the revert below, whose lockfile lines it rewrote |
| `66fae861` | #1224 | five routine lockfile updates -> back | the reverts below, whose lockfile lines it rewrote |
| `29e6f78e` | #1205 | prometheus 30.0.1 -> back to 29.47.2 | test 2 |
| `77d51505` | #1209 | argo-cd 10.20.0 -> back to 10.15.0 in the Makefile | test 17 |
| `467deaa3` | #1192 | playwright v1.65.1-noble and its library, @hono/node-server 2.1.11 -> back | test 6 |
| `46b0ea9b` | #1191 | postgres 18.7's newer digest -> back | test 1 |
| `adbf2f05` | #1190 | opentelemetry-collector 0.182.0 -> 0.178.3 | test 3 |
| `766d8d0d` | #1073 | hono 4.13.18 -> back to 4.13.12 | test 7a |
| `f57d2662` | #1035 | playwright v1.65.0-noble, its older digest | test 6 |
| `29062432` | #1142 | opentelemetry-collector 0.178.3 -> 0.174.0 | test 3 |
| `9000e933` | #1135 | prometheus 29.47.2 -> 29.35.0 | test 2 |
| `7ec8609f` | #1132 | grafana 14.4.1 -> 13.2.7 | test 4 |
| `af604416` | #1131 | kyverno reports-controller v1.20.0 -> v1.19.1 | test 5 |
| `db1bdb85` | #1130 | kyverno kyvernopre v1.20.0 -> v1.19.1 | test 5 |
| `9ede6d91` | #1129 | kyverno v1.20.0 -> v1.19.1 | test 5 |
| `8d0431fe` | #1128 | kyverno readiness-checker v1.20.0 -> v1.19.1 | test 5 |
| `2eade6f1` | #1127 | loki 21.2.3 -> back to 18.13.7 | test 4 |
| `396afeaf` | #1137 | postgres 18.7 -> back to 18.6-alpine3.24 | test 1 |

## The app

Syft (test 12) is put back by `staged/app/95-syft-v1.54.0.patch`: `main` wrote its file again around the pin (app #136).

| Commit | Pull request | Puts back | For |
|---|---|---|---|
| `291e1aa` | app #197 | Biome in the lockfile and package.json -> back | the reverts below, whose lockfile lines it rewrote |
| `89f615e0` | app #193 | OpenTelemetry's instrumentations 0.303.0 -> back | the reverts below, whose lockfile lines it rewrote |
| `b778f415` | app #192 | pnpm 12.30.1 and five packages -> back | the reverts below, whose lockfile lines it rewrote |
| `57919626` | app #175 | syft v1.58.0 -> back to v1.57.2, under the staged v1.54.0 | test 12 |
| `aea97b28` | app #173 | semver 7.8.6 in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `f96fe289` | app #172 | vite 8.4.2 in the lockfile -> back | the reverts below, whose lockfile lines it rewrote |
| `74fdd7cb` | app #158 | @types/node 24.19.5 -> back | the reverts below, whose lockfile lines it rewrote |
| `96a4f877` | app #155 | distroless nodejs24's newer digest and node 24.24.0 -> back | tests 10, 11 |
| `fab95cb5` | app #147 | Dependabot's tooling group -> back | the reverts below, whose lockfile lines it rewrote |
| `f7a7a9cf` | app #146 | Dependabot's opentelemetry group -> back | the reverts below, whose lockfile lines it rewrote |
| `227a8096` | app #149 | osv-scanner.toml written again -> back | the dev container's revert below, which takes the file away |
| `6714ba9e` | app #131 | node 24.23.0 -> back, under the staged 24.22.0 | tests 10, 11 |
| `3d5ccc61` | app #119 | @opentelemetry/instrumentation 0.301.2 -> back | the reverts below, whose lockfile lines it rewrote |
| `aaa1d987` | app #116 | lefthook 2.2.4 -> back | the reverts below, whose lockfile lines it rewrote |
| `8ad9ea1c` | app #111 | @types/node 24.19.4 -> back | the reverts below, whose lockfile lines it rewrote |
| `f06440f` | app #104 | vitest 5.1.2 -> back | test 16 |
| `8886b4ba` | app #103 | the dev container on resolute -> back to the versioned noble, for the revert below | test 24 |
| `51bbd367` | app #96 | vitest 5.1.1 -> back | test 16 |
| `e665c52a` | app #85 | distroless nodejs24 -> back | test 10 |
| `859d8a19` | app #82 | the dev container's versioned noble -> back to ubuntu-24.04 | test 24 |
| `e4dc88c` | app #55 | protobufjs -> back | test 8 |
| `91cd774` | app #53 | @grpc/grpc-js 1.14.7 -> back to 1.14.5 | test 8 |
