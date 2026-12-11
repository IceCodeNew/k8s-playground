# Kubernetes Playground

English | [日本語](README.ja.md) | [简体中文](README.zh-CN.md)

A docker compose environment for learning Kubernetes 1.37 by sending real HTTP to a real three-node cluster (k3s) — and for checking, hands-on, that Kubernetes’ complexity is mostly the complexity of the distributed system it runs, broken down into API objects of one shape, independent control loops, and a handful of link types.

- **Kubernetes** (k3s v1.37.3, https://127.0.0.1:6443) — one control-plane node and two workers, each a container. Use `kubectl` with the generated kubeconfig, or the demo tokens
- **Playground UI** (http://localhost:3100) — runs each experiment one step at a time. Every request can be edited before it is sent, and the HTTP between the playground and the kube-apiserver, plus the Events the controllers, the scheduler and the kubelets write in response, flow into the “HTTP trace” on the right. English, Japanese and Simplified Chinese (switch in the top-right corner)

![Desired state and control loops: one POST, and the controllers chain](docs/screenshots/control-loop.en.webp)

> [!WARNING]
> The tokens in this repository (`admin-token`, `alice-token`, `bob-token`, the node join token) are dummy values for local learning, and `admin` can do anything. The k3s containers run **privileged** (they run containers inside). compose listens on `127.0.0.1` only. Do not use this setup anywhere that is reachable from outside.

## Why

“Kubernetes is not what is complex; the distributed system it takes on is” — where to run, how many copies, bringing them back, finding instances that move, telling a dead machine from a slow one. Fair, but Kubernetes’ own complexity still remains: many resource kinds, linked many-to-many by label selectors, nodes × Pods. This playground lets you see both sides on a real cluster:

- every kind (85+) has the same shape and the same REST pattern, and `kubectl` is just an HTTP client
- the basic resources each get a page of their own — Pod, containers, ReplicaSet, Deployment, StatefulSet, DaemonSet, Job / CronJob, Node, taints and tolerations, PodDisruptionBudget — with real objects, the fields that matter, who acts on them, and their failure cases
- one POST of a Deployment sets off a chain of controllers that never call each other — you watch it as a sequence diagram built from the real Events
- the many-to-many links come in four kinds (ownerReferences, label selectors, name references, node placement), each written and resolved by a specific component at a specific time
- the same compare-and-close-the-gap loop is open to you: a CRD plus a ~300-line controller in the playground server

## Start

```sh
docker compose up -d --build
```

The first start pulls the k3s image and, inside the cluster, the demo images (traefik/whoami, busybox). With the images already present, the three nodes were Ready 30–40 seconds after `up` in our runs (Docker Desktop for Mac, Apple silicon); the playground starts once the kube-apiserver health check passes.

| URL / file | What | Credentials |
| --- | --- | --- |
| http://localhost:3100 | Playground UI | — |
| https://127.0.0.1:6443 | kube-apiserver | `Authorization: Bearer admin-token` / `alice-token` / `bob-token` |
| `./kubeconfig/kubeconfig.yaml` | Admin kubeconfig written by k3s | `export KUBECONFIG=$PWD/kubeconfig/kubeconfig.yaml` |
| http://127.0.0.1:30080 | NodePort 30080 (the `web` Service once you create it) | — |

The same information is on the playground’s home page (“Connection info”).

Stop and reset:

```sh
docker compose down -v   # remove the containers and their volumes; the next up starts a fresh cluster
docker compose stop      # stop but keep the cluster state
docker compose logs -f playground   # the playground server’s log
```

The cluster state lives in the k3s containers’ anonymous volumes, so `down` (with `-v` to also delete the old volumes) gives you a brand-new cluster on the next `up`. Inside the UI, “Clean up the demo namespace” and “Restore node labels / taints to seed values” on the home page undo your changes without restarting.

## Screens

| Home (connection info, the complexity map) | Relationship map (the four kinds of links) |
| --- | --- |
| ![Home](docs/screenshots/home.en.webp) | ![Relationship map](docs/screenshots/relation-map.en.webp) |
| **Service traffic and EndpointSlices** | **Scheduling: why a Pod stays Pending** |
| ![Services](docs/screenshots/services.en.webp) | ![Scheduling](docs/screenshots/scheduling.en.webp) |
| **Containers: states and reasons** | **StatefulSet: one PVC per Pod, created in order** |
| ![Containers](docs/screenshots/containers.en.webp) | ![StatefulSet](docs/screenshots/statefulsets.en.webp) |
| **A home-made controller for a CRD** | **Desired state and control loops** |
| ![Controller](docs/screenshots/controller.en.webp) | ![Control loop](docs/screenshots/control-loop.en.webp) |

## How to use it

### Layout

- **Menu on the left**: pick a topic
- **Page in the middle**: go through steps ① ② ③ … from top to bottom. Experiments are grouped into “✓ Succeeds” and “✕ Fails” rows; each shows what to expect before you send (the expected status, then the reasons point by point, with the API’s exact wording in monospace) and a result summary after. Failure cases are experiments too
- **HTTP trace on the right**: the HTTP the playground sent (click to open request / response) and, as teal “seen via watch” rows, the Events and status changes the cluster components wrote in response. Close it with the ⟩ tab on its left edge (or “HTTP trace” in the top bar) to give the page more room; while closed, a slim bar on the right edge shows the number of entries and opens it again
- **Live views**: the nodes × Pods board, the change feed and the sequence diagrams update through the playground server’s informer (LIST + WATCH), the same mechanism controllers use

### Users

| User | Token | Groups | What it can do |
| --- | --- | --- | --- |
| admin | `admin-token` | system:masters | Anything (skips RBAC). The playground server uses this identity |
| alice | `alice-token` | developers | ClusterRole `edit` in the `demo` namespace only |
| bob | `bob-token` | viewers | ClusterRole `view` in the `demo` namespace only (no Secrets) |
| (no token) | — | — | 401: k3s disables anonymous access |

With kubectl, `--token=bob-token` alone keeps you `system:admin` (the admin client certificate in the kubeconfig authenticates first). Add a user instead: `kubectl config set-credentials bob --token=bob-token`, then `kubectl --user=bob get secrets -n demo` → 403.

### Your first 10 minutes

New to Kubernetes? Start with **Workload basics → Pods**: create a bare Pod, watch its phase and conditions change, delete it and see that nothing brings it back; then Containers, ReplicaSets and Deployments. Then:

1. **Desired state and control loops**: press “Create (POST)”. Watch the Pods appear on the board and read the sequence diagram: deployment-controller → replicaset-controller → scheduler → kubelets, all through the API
2. **Relationship map**: create the sample set and click a Pod — see which links point at it, who wrote each one and when it is resolved
3. **Ownership and adoption**: remove the `app` label from a Pod. The ReplicaSet lets it go and creates another; the Service drops it. Put it back and it is adopted again (and the newest Pod is deleted)
4. **Where Pods go**: create a Pod with `nodeSelector gpu=true`, read the `FailedScheduling` message, then label a node instead of changing the Pod
5. **Node failure and heartbeats**: run `docker compose pause worker-2` and watch the Lease go stale, the node turn Unknown and Pods get evicted after their `tolerationSeconds`
6. **A home-made controller**: create a Website custom resource, start the controller, delete its Deployment and watch it come back — then stop the controller and see that nothing happens

### Tips

- Edit anything before sending: URL, query parameters (`labelSelector`, `fieldManager`, `dryRun`, `propagationPolicy` …), headers (switch the `Authorization` token to see 401 / 403) and the JSON body. “View as YAML” shows the body as you would write it for `kubectl apply -f`
- Open “The HTTP request that will be sent” to see the raw HTTP
- Pages that change nodes show the node settings against the seed in color, with “Restore seed values”
- The lanes of the teal rows come from the Event’s `reportingController`, or are inferred from what changed (nodeName set → scheduler). In k3s every built-in component shows up as manager `k3s` in managedFields, which is why the playground does not rely on managedFields for this
- `kubectl get pods -n demo -v=8` shows that kubectl sends the same requests (the same Accept header asking for a server-side Table)

### Common pitfalls

| Symptom | Cause and fix |
| --- | --- |
| “Prerequisite for this page” box | The page needs the `web` Deployment (and Service). Press “Create it” — or build it on “Desired state and control loops” |
| 409 AlreadyExists | The object already exists. That is an experiment too; delete it with the button on the page or clean up the demo namespace |
| Pods stuck in `ErrImagePull` | The cluster pulls images from Docker Hub. Check your network / Docker Hub rate limits (`docker compose logs worker-1`) |
| Orange cells in “Node settings” | A node label / taint still differs from the seed. Press “Restore seed values” |
| PVC stays `Pending` | local-path binds on first use (WaitForFirstConsumer): the PVC is bound once a Pod that uses it is scheduled |
| Something is off | “Clean up the demo namespace” on the home page, or `docker compose down -v && docker compose up -d` for a fresh cluster |

## Menu

| Menu | What you can try |
| --- | --- |
| About this playground | Connection info (URLs, tokens, nodes), a map from distributed-systems problems to Kubernetes answers, the cast, reset tools |
| Pods | A bare Pod’s phases and conditions, restartPolicy × exit code, deletion and grace periods, which fields can still change |
| Containers | Containers sharing localhost and a volume, logs per container, init containers and native sidecars, waiting / terminated reasons (ImagePullBackOff, CrashLoopBackOff, OOMKilled), command / args, QoS classes, an ephemeral debug container, in-place resize |
| ReplicaSets | Keeping N Pods by label selector, scaling and pod-deletion-cost, why a template change does not replace running Pods, stray Pods |
| Deployments | One ReplicaSet per pod-template-hash, which edits create a new one, rollout restart, pause / resume, history limit, Recreate vs RollingUpdate |
| StatefulSets | Ordinal names, ordered start, per-Pod DNS through a headless Service, one PVC per Pod (local-path), scale-down order, partitioned updates, immutable fields |
| DaemonSets | One Pod per matching node, tolerations and nodeSelector, how the controller pins each Pod, rolling update / OnDelete |
| Jobs and CronJobs | completions / parallelism, backoffLimit / deadline / TTL, deleting a Job (and its orphaned Pods), CronJob schedules, concurrencyPolicy, suspend, starting a Job by hand |
| Everything is an API object | Discovery (24 groups, 85 kinds), the shared apiVersion / kind / metadata / spec / status shape, REST path rules, kubectl ⇔ REST, server-side Tables, 404 / 401 variants |
| Desired state and control loops | POST a Deployment and follow the controller chain through Events, scale via the scale subresource, delete a Pod and see it replaced |
| Watch and resourceVersion | LIST then WATCH from a resourceVersion, bookmarks, a 410 Expired watch, the informer loop |
| Conflicts and Server-Side Apply | 409 on a stale resourceVersion, strategic vs merge vs JSON patch, SSA field-manager conflicts and force, dry-run, field validation |
| Querying with label selectors | Equality and set-based selectors, field selectors, the parse errors, labels on nodes |
| Services and EndpointSlices | A Service selects Pods, EndpointSlices, traffic via the API server proxy and the NodePort, two Deployments behind one Service, 503 with no endpoints, DNS from a Pod |
| Ownership and adoption | ownerReferences, orphaning and adoption by labels, Orphan / Foreground / Background deletion, finalizers |
| Relationship map | A live graph of every object and the four link types (now also StatefulSets, DaemonSets, Jobs, CronJobs, PVCs and PVs), with who writes and resolves each link |
| Nodes | Anatomy of a Node, the server-side Table, the kubelet API through the node proxy, allocated resources, heartbeats, labels |
| Taints and tolerations | Matching rules on the real control-plane taint, adding a toleration later, toleration ≠ attraction, PreferNoSchedule, NoExecute with tolerationSeconds |
| Where Pods go | nodeSelector, taints and tolerations, the control-plane taint, resource requests, anti-affinity, fixing the node instead of the Pod |
| PodDisruptionBudgets | minAvailable vs maxUnavailable (percent rounding), status fields, eviction vs DELETE, overlapping PDBs, unhealthyPodEvictionPolicy |
| Node maintenance | cordon, PodDisruptionBudget and the Eviction API (429), drain, NoExecute taints |
| Node failure and heartbeats | Leases, node conditions, `docker compose pause`, Unknown after ~50 s, eviction after tolerationSeconds, stuck Terminating |
| Rolling updates | ReplicaSets per template, surge / unavailable, a broken image and ProgressDeadlineExceeded, rollback |
| Readiness and liveness | Fail one Pod’s readiness through the Pod proxy and watch it leave the endpoints; fail liveness and watch the restart |
| ConfigMaps and name references | Missing ConfigMaps (CreateContainerConfigError / FailedMount), env vs mounted files after an update |
| Authentication and RBAC | Who am I, 401 vs 403 vs 404, can-i, granting with Role / RoleBinding, ServiceAccount tokens |
| CRDs | Add a Website kind, schema validation, defaults, the status subresource, printer columns |
| A home-made controller | Run a controller for Website with its own ServiceAccount, drift, stop / start, an RBAC mistake, garbage collection |
| Resource explorer | Any resource type from discovery, listed as a Table or JSON, objects with managedFields |
| Events | The cluster’s trail of who did what, filterable |

## What the seed contains

| Node | Labels / taints | Runs |
| --- | --- | --- |
| control-plane | `topology.kubernetes.io/zone=zone-a`, taint `node-role.kubernetes.io/control-plane:NoSchedule` | kube-apiserver, controller-manager, scheduler, the datastore (kine + SQLite) and a kubelet |
| worker-1 | `topology.kubernetes.io/zone=zone-a`, `disktype=ssd` | kubelet, kube-proxy, flannel |
| worker-2 | `topology.kubernetes.io/zone=zone-b`, `disktype=hdd` | kubelet, kube-proxy, flannel |

- Namespace `demo` with two RoleBindings: `developers-edit` (group `developers` → ClusterRole `edit`) and `viewers-view` (group `viewers` → ClusterRole `view`) — `k3s/manifests/playground-seed.yaml`
- The static tokens in `k3s/tokens.csv` (see Users)
- The playground seeds nothing else (k3s still installs its own add-ons in `kube-system`: CoreDNS and the local-path provisioner, the default StorageClass the StatefulSet page uses): every Deployment, Service, CRD … you work with is created by you from the UI, and “Clean up the demo namespace” removes them again

## How it works

```mermaid
flowchart LR
  B[Browser<br/>Playground UI :3100] -->|/api/send, /api/stream| P[playground server<br/>Node 24]
  P -->|HTTPS + Bearer token<br/>traced| A[kube-apiserver :6443]
  P -->|LIST + WATCH informer| A
  P -->|GET :30080<br/>traced| NP[NodePort / kube-proxy]
  subgraph cluster[k3s cluster in docker compose]
    A --- CM[controller-manager<br/>scheduler]
    A --- K1[kubelet worker-1]
    A --- K2[kubelet worker-2]
    NP --> K1 & K2
  end
  P -->|SSE: trace + cluster state| B
```

- Everything the UI sends goes through the playground server, which relays it to the kube-apiserver (verifying TLS with the CA from the k3s kubeconfig) and records request and response in the trace. Only the kube-apiserver and the NodePort are allowed as destinations
- The server also runs an informer (LIST + WATCH) over the demo namespace, nodes and node Leases. It feeds the live views, and turns what it sees (Events, Pod readiness, EndpointSlice updates) into the teal trace rows; while an experiment is running they share its run id, so they appear in its sequence diagram
- The Website controller (`playground/server/controller.ts`) runs inside the server with a ServiceAccount token and is traced like any other client

```mermaid
flowchart TB
  W[Website hello<br/>example.com/v1] -->|owner| D[Deployment website-hello]
  W -->|owner| S[Service website-hello]
  D -->|owner| RS[ReplicaSet]
  RS -->|owner| Pod1[Pod] & Pod2[Pod]
  S -. label selector .-> Pod1 & Pod2
  Pod1 -. nodeName .-> N1[worker-1]
  Pod2 -. nodeName .-> N2[worker-2]
```

## Behavior measured on k3s v1.37.3 (Kubernetes 1.37.3)

- k3s disables anonymous access: no token → 401 for everything, including `/version` and `/healthz`
- 403 messages name the user, verb, resource, group and scope: `secrets is forbidden: User "bob" cannot list resource "secrets" in API group "" in the namespace "demo"`. Authorization happens before the lookup: deleting a non-existent Pod without permission is 403, with permission 404
- Discovery lists 24 API groups and 85 resource types (68 + 17 core) before any CRD. An unknown group returns plain text `404 page not found`, an unknown version or resource a JSON Status
- `kubectl get` asks for a server-side Table (`Accept: application/json;as=Table;v=v1;g=meta.k8s.io,…`); the columns come from the server
- In k3s, controller-manager, scheduler and kubelets all appear as manager `k3s` in managedFields; Events (`reportingController`) tell them apart. Without `?fieldManager=` the manager is taken from the User-Agent
- Pods get the node’s `topology.kubernetes.io/zone` label copied when they are bound
- Removing a Pod’s `app` label makes the ReplicaSet drop its ownerReference and create a replacement; restoring the label makes the ReplicaSet adopt it again and delete the newest Pod
- A Deployment whose selector does not match its template is rejected (422 “`selector` does not match template `labels`”); the selector is immutable afterwards
- A merge patch on `containers` replaces the whole list (422 `containers[0].image: Required value`); a strategic merge patch merges by container name
- Server-Side Apply conflicts list every manager that owns the field, including Update managers: `Apply failed with 2 conflicts: conflicts with "playground" using apps/v1: … conflicts with "team-a": …`
- A watch from `resourceVersion=1` returns one ERROR line: 410 Expired `too old resource version: 1 (4)`
- With `allowWatchBookmarks=true`, a watch started from a LIST’s resourceVersion (nothing changing) got its first BOOKMARK about 60 s later; a watch without a resourceVersion first replays the existing objects as ADDED, then sends a BOOKMARK right away
- `FailedScheduling` messages list the reason per node: `0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 node(s) didn't match Pod's node affinity/selector.` Labelling a node schedules the waiting Pod within the same second
- Eviction with a PodDisruptionBudget at its limit → 429 `Cannot evict pod as it would violate the pod's disruption budget.`
- `docker compose pause worker-2`: the node stays Ready in the API for ~50 s after its last Lease renewal, then turns Unknown with `unreachable` taints. Its Pods keep showing `Running`; Pods with `tolerationSeconds: 30` are evicted 30 s later and stay `Terminating` until the node returns; the default 300 s ones were untouched for 5 minutes
- A Service whose selector matches nothing still gets an EndpointSlice (with no endpoints); the API server proxy answers 503 `no endpoints available for service "…"` — the same message for a missing Service or a wrong port name
- The NodePort (kube-proxy) balances per connection: 8 requests over one keep-alive connection were all answered by the same Pod, 8 requests with `Connection: close` spread over 5 Pods. The API server proxy picks an endpoint per request, so it spreads even over a reused connection
- Readiness failure (`HTTP probe failed with statuscode: 500`) sets the EndpointSlice endpoint to `ready: false` without restarting; liveness failure restarts the container (`failed liveness probe, will be restarted`)
- A missing ConfigMap is not checked at creation: env → `CreateContainerConfigError`, volume → `FailedMount`; after an update, env keeps the old value and the mounted file changes only after the kubelet rewrites it (58 s in one run; still the old value after 65 s in another)
- CRD schema validation: `spec.replicas in body should be less than or equal to 5`; unknown fields are pruned with a `Warning` header, or rejected with `fieldValidation=Strict`; with the status subresource, status in a main-resource update is ignored
- A TokenRequest shorter than 10 minutes is rejected (422 `may not specify a duration less than 10 minutes`)
- `restartPolicy: Always` restarts a container even after `exit 0` (the Pod stays `Running`; restarts backed off about 10 → 20 → 40 → 80 s). While it waits, the container state stays `terminated`, so the STATUS column mostly shows `Completed` / `Error` and `CrashLoopBackOff` only shortly before the next restart
- Deleting a Pod whose PID 1 is busybox `sleep` (it ignores SIGTERM) took 31 s with the default 30 s grace period; traefik/whoami exits on SIGTERM and was gone in under a second
- Changing a running Pod’s image returns 200 and the kubelet restarts the container in place (`Container whoami definition changed, will be restarted`); changing args, restartPolicy or nodeName → 422 `pod updates may not change fields other than …`
- A failing init container shows `Init:Error` while the app container waits in `PodInitializing`; logs of a multi-container Pod without `?container=` → 400 `a container name must be specified for pod ctr-duo, choose one of: [web client reader]`; a 32Mi memory limit with a 100Mi allocation ends in `OOMKilled`
- In-place resize through the `resize` subresource applied new CPU requests without a restart; a change of QoS class → 422 `Pod QOS Class may not change as a result of resizing`; more CPU than the node has → 403 `node didn't have enough allocatable resources: cpu, requested: 64000, allocatable: 18000`
- Changing a ReplicaSet’s template image leaves the running Pods alone: only Pods created afterwards get the new image, so one ReplicaSet ran two versions. A bare Pod with matching labels was deleted by the ReplicaSet within seconds
- Pausing a Deployment sets Progressing to `Unknown DeploymentPaused` and template changes create no ReplicaSet until it is resumed; switching to Recreate with only `type: Recreate` → 422 ``spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is 'Recreate'``
- A StatefulSet creates db-0, then db-1 only after db-0 is Ready; each Pod gets its own PVC (`data-db-N`) that local-path provisions as a directory on the node the Pod was scheduled to. Deleting db-1 brings back db-1 with the same PVC (its file kept the earlier line); scaling down removes the highest ordinal first and keeps the PVCs; changing `volumeClaimTemplates`, `serviceName` or `podManagementPolicy` → 422 `field is immutable`
- The DaemonSet controller pins each Pod with nodeAffinity `matchFields metadata.name` and adds tolerations, including `node.kubernetes.io/unschedulable`: a cordoned node still got its DaemonSet Pod, while a NoSchedule taint it did not tolerate kept the Pod away
- Deleting a Job without propagationPolicy returns 200 with `Warning: 299 - "child pods are preserved by default when jobs are deleted; …"` and leaves its Pods. A failing Job (restartPolicy Never, backoffLimit 2) ended after 3 Pods with conditions `FailureTarget` / `Failed`, reason `BackoffLimitExceeded`
- With 3 Pods, a PDB with `minAvailable: 50%` allowed 1 disruption but `maxUnavailable: 50%` allowed 2. Two PDBs on the same Pod → eviction 500 `This pod has more than one PodDisruptionBudget, which the eviction subresource does not support.`; a plain DELETE ignores PDBs
- A Pod tolerating a NoExecute taint with `tolerationSeconds: 20` was evicted 20 s after the taint appeared, one without the toleration at once, and one without tolerationSeconds stayed. With `PreferNoSchedule` on control-plane, 6 of 6 new replicas avoided it. A toleration `{operator: Exists}` tolerates every taint
- The node Lease is renewed about every 10 s, but the Node’s Ready heartbeat only every 5 minutes (`nodeStatusReportFrequency 5m0s`). The API server proxies to the kubelet: `/api/v1/nodes/<node>/proxy/healthz`, `configz`, `pods`, `stats/summary`

## Development

```sh
docker compose up -d control-plane worker-1 worker-2
cd playground && npm install
npm run dev      # Vite (:3100) + playground server (:3101, node --watch)
npm run check    # tsc (frontend + server)
```

In dev mode the server talks to `https://127.0.0.1:6443` and `http://127.0.0.1:30080` from the host and reads the CA from `../kubeconfig/kubeconfig.yaml`. Stop the `playground` container first (`docker compose stop playground`) so port 3100 is free.

With the playground running, run the localization browser tests from `playground/`:

```sh
npx playwright install chromium
npm run test:localization
```

| Path | What |
| --- | --- |
| `docker-compose.yml` | 3 k3s nodes + the playground |
| `k3s/tokens.csv` | Static demo tokens (`--token-auth-file`) |
| `k3s/manifests/playground-seed.yaml` | `demo` namespace and RBAC, applied by k3s at startup |
| `k3s/seed/nodes.json` | Node labels / taints used by “Restore seed values” |
| `playground/server/` | Relay + trace (`trace.ts`), HTTPS client (`kube.ts`), informer (`informer.ts`), Website controller (`controller.ts`), admin routes |
| `playground/src/pages/` | One file per page |

## Troubleshooting

- **Ports in use**: the playground needs 127.0.0.1:3100, 6443 and 30080. Change the left side of the `ports:` entries in `docker-compose.yml` if they are taken (then also `PLAYGROUND_URL`, `KUBE_PUBLIC_URL` / `NODEPORT_PUBLIC_URL`)
- **Docker Hub pull failures** (building the playground image): `docker pull public.ecr.aws/docker/library/node:24-alpine && docker tag public.ecr.aws/docker/library/node:24-alpine node:24-alpine`
- **k3s does not start**: it needs privileged containers and cgroup v2. This setup was tested on Docker Desktop for Mac (Apple silicon). See `docker compose logs control-plane`

## License

[MIT](LICENSE)
