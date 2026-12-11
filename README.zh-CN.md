# Kubernetes Playground

[English](README.md) | [日本語](README.ja.md) | 简体中文

在这套 docker compose 环境中，可以向真实的 3 节点集群（k3s）发送 HTTP 请求，动手学习 Kubernetes 1.37。Kubernetes 的复杂性大多源于它所管理的分布式系统，可以分解为结构相同的 API 对象、彼此独立的控制回路和少数几类关联。

- **Kubernetes**（k3s v1.37.3，https://127.0.0.1:6443）包含 1 个控制平面节点和 2 个工作节点，每个节点都是一个容器。可使用生成的 kubeconfig 运行 `kubectl`，也可使用演示令牌访问 API
- **Playground UI**（http://localhost:3100）可逐步运行每个实验。每个请求都可以在发送前编辑。右侧的 **HTTP 跟踪**显示 playground 与 kube-apiserver 之间的 HTTP 往来，以及控制器、调度器和 kubelet 据此写入的 Event。在右上角可切换 **English**、**日本語**或**简体中文**。下图为英文界面

![期望状态与控制回路：一次 POST 触发控制器链条（截图为英文界面）](docs/screenshots/control-loop.en.webp)

> [!WARNING]
> 本仓库中的令牌（`admin-token`、`alice-token`、`bob-token`、节点加入令牌）都是供本地学习使用的演示值，`admin` 拥有全部权限。k3s 容器需要在内部运行其他容器，因此以特权模式（`privileged`）运行。compose 只监听 `127.0.0.1`。不要在任何可从外部访问的环境中使用这套配置。

## 为什么做这个项目

决定在哪里运行、运行多少副本、失效后如何恢复、如何找到位置不断变化的实例，以及如何区分机器故障与响应缓慢，都是分布式系统本身的问题。Kubernetes 还有自身的复杂性，例如多种资源类型、标签选择器建立的多对多关联，以及节点与 Pod 的对应关系。在 playground 中可以用真实集群观察这两方面。

- 85 种以上的资源共享同一种结构和 REST 模式，`kubectl` 用 HTTP 请求访问它们
- Pod、容器、ReplicaSet、Deployment、StatefulSet、DaemonSet、Job 与 CronJob、Node、污点与容忍度、PodDisruptionBudget 各有专页。每页都展示真实对象、关键字段、对这些对象执行操作的组件和失败情形
- 用一次 POST 创建 Deployment 后，多个控制器会依次响应，彼此无需直接调用。时序图根据真实 Event 展示这一过程
- 多对多关联只有 4 类（`ownerReferences`、标签选择器、名称引用、节点分配），每一类都由特定组件在特定时刻写入和解析
- 也可以自己编写控制器，让它反复调谐，使当前状态接近期望状态。示例由一个 CRD 和 playground 服务器中约 300 行的控制器组成

## 启动

```sh
docker compose up -d --build
```

首次启动会拉取 k3s 镜像，以及集群内使用的演示镜像（`traefik/whoami`、`busybox`）。在 Docker Desktop for Mac（Apple 芯片）上实测，磁盘已有镜像时，执行 `up` 后 30～40 秒，3 个节点均达到 `Ready` 状态。kube-apiserver 健康检查通过后，playground 启动。

| URL / 文件 | 用途 | 凭据 |
| --- | --- | --- |
| http://localhost:3100 | Playground UI | — |
| https://127.0.0.1:6443 | kube-apiserver | `Authorization: Bearer admin-token` / `alice-token` / `bob-token` |
| `./kubeconfig/kubeconfig.yaml` | k3s 写出的管理员 kubeconfig | `export KUBECONFIG=$PWD/kubeconfig/kubeconfig.yaml` |
| http://127.0.0.1:30080 | NodePort 30080（创建 Service `web` 后即可访问） | — |

首页的 **连接信息**也列出了这些信息。

按需要停止、重置或查看日志。

```sh
docker compose down -v   # 删除容器及其卷，下次 up 会得到全新的集群
docker compose stop      # 只停止，保留集群状态
docker compose logs -f playground   # playground 服务器的日志
```

集群状态保存在 k3s 容器的匿名卷中。运行 `down` 后再运行 `up` 会启动全新的集群，给 `down` 加上 `-v` 还会删除旧卷。首页的 **清理 demo 命名空间**和**将节点标签与污点恢复为初始设置**可在无需重启集群的情况下撤销更改。

## 界面

以下截图来自英文界面。

| 首页（连接信息、复杂性地图） | 关系图（4 类关联） |
| --- | --- |
| ![首页（英文界面）](docs/screenshots/home.en.webp) | ![关系图（英文界面）](docs/screenshots/relation-map.en.webp) |
| **Service 流量与 EndpointSlice** | **调度：Pod 为什么一直处于 Pending** |
| ![Service（英文界面）](docs/screenshots/services.en.webp) | ![调度（英文界面）](docs/screenshots/scheduling.en.webp) |
| **容器：状态与原因** | **StatefulSet：每个 Pod 一个 PVC，按序号创建** |
| ![容器（英文界面）](docs/screenshots/containers.en.webp) | ![StatefulSet（英文界面）](docs/screenshots/statefulsets.en.webp) |
| **为 CRD 自建的控制器** | **期望状态与控制回路** |
| ![控制器（英文界面）](docs/screenshots/controller.en.webp) | ![控制回路（英文界面）](docs/screenshots/control-loop.en.webp) |

## 使用方法

### 界面布局

- **左侧菜单**：选择主题
- **中间页面**：从上到下依次完成步骤 ① ② ③……。实验分为**✓ 成功**和**✕ 失败**两行。发送前显示预期结果（先显示预期状态，再逐条列出原因，API 原文以等宽字体显示），发送后显示结果摘要。失败用例也是实验
- **右侧 HTTP 跟踪**：playground 发送的 HTTP（点击可查看请求 / 响应），以及集群组件据此写入的 Event 和状态变化，以青绿色的**通过 Watch 观察到的变更**行显示。点击左边缘的 ⟩（或顶栏的 **HTTP 跟踪**）可关闭，为页面腾出空间。关闭期间，右边缘的细条显示条目数，点击可重新打开
- **实时视图**：节点 × Pod 看板、变更流和时序图通过 playground 服务器的 informer（List + Watch，与控制器相同的机制）更新

### 用户

| 用户 | 令牌 | 组 | 可以做什么 |
| --- | --- | --- | --- |
| admin | `admin-token` | system:masters | 任何操作（跳过 RBAC）。playground 服务器也使用这个身份 |
| alice | `alice-token` | developers | 仅在 `demo` 命名空间中拥有 ClusterRole `edit` |
| bob | `bob-token` | viewers | 仅在 `demo` 命名空间中拥有 ClusterRole `view`（不能读取 Secret） |
| （无令牌） | — | — | 401：k3s 禁用了匿名访问 |

使用 `kubectl` 时，只加 `--token=bob-token` 仍会以 `system:admin` 身份访问，因为 kubeconfig 中的管理员客户端证书会先完成认证。运行 `kubectl config set-credentials bob --token=bob-token` 添加用户，再运行 `kubectl --user=bob get secrets -n demo`，会收到 403。

### 前 10 分钟

初次使用 Kubernetes 时，先打开 **工作负载基础 → Pod**。创建一个独立的 Pod，观察其 `phase` 和 `conditions` 变化，再将它删除。这个 Pod 没有控制器，删除后不会重建。接着依次了解**容器**、**ReplicaSet** 和 **Deployment**，再试试下面的实验。

1. **期望状态与控制回路**：点击**创建（POST）**。观察 Pod 出现在看板上，并阅读时序图：deployment-controller → replicaset-controller → scheduler → kubelet，全部通过 API 进行
2. **关系图**：创建一组示例对象并点击一个 Pod，查看哪些关联指向它、每个关联由谁写入、何时解析
3. **属主关系与收养**：移除 Pod 的 `app` 标签。ReplicaSet 会解除对它的管理并创建另一个 Pod，Service 会将它移出后端。恢复标签后，ReplicaSet 会重新收养它并删除最新的 Pod
4. **Pod 调度**：创建带 `nodeSelector gpu=true` 的 Pod，阅读 `FailedScheduling` 消息，然后保留 Pod 的配置，给节点加上匹配的标签
5. **节点故障与心跳**：运行 `docker compose pause worker-2`，观察 Lease 停止更新、节点变为 `Unknown`，以及 Pod 在 `tolerationSeconds` 指定的时间后被驱逐
6. **编写控制器**：创建 Website 自定义资源，启动控制器，然后删除 Website 的 Deployment，观察它如何重建。停止控制器后，就不会再执行调谐

### 使用技巧

- 发送前可编辑任何内容：URL、查询参数（`labelSelector`、`fieldManager`、`dryRun`、`propagationPolicy` 等）、请求头（切换 `Authorization` 令牌以观察 401 / 403）和 JSON 请求体。**查看 YAML（kubectl apply -f 的格式）** 会按 `kubectl apply -f` 的写法显示请求体
- 打开**即将发送的 HTTP 请求**可查看原始 HTTP
- 会更改节点的页面会以颜色标示节点设置与初始设置的差异，并提供**还原初始设置**
- 青绿色行的泳道来自 Event 的 `reportingController`，或根据变更内容推断（例如设置了 `nodeName` 就归到 scheduler 泳道）。在 k3s 中，所有内置组件在 `managedFields` 中都显示为同一个字段管理器 `k3s`，无法凭此区分组件
- `kubectl get pods -n demo -v=8` 可以显示 kubectl 发送了相同的请求（相同的 Accept 头，请求服务器端 Table）

### 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 出现**本页前提**提示框 | 页面需要 `web` Deployment（以及 Service）。点击**创建（会出现在 HTTP 跟踪中）**，也可以在**期望状态与控制回路**页面创建 |
| `409 AlreadyExists` | 对象已存在。这也是一个实验。使用页面上的按钮删除，或清理 `demo` 命名空间 |
| Pod 一直处于 `ErrImagePull` | 集群从 Docker Hub 拉取镜像。检查网络 / Docker Hub 速率限制（`docker compose logs worker-1`） |
| **节点设置（与初始设置的差异）** 中出现橙色单元格 | 节点标签 / 污点仍与初始设置不同。按**还原初始设置** |
| PVC 一直处于 `Pending` | local-path 在首次使用时绑定（`WaitForFirstConsumer`）。使用该 PVC 的 Pod 被调度后，PVC 才会绑定 |
| 出现异常 | 使用首页的 **清理 demo 命名空间**，或执行 `docker compose down -v && docker compose up -d` 获得全新集群 |

## 菜单

| 菜单 | 可以尝试的内容 |
| --- | --- |
| 关于此实验平台 | 连接信息（URL、令牌、节点）、从分布式系统问题到 Kubernetes 答案的映射、角色一览、重置工具 |
| Pod | 独立 Pod 的 `phase` 和 `conditions`、`restartPolicy` 与退出码的组合、删除与宽限期、哪些字段仍可修改 |
| 容器 | 共享 localhost 和卷的容器、按容器查看日志、Init 容器与原生边车容器、等待 / 终止原因（`ImagePullBackOff`、`CrashLoopBackOff`、`OOMKilled`）、`command` 和 `args`、QoS 类、临时调试容器、原地调整 Pod 资源 |
| ReplicaSet | 通过标签选择器维持 N 个 Pod、扩缩容与 `pod-deletion-cost`、为什么修改模板不会替换运行中的 Pod、孤儿 Pod |
| Deployment | 每个 `pod-template-hash` 对应一个 ReplicaSet、哪些编辑会创建新的 ReplicaSet、`rollout restart`、暂停 / 恢复、历史记录限制、`Recreate` 与 `RollingUpdate` |
| StatefulSet | 带序号的名称、按序启动、通过无头 Service 提供每个 Pod 的 DNS、每个 Pod 一个 PVC（local-path）、缩容顺序、分区更新、不可变字段 |
| DaemonSet | 每个匹配节点一个 Pod、容忍度与 `nodeSelector`、控制器如何固定每个 Pod、滚动更新与 `OnDelete` |
| Job 和 CronJob | `completions` 和 `parallelism`、`backoffLimit`、运行时限与 TTL、删除 Job（及其成为孤儿的 Pod）、CronJob 计划、`concurrencyPolicy`、`suspend`、手动启动 Job |
| 一切都是 API 对象 | 发现（24 个 API 组、85 种资源）、统一的 `apiVersion`、`kind`、`metadata`、`spec`、`status` 结构、REST 路径规则、`kubectl` ⇔ REST、服务器端 Table、404 / 401 变体 |
| 期望状态与控制回路 | POST 一个 Deployment，通过 Event 跟踪控制器链、通过 `scale` 子资源扩缩容、删除 Pod 并观察它被替换 |
| Watch 与 resourceVersion | 先执行 List，再从 `resourceVersion` 开始 Watch、Watch 书签、Watch 返回 `410 Expired`、informer 循环 |
| 更新冲突与服务器端应用 | 过期的 `resourceVersion` 导致 409、Strategic Merge Patch、JSON Merge Patch 与 JSON Patch、服务器端应用中的字段管理器冲突与 `force`、试运行（dry run）、字段校验 |
| 用标签选择器查询 | 等值选择器和基于集合的选择器、字段选择器、解析错误、节点上的标签 |
| Service 和 EndpointSlice | Service 选择 Pod、EndpointSlice、通过 API 服务器代理和 NodePort 访问 Service、一个 Service 后面的两个 Deployment、没有端点时的 503、从 Pod 内解析 DNS |
| 属主关系与收养 | `ownerReferences`、按标签解除管理与收养、`Orphan`、`Foreground`、`Background` 删除策略和 Finalizer |
| 关系图 | 所有对象及 4 类关联的实时图（也包含 StatefulSet、DaemonSet、Job、CronJob、PVC 和 PV），以及每类关联由谁写入和解析 |
| 节点 | Node 的结构、服务器端 Table、通过节点代理访问 kubelet API、已分配资源、心跳、标签 |
| 污点和容忍度 | 真实控制平面污点上的匹配规则、之后添加容忍度、容忍度只允许调度、`PreferNoSchedule`、带 `tolerationSeconds` 的 `NoExecute` |
| Pod 调度 | `nodeSelector`、污点与容忍度、控制平面污点、资源请求、反亲和性、通过修改节点配置让 Pod 完成调度 |
| PodDisruptionBudget | `minAvailable` 与 `maxUnavailable`（百分比取整）、`status` 字段、驱逐与 DELETE、重叠的 PDB、`unhealthyPodEvictionPolicy` |
| 节点维护（cordon、drain） | `cordon`、PodDisruptionBudget 与 Eviction API（429）、`drain`、`NoExecute` 污点 |
| 节点故障与心跳 | Lease、节点状况、`docker compose pause`、约 50 秒后变为 `Unknown`、超出 `tolerationSeconds` 后驱逐、卡在 `Terminating` |
| 滚动更新 | 每个模板一个 ReplicaSet、额外副本数和不可用副本数、无法运行的镜像与 `ProgressDeadlineExceeded`、回滚 |
| 就绪探针和存活探针 | 通过 Pod 代理让一个 Pod 的就绪探针失败，观察它离开端点。让存活探针失败，观察重启 |
| ConfigMap 与名称引用 | 缺失的 ConfigMap（`CreateContainerConfigError`、`FailedMount`）、更新后 `env` 与挂载文件的差异 |
| 身份认证与鉴权（RBAC） | 我是谁、401、403 和 404、`can-i`、用 Role 和 RoleBinding 授权、ServiceAccount 令牌 |
| 自定义资源定义（CRD） | 添加 Website 类型、模式校验、默认值、`status` 子资源、输出列 |
| 编写控制器 | 用独立 ServiceAccount 运行 Website 控制器、漂移、停止 / 启动、RBAC 错误、垃圾收集 |
| 资源浏览器 | 从发现结果中列出任意资源类型，以 Table 或 JSON 显示、带 `managedFields` 的对象 |
| 事件 | 集群中谁做了什么事的记录，可筛选 |

## seed 的内容

| 节点 | 标签 / 污点 | 运行内容 |
| --- | --- | --- |
| control-plane | `topology.kubernetes.io/zone=zone-a`、污点 `node-role.kubernetes.io/control-plane:NoSchedule` | kube-apiserver、controller-manager、scheduler、数据存储（kine + SQLite）和 kubelet |
| worker-1 | `topology.kubernetes.io/zone=zone-a`、`disktype=ssd` | kubelet、kube-proxy、flannel |
| worker-2 | `topology.kubernetes.io/zone=zone-b`、`disktype=hdd` | kubelet、kube-proxy、flannel |

- `demo` 命名空间及两个 RoleBinding：`developers-edit`（组 `developers` → ClusterRole `edit`）和 `viewers-view`（组 `viewers` → ClusterRole `view`）— `k3s/manifests/playground-seed.yaml`
- `k3s/tokens.csv` 中的静态令牌（见“用户”）
- playground 不预置其他内容（k3s 仍会在 `kube-system` 中安装自己的附加组件：CoreDNS 和 local-path 制备器，后者提供 StatefulSet 页面所用的默认 StorageClass）：用到的每个 Deployment、Service、CRD……都由用户从界面创建，**清理 demo 命名空间**会删除这些资源

## 工作原理

```mermaid
flowchart LR
  B[浏览器<br/>Playground UI :3100] -->|/api/send, /api/stream| P[playground 服务器<br/>Node 24]
  P -->|HTTPS + Bearer Token<br/>已跟踪| A[kube-apiserver :6443]
  P -->|List + Watch informer| A
  P -->|GET :30080<br/>已跟踪| NP[NodePort / kube-proxy]
  subgraph cluster[k3s 集群（docker compose）]
    A --- CM[controller-manager<br/>scheduler]
    A --- K1[kubelet worker-1]
    A --- K2[kubelet worker-2]
    NP --> K1 & K2
  end
  P -->|SSE：跟踪 + 集群状态| B
```

- 界面发送的所有内容都经过 playground 服务器，由它转发到 kube-apiserver（使用 k3s kubeconfig 中的 CA 校验 TLS），并将请求和响应记录到跟踪中。只允许以 kube-apiserver 和 NodePort 为目标
- 服务器还会对 `demo` 命名空间、节点和节点 Lease 运行 informer（List + Watch）。它为实时视图提供数据，并将看到的内容（Event、Pod 就绪状态、EndpointSlice 更新）转换为青绿色的跟踪行。实验运行时，这些行共享该实验的运行 ID，因此会出现在其时序图中
- Website 控制器（`playground/server/controller.ts`）使用 ServiceAccount 令牌在服务器内运行，并像其他客户端一样被跟踪

```mermaid
flowchart TB
  W[Website hello<br/>example.com/v1] -->|owner| D[Deployment website-hello]
  W -->|owner| S[Service website-hello]
  D -->|owner| RS[ReplicaSet]
  RS -->|owner| Pod1[Pod] & Pod2[Pod]
  S -. 标签选择器 .-> Pod1 & Pod2
  Pod1 -. nodeName .-> N1[worker-1]
  Pod2 -. nodeName .-> N2[worker-2]
```

## 在 k3s v1.37.3（Kubernetes 1.37.3）上实测的行为

- k3s 禁用了匿名访问：不带令牌时，包括 `/version` 和 `/healthz` 在内的所有请求都返回 401
- 403 消息会指明用户、动词、资源、组和范围：`secrets is forbidden: User "bob" cannot list resource "secrets" in API group "" in the namespace "demo"`。API 服务器先鉴权，再查找对象。无权限删除不存在的 Pod 返回 403，有权限时返回 404
- 尚未创建 CRD 时，API 发现接口列出 24 个 API 组和 85 种资源类型（68 种 + 17 种核心资源）。未知的组返回纯文本 `404 page not found`，未知的版本或资源返回 JSON Status
- `kubectl get` 请求服务器端 Table（`Accept: application/json;as=Table;v=v1;g=meta.k8s.io,…`），表格的列由服务器提供
- 在 k3s 中，controller-manager、scheduler 和 kubelet 在 `managedFields` 中的 `manager` 都是 `k3s`。Event（`reportingController`）可以区分它们。没有 `?fieldManager=` 时，`manager` 取自 `User-Agent`
- Pod 被绑定时会复制节点的 `topology.kubernetes.io/zone` 标签
- 移除 Pod 的 `app` 标签后，ReplicaSet 会删除其属主引用 并创建替代 Pod。恢复标签后，ReplicaSet 会重新收养它并删除最新的 Pod
- `selector` 与模板不匹配的 Deployment 会被拒绝（422 “`selector` does not match template `labels`”）。创建后 `selector` 不可更改
- 对 `containers` 应用 JSON Merge Patch 会替换整个列表（422 `containers[0].image: Required value`）。Strategic Merge Patch 按容器名称合并
- 服务器端应用冲突会列出拥有该字段的每个管理器，包括 Update 管理器，例如 `Apply failed with 2 conflicts: conflicts with "playground" using apps/v1: … conflicts with "team-a": …`
- 从 `resourceVersion=1` 开始监视会返回一行 `ERROR`，状态为 `410 Expired`，消息为 `too old resource version: 1 (4)`
- 设置 `allowWatchBookmarks=true` 后，从 List 返回的 `resourceVersion` 开始 Watch 时，若期间没有变化，约 60 秒后收到第一个 `BOOKMARK`。监视请求省略 `resourceVersion` 时，服务端先以 `ADDED` 重放现有对象，然后立即发送 `BOOKMARK`
- `FailedScheduling` 消息按节点列出原因，例如 `0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 node(s) didn't match Pod's node affinity/selector.` 给节点打标签后，等待中的 Pod 会在同一秒内被调度
- 在 PodDisruptionBudget 达到上限时执行驱逐 → 429 `Cannot evict pod as it would violate the pod's disruption budget.`
- `docker compose pause worker-2`：节点在最后一次 Lease 续约后约 50 秒内仍在 API 中保持 `Ready`，随后变为 `Unknown` 并带有 `unreachable` 污点。其 Pod 仍显示为 `Running`。带 `tolerationSeconds: 30` 的 Pod 在 30 秒后被驱逐，并一直保持 `Terminating` 直到节点恢复。默认 300 秒的 Pod 在 5 分钟内未受影响
- `selector` 不匹配任何对象的 Service 仍会获得 EndpointSlice（没有端点）。API 服务器代理返回 503 `no endpoints available for service "…"` — 对于不存在的 Service 或错误的端口名，消息相同
- NodePort（kube-proxy）按连接负载均衡：通过一个 keep-alive 连接发送的 8 个请求全部由同一个 Pod 应答。带 `Connection: close` 的 8 个请求分布在 5 个 Pod 上。API 服务器代理按请求选择端点，因此即使复用连接也会分散
- 就绪探针失败（`HTTP probe failed with statuscode: 500`）会将 EndpointSlice 端点设为 `ready: false`，但不重启容器。存活探针失败会重启容器（`failed liveness probe, will be restarted`）
- 创建对象时不会检查引用的 ConfigMap 是否存在。缺少 ConfigMap 时，`env` 会报 `CreateContainerConfigError`，卷会报 `FailedMount`。更新 ConfigMap 后，`env` 保留旧值，挂载的文件只有在 kubelet 重写后才会变化（一次测试中为 58 秒。另一次测试中 65 秒后仍是旧值）
- CRD 模式校验：`spec.replicas in body should be less than or equal to 5`。裁剪未知字段时会返回 `Warning` 头，或在 `fieldValidation=Strict` 时被拒绝。使用 `status` 子资源时，主资源更新中的 `status` 会被忽略
- 短于 10 分钟的 TokenRequest 会被拒绝（422 `may not specify a duration less than 10 minutes`）
- `restartPolicy: Always` 即使在 `exit 0` 后也会重启容器（Pod 保持 `Running`。重启退避约为 10 → 20 → 40 → 80 秒）。等待期间，容器状态保持 `terminated`，因此 `STATUS` 列大多显示 `Completed` / `Error`，只有在下次重启前不久才显示 `CrashLoopBackOff`
- 删除 PID 1 为 busybox `sleep` 的 Pod（它忽略 SIGTERM）在默认 30 秒宽限期下耗时 31 秒。traefik/whoami 会在收到 SIGTERM 时退出，不到 1 秒就消失
- 更改运行中的 Pod 的镜像返回 200，kubelet 会原地重启容器（`Container whoami definition changed, will be restarted`）。更改 `args`、`restartPolicy` 或 `nodeName` → 422 `pod updates may not change fields other than …`
- 失败的 Init 容器显示 `Init:Error`，同时应用容器在 `PodInitializing` 中等待。多容器 Pod 不带 `?container=` 查看日志 → 400 `a container name must be specified for pod ctr-duo, choose one of: [web client reader]`。内存限制为 `32Mi` 时，分配 `100Mi` 内存会导致 `OOMKilled`
- 通过 `resize` 子资源原地调整 Pod 资源应用了新的 CPU 请求，容器没有重启。QoS 类变化 → 422 `Pod QOS Class may not change as a result of resizing`。CPU 超过节点可用量 → 403 `node didn't have enough allocatable resources: cpu, requested: 64000, allocatable: 18000`
- 更改 ReplicaSet 模板中的镜像不会影响运行中的 Pod：只有之后创建的 Pod 才使用新镜像，因此一个 ReplicaSet 同时运行了两个版本。标签匹配的独立 Pod 在数秒内被 ReplicaSet 删除
- 暂停 Deployment 会将 `Progressing` 设为 `Unknown DeploymentPaused`，恢复前修改模板不会创建 ReplicaSet。只写 `type: Recreate` 就切换为 `Recreate` → 422 ``spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is 'Recreate'``
- StatefulSet 先创建 `db-0`，等它变为 `Ready` 后才创建 `db-1`。每个 Pod 都有自己的 PVC（`data-db-N`），local-path 将其供应为 Pod 所在节点上的目录。删除 `db-1` 后会使用同一个 PVC 重建 `db-1`（文件保留了先前的行）。缩容时先删除序号最大的 Pod，并保留 PVC。更改 `volumeClaimTemplates`、`serviceName` 或 `podManagementPolicy` → 422 `field is immutable`
- DaemonSet 控制器通过 `nodeAffinity` 的 `matchFields metadata.name` 固定每个 Pod，并添加容忍度，包括 `node.kubernetes.io/unschedulable`：通过 `cordon` 标记为不可调度的节点仍会获得 DaemonSet Pod，而 Pod 无法调度到带有它不容忍的 `NoSchedule` 污点的节点
- 不带 `propagationPolicy` 删除 Job 返回 200，并带有 `Warning: 299 - "child pods are preserved by default when jobs are deleted; …"`，且保留其 Pod。失败的 Job（`restartPolicy` 为 `Never`、`backoffLimit` 为 2）在 3 个 Pod 后结束，`conditions` 为 `FailureTarget` / `Failed`，原因为 `BackoffLimitExceeded`
- 有 3 个 Pod 时，`minAvailable: 50%` 的 PDB 允许 1 次中断，而 `maxUnavailable: 50%` 允许 2 次。同一个 Pod 上有两个 PDB → 驱逐返回 500 `This pod has more than one PodDisruptionBudget, which the eviction subresource does not support.`。普通 DELETE 会忽略 PDB
- 带 `tolerationSeconds: 20` 容忍 `NoExecute` 污点的 Pod 在污点出现 20 秒后被驱逐。没有容忍度的 Pod 立即被驱逐。没有指定 `tolerationSeconds` 的 Pod 则保留。在 `control-plane` 上设置 `PreferNoSchedule` 时，6 个新副本全部避开了它。容忍度 `{operator: Exists}` 可以容忍所有污点
- 节点 Lease 约每 10 秒续约一次，但 Node 的 `Ready` 心跳每 5 分钟才更新一次（`nodeStatusReportFrequency 5m0s`）。API 服务器会代理到 kubelet：`/api/v1/nodes/<node>/proxy/healthz`、`configz`、`pods`、`stats/summary`

## 开发

```sh
docker compose up -d control-plane worker-1 worker-2
cd playground && npm install
npm run dev      # Vite (:3100) + playground server (:3101, node --watch)
npm run check    # tsc (frontend + server)
```

开发模式下，服务器从主机访问 `https://127.0.0.1:6443` 和 `http://127.0.0.1:30080`，并从 `../kubeconfig/kubeconfig.yaml` 读取 CA。请先停止 `playground` 容器（`docker compose stop playground`），以释放 3100 端口。

启动 Playground 后，在 `playground/` 中运行语言切换的浏览器测试：

```sh
npx playwright install chromium
npm run test:localization
```

| 路径 | 内容 |
| --- | --- |
| `docker-compose.yml` | 3 个 k3s 节点 + playground |
| `k3s/tokens.csv` | 静态演示令牌（`--token-auth-file`） |
| `k3s/manifests/playground-seed.yaml` | `demo` 命名空间和 RBAC，由 k3s 在启动时应用 |
| `k3s/seed/nodes.json` | **还原初始设置**使用的节点标签 / 污点 |
| `playground/server/` | 中继 + 跟踪（`trace.ts`）、HTTPS 客户端（`kube.ts`）、informer（`informer.ts`）、Website 控制器（`controller.ts`）、管理路由 |
| `playground/src/pages/` | 每个页面一个文件 |

## 故障排查

- **端口被占用**：playground 需要 127.0.0.1:3100、6443 和 30080。如果这些端口已被占用，请修改 `docker-compose.yml` 中 `ports:` 条目的左侧（同时修改 `PLAYGROUND_URL`、`KUBE_PUBLIC_URL` / `NODEPORT_PUBLIC_URL`）
- **Docker Hub 拉取失败**（构建 playground 镜像时）：`docker pull public.ecr.aws/docker/library/node:24-alpine && docker tag public.ecr.aws/docker/library/node:24-alpine node:24-alpine`
- **k3s 无法启动**：它需要 privileged 容器和 cgroup v2。这套配置已在 Docker Desktop for Mac（Apple 芯片）上测试。请查看 `docker compose logs control-plane`

## 许可证

[MIT](LICENSE)
