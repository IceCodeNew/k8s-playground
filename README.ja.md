# Kubernetes Playground

[English](README.md) | 日本語 | [简体中文](README.zh-CN.md)

本物の 3 ノードクラスタ (k3s) に HTTP を送りながら Kubernetes 1.37 を学ぶための docker compose 環境です。「Kubernetes の複雑さの多くは、Kubernetes が動かしている分散システムの複雑さで、それが同じ形の API オブジェクト・互いに独立した制御ループ・数種類のつながりに分解されている」ことを、手を動かして確かめられます。

- **Kubernetes** (k3s v1.37.3、https://127.0.0.1:6443) — コントロールプレーン 1 台とワーカー 2 台。どれもコンテナ 1 つ。書き出された kubeconfig で `kubectl` を使うか、デモ用トークンで直接叩けます
- **Playground UI** (http://localhost:3100) — 実験を 1 ステップずつ実行する画面。リクエストは送る前に編集でき、playground と kube-apiserver の間の HTTP と、それを受けてコントローラ・スケジューラ・kubelet が書いた Event が右の「HTTP トレース」に流れます。日本語・英語・簡体字中国語に対応しています (右上で切り替え)

![宣言と制御ループ: POST 1 回でコントローラが連鎖する](docs/screenshots/control-loop.ja.webp)

> [!WARNING]
> このリポジトリのトークン (`admin-token`・`alice-token`・`bob-token`・ノードの参加用トークン) はローカル学習用のダミー値で、`admin` は何でもできます。k3s のコンテナは中でコンテナを動かすため **privileged** で動きます。compose は `127.0.0.1` だけで待ち受けます。外部から到達できる場所では使わないでください。

## なぜ作ったか

「Kubernetes が複雑なのではなく、Kubernetes が引き受けている分散システムそのものが複雑」— どこで動かすか、何個動かすか、落ちたら戻す、動き回る相手を見つける、死んだのか遅いだけなのか判断する。その通りですが、リソースの種類が多い、ラベルセレクタで多対多につながる、ノード × Pod … という Kubernetes 自身の複雑さも残ります。この playground では、その両方を本物のクラスタで確かめます。

- 85 種類以上あるリソースはどれも同じ形・同じ REST の規則で、`kubectl` はただの HTTP クライアント
- 基本のリソースにはそれぞれ専用のページがある: Pod・コンテナ・ReplicaSet・Deployment・StatefulSet・DaemonSet・Job / CronJob・Node・taint と toleration・PodDisruptionBudget。本物のオブジェクトを作り、大事なフィールド、それを見て動くコンポーネント、失敗のしかたまで確かめる
- Deployment を 1 回 POST すると、互いを呼び合わないコントローラが連鎖する。それを本物の Event から作ったシーケンス図で見る
- 多対多のつながりは 4 種類 (ownerReferences・ラベルセレクタ・名前の参照・ノードへの配置) で、それぞれ「誰が書き、誰がいつ解決するか」が決まっている
- 「あるべき姿と現実を見比べて差を埋める」同じループは自分でも書ける: CRD と playground サーバー内の約 300 行のコントローラ

## 起動

```sh
docker compose up -d --build
```

初回は k3s のイメージと、クラスタ内で使うデモイメージ (traefik/whoami・busybox) を取得します。イメージが手元にある状態で、`up` から 30〜40 秒で 3 台とも Ready になりました (Docker Desktop for Mac、Apple シリコンでの実測)。kube-apiserver のヘルスチェックが通ると playground が起動します。

| URL / ファイル | 何 | 認証情報 |
| --- | --- | --- |
| http://localhost:3100 | Playground UI | — |
| https://127.0.0.1:6443 | kube-apiserver | `Authorization: Bearer admin-token` / `alice-token` / `bob-token` |
| `./kubeconfig/kubeconfig.yaml` | k3s が書き出した管理者の kubeconfig | `export KUBECONFIG=$PWD/kubeconfig/kubeconfig.yaml` |
| http://127.0.0.1:30080 | NodePort 30080 (Service `web` を作るとここに届く) | — |

同じ情報は playground のトップページ (「接続情報」) にもあります。

停止とリセット:

```sh
docker compose down -v   # コンテナとボリュームを消す。次の up でまっさらなクラスタになる
docker compose stop      # 止めるだけ (クラスタの状態は残る)
docker compose logs -f playground   # playground サーバーのログ
```

クラスタの状態は k3s コンテナの匿名ボリュームにあるので、`down` (古いボリュームも消すなら `-v`) すると次の `up` で新しいクラスタになります。画面のトップページの「demo 名前空間を片付ける」「ノードのラベル・taint を seed の値に戻す」なら、再起動せずに元に戻せます。

## 画面

| トップ (接続情報・複雑さの地図) | 関係マップ (4 種類のつながり) |
| --- | --- |
| ![トップ](docs/screenshots/home.ja.webp) | ![関係マップ](docs/screenshots/relation-map.ja.webp) |
| **Service の振り分けと EndpointSlice** | **スケジューリング: Pod が Pending のままの理由** |
| ![Service](docs/screenshots/services.ja.webp) | ![スケジューリング](docs/screenshots/scheduling.ja.webp) |
| **コンテナ: 状態と理由** | **StatefulSet: Pod ごとの PVC と番号順の起動** |
| ![コンテナ](docs/screenshots/containers.ja.webp) | ![StatefulSet](docs/screenshots/statefulsets.ja.webp) |
| **CRD 用の自作コントローラ** | **宣言と制御ループ** |
| ![自作コントローラ](docs/screenshots/controller.ja.webp) | ![制御ループ](docs/screenshots/control-loop.ja.webp) |

## 使い方

### 画面の見かた

- **左のメニュー**: トピックを選ぶ
- **中央のページ**: ① ② ③ … のステップを上から順に進める。実験は「✓ 成功する」「✕ 失敗する」の 2 段に並ぶ。送る前に予想 (返るステータスと、その理由を箇条書きで。API の実際の文言は等幅)、送った後に結果の要約が出る。失敗のさせ方も 1 つの実験として用意してある
- **右の HTTP トレース**: playground が送った HTTP (クリックでリクエスト / レスポンスを表示) と、それを受けてクラスタのコンポーネントが書いた Event や状態の変化 (青緑の「watch で観測」の行)。左の縁の ⟩ (または上部の「HTTP トレース」) で閉じるとページを広く使える。閉じている間は右端の細い帯に件数が出て、押すと開く
- **ライブ表示**: ノード × Pod のボード、変化のフィード、シーケンス図は、playground サーバーの informer (LIST + WATCH。コントローラと同じしくみ) で自動更新される

### ユーザー

| ユーザー | トークン | グループ | できること |
| --- | --- | --- | --- |
| admin | `admin-token` | system:masters | 何でも (RBAC を通らない)。playground サーバー自身もこの ID |
| alice | `alice-token` | developers | `demo` 名前空間でだけ ClusterRole `edit` |
| bob | `bob-token` | viewers | `demo` 名前空間でだけ ClusterRole `view` (Secret は読めない) |
| (トークンなし) | — | — | 401。k3s は匿名アクセスを無効にしている |

kubectl で `--token=bob-token` だけを付けても、kubeconfig の管理者のクライアント証明書が先に認証されて `system:admin` のままです。利用者を足してから使います: `kubectl config set-credentials bob --token=bob-token` → `kubectl --user=bob get secrets -n demo` → 403。

### はじめての 10 分

Kubernetes が初めてなら、まず **ワークロードの基本 → Pod** から: 素の Pod を作って phase と conditions が変わるのを見て、消すと何も戻してくれないことを確かめる。続けてコンテナ・ReplicaSet・Deployment。そのあとで:

1. **宣言と制御ループ**: 「作成 (POST)」を押す。ボードに Pod が現れるのを見て、シーケンス図を読む: deployment-controller → replicaset-controller → scheduler → kubelet。どれも API を通じて動いている
2. **関係マップ**: サンプル一式を作り、Pod をクリックする。どのつながりがその Pod を指していて、それぞれ誰が書き、いつ解決されるのかが分かる
3. **所有と養子縁組**: Pod から `app` ラベルを外す。ReplicaSet は手放して新しい Pod を作り、Service は外す。戻すと養子に戻る (一番新しい Pod が消される)
4. **どのノードに置くか**: `nodeSelector gpu=true` の Pod を作り、`FailedScheduling` の文面を読む。Pod ではなくノードにラベルを付けて直す
5. **ノード障害とハートビート**: `docker compose pause worker-2` を実行し、Lease が古くなり、ノードが Unknown になり、`tolerationSeconds` の後に Pod が退避されるのを見る
6. **自作コントローラ**: Website カスタムリソースを作ってコントローラを起動し、子の Deployment を消して戻ってくるのを見る。コントローラを止めると何も起きないことも確かめる

### 操作のコツ

- 送る前に何でも編集できる: URL、クエリパラメータ (`labelSelector`・`fieldManager`・`dryRun`・`propagationPolicy` など)、ヘッダー (`Authorization` のトークンを変えて 401 / 403 を見る)、JSON のボディ。「YAML で見る」で `kubectl apply -f` に渡す形でも見られる
- 「実際に送る HTTP リクエスト」を開くと生の HTTP が見える
- ノードを変えるページでは、ノードの設定を seed と比べて色で示し、「seed の値に戻す」を付けてある
- 青緑の行のレーンは Event の `reportingController`、または変化の中身 (nodeName が入った → scheduler) から決めている。k3s では組み込みのコンポーネントがすべて managedFields の manager `k3s` になるので、manager では区別できない
- `kubectl get pods -n demo -v=8` で、kubectl も同じリクエスト (サーバー側の Table を求める Accept ヘッダー) を送っているのが見える

### よくあるつまずき

| 症状 | 原因と対処 |
| --- | --- |
| 「このページの前提」の枠が出る | Deployment `web` (と Service) が必要。「作る」を押すか、「宣言と制御ループ」で作る |
| 409 AlreadyExists | もうある。それも 1 つの実験。ページのボタンで消すか、demo 名前空間を片付ける |
| Pod が `ErrImagePull` のまま | クラスタは Docker Hub からイメージを取る。ネットワークや Docker Hub の回数制限を確認する (`docker compose logs worker-1`) |
| 「ノードの設定」にオレンジのセルがある | ノードのラベル / taint が seed と違う。「seed の値に戻す」を押す |
| PVC が `Pending` のまま | local-path は使われたときに結び付く (WaitForFirstConsumer)。その PVC を使う Pod がスケジュールされると Bound になる |
| 何かおかしい | トップページの「demo 名前空間を片付ける」、またはまっさらなクラスタにするなら `docker compose down -v && docker compose up -d` |

## メニュー

| メニュー | 試せること |
| --- | --- |
| この playground について | 接続情報 (URL・トークン・ノード)、分散システムの問題 → Kubernetes の答えの地図、登場人物、元に戻す道具 |
| Pod | 素の Pod の phase と conditions、restartPolicy × 終了コード、削除と猶予期間、あとから変えられるフィールド |
| コンテナ | localhost とボリュームを共有するコンテナ、コンテナごとのログ、init コンテナとネイティブサイドカー、待機中 / 終了の理由 (ImagePullBackOff・CrashLoopBackOff・OOMKilled)、command / args、QoS クラス、デバッグ用のエフェメラルコンテナ、動いたままのリソース変更 (resize) |
| ReplicaSet | ラベルセレクタで Pod を N 個に保つ、スケールと pod-deletion-cost、テンプレートを変えても動いている Pod が入れ替わらない理由、迷い込んだ Pod |
| Deployment | pod-template-hash ごとの ReplicaSet、どの変更で新しい ReplicaSet ができるか、rollout restart、pause / resume、履歴の上限、Recreate と RollingUpdate |
| StatefulSet | 番号付きの名前、番号順の起動、headless Service による Pod ごとの DNS、Pod ごとの PVC (local-path)、スケールダウンの順番、partition 付きの更新、変えられないフィールド |
| DaemonSet | 条件に合うノードごとに Pod 1 つ、toleration と nodeSelector、コントローラが Pod をノードに固定するしくみ、ローリングアップデート / OnDelete |
| Job と CronJob | completions / parallelism、backoffLimit / 期限 / TTL、Job の削除 (と残される Pod)、CronJob のスケジュール、concurrencyPolicy、suspend、手で Job を起こす |
| すべては API オブジェクト | Discovery (24 グループ・85 種類)、共通の apiVersion / kind / metadata / spec / status、REST のパスの規則、kubectl ⇔ REST、サーバー側の Table、404 / 401 の違い |
| 宣言と制御ループ | Deployment を POST して Event でコントローラの連鎖を追う、scale サブリソースで増減、Pod を消して作り直されるのを見る |
| Watch と resourceVersion | LIST してから resourceVersion で WATCH、ブックマーク、410 Expired、informer のループ |
| 更新の衝突と Server-Side Apply | 古い resourceVersion で 409、strategic / merge / JSON patch の違い、SSA の fieldManager の衝突と force、dry-run、フィールドの検証 |
| ラベルセレクタで絞り込む | 等価・集合ベースのセレクタ、フィールドセレクタ、構文エラー、ノードのラベル |
| Service と EndpointSlice | Service が Pod を選ぶ、EndpointSlice、API サーバーのプロキシと NodePort での振り分け、1 つの Service の後ろに 2 つの Deployment、エンドポイントなしの 503、Pod の中からの DNS |
| 所有と養子縁組 | ownerReferences、ラベルによる孤児化と養子縁組、Orphan / Foreground / Background の削除、finalizer |
| 関係マップ | すべてのオブジェクトと 4 種類のつながりのライブなグラフ (StatefulSet・DaemonSet・Job・CronJob・PVC・PV も)。各つながりを誰が書き・解決するか |
| Node | Node の中身、サーバー側の Table、node proxy 経由の kubelet の API、割り当て済みのリソース、ハートビート、ラベル |
| Taint と Toleration | 本物の control-plane の taint で一致ルールを試す、あとから toleration を足す、許容 ≠ 引き寄せ、PreferNoSchedule、tolerationSeconds 付きの NoExecute |
| どのノードに置くか | nodeSelector、taint と toleration、コントロールプレーンの taint、リソース要求、anti-affinity、Pod ではなくノードを直す |
| PodDisruptionBudget | minAvailable と maxUnavailable (割合の切り上げ)、status の各フィールド、Eviction と DELETE、重なる PDB、unhealthyPodEvictionPolicy |
| ノードの保守 | cordon、PodDisruptionBudget と Eviction API (429)、drain、NoExecute の taint |
| ノード障害とハートビート | Lease、ノードの状態、`docker compose pause`、約 50 秒で Unknown、tolerationSeconds 後の退避、Terminating のまま止まる Pod |
| ローリングアップデート | テンプレートごとの ReplicaSet、surge / unavailable、壊れたイメージと ProgressDeadlineExceeded、ロールバック |
| readiness と liveness | Pod プロキシで 1 つの Pod の readiness を落としてエンドポイントから外れるのを見る、liveness を落として再起動を見る |
| ConfigMap と名前の参照 | 存在しない ConfigMap (CreateContainerConfigError / FailedMount)、更新後の環境変数とマウントしたファイルの違い |
| 認証と認可 (RBAC) | 自分は誰か、401 / 403 / 404 の違い、can-i、Role / RoleBinding で権限を与える、ServiceAccount トークン |
| CRD | Website という種類を足す、スキーマの検証、既定値、status サブリソース、表示列 |
| 自作コントローラ | 専用の ServiceAccount で Website のコントローラを動かす、ずれの修復、停止 / 再開、RBAC の設定ミス、ガベージコレクション |
| リソースエクスプローラー | Discovery にある任意の種類を Table / JSON で一覧し、managedFields まで見る |
| イベント | 誰が何をしたかのクラスタの記録を絞り込んで見る |

## seed の中身

| ノード | ラベル / taint | 動いているもの |
| --- | --- | --- |
| control-plane | `topology.kubernetes.io/zone=zone-a`、taint `node-role.kubernetes.io/control-plane:NoSchedule` | kube-apiserver・controller-manager・scheduler・データストア (kine + SQLite)・kubelet |
| worker-1 | `topology.kubernetes.io/zone=zone-a`、`disktype=ssd` | kubelet・kube-proxy・flannel |
| worker-2 | `topology.kubernetes.io/zone=zone-b`、`disktype=hdd` | kubelet・kube-proxy・flannel |

- `demo` 名前空間と 2 つの RoleBinding: `developers-edit` (グループ `developers` → ClusterRole `edit`)・`viewers-view` (グループ `viewers` → ClusterRole `view`)。`k3s/manifests/playground-seed.yaml`
- `k3s/tokens.csv` の固定トークン (ユーザーの表を参照)
- playground が入れるのはこれだけ (`kube-system` には k3s 自身のアドオンとして CoreDNS と、StatefulSet のページが使う既定の StorageClass である local-path provisioner がある)。実験で使う Deployment・Service・CRD などはすべて画面から自分で作り、「demo 名前空間を片付ける」で消す

## しくみ

```mermaid
flowchart LR
  B[ブラウザ<br/>Playground UI :3100] -->|/api/send, /api/stream| P[playground サーバー<br/>Node 24]
  P -->|HTTPS + Bearer トークン<br/>トレースに記録| A[kube-apiserver :6443]
  P -->|LIST + WATCH informer| A
  P -->|GET :30080<br/>トレースに記録| NP[NodePort / kube-proxy]
  subgraph cluster[docker compose の k3s クラスタ]
    A --- CM[controller-manager<br/>scheduler]
    A --- K1[kubelet worker-1]
    A --- K2[kubelet worker-2]
    NP --> K1 & K2
  end
  P -->|SSE: トレースとクラスタの状態| B
```

- 画面が送るものはすべて playground サーバーが kube-apiserver に中継し (TLS は k3s の kubeconfig の CA で検証)、リクエストとレスポンスをトレースに記録します。送り先は kube-apiserver と NodePort に限っています
- サーバーは demo 名前空間・ノード・ノードの Lease に対して informer (LIST + WATCH) も動かしています。これがライブ表示の元になり、見えたこと (Event、Pod の Ready の変化、EndpointSlice の更新) を青緑のトレースの行にします。実験の直後に観測したものは同じ runId になり、その実験のシーケンス図に載ります
- Website のコントローラ (`playground/server/controller.ts`) はサーバーの中で ServiceAccount のトークンを使って動き、他のクライアントと同じようにトレースに残ります

```mermaid
flowchart TB
  W[Website hello<br/>example.com/v1] -->|owner| D[Deployment website-hello]
  W -->|owner| S[Service website-hello]
  D -->|owner| RS[ReplicaSet]
  RS -->|owner| Pod1[Pod] & Pod2[Pod]
  S -. ラベルセレクタ .-> Pod1 & Pod2
  Pod1 -. nodeName .-> N1[worker-1]
  Pod2 -. nodeName .-> N2[worker-2]
```

## k3s v1.37.3 (Kubernetes 1.37.3) で確認した挙動 (実測)

- k3s は匿名アクセスを無効にしている: トークンなしは `/version` や `/healthz` も含めてすべて 401
- 403 の文面にはユーザー・動詞・リソース・グループ・範囲が入る: `secrets is forbidden: User "bob" cannot list resource "secrets" in API group "" in the namespace "demo"`。認可は対象を探す前に行われる: 権限のないユーザーが存在しない Pod を消すと 403、権限があれば 404
- Discovery には CRD を足す前で 24 の API グループと 85 種類のリソース (68 + core 17) がある。知らないグループはプレーンテキストの `404 page not found`、知らない版やリソースは JSON の Status
- `kubectl get` はサーバー側の Table を求める (`Accept: application/json;as=Table;v=v1;g=meta.k8s.io,…`)。列を決めるのはサーバー
- k3s では controller-manager・scheduler・kubelet が managedFields ではすべて manager `k3s` になる。見分けるのは Event の `reportingController`。`?fieldManager=` を省くと manager は User-Agent から決まる
- Pod には、ノードに割り当てられた時点でノードの `topology.kubernetes.io/zone` ラベルがコピーされる
- Pod の `app` ラベルを外すと、ReplicaSet は ownerReference を外して代わりを作る。ラベルを戻すと再び養子にし、一番新しい Pod を消す
- selector がテンプレートのラベルに合わない Deployment は拒否される (422 "`selector` does not match template `labels`")。作った後の selector は変えられない
- `containers` への merge patch はリスト全体を置き換える (422 `containers[0].image: Required value`)。strategic merge patch はコンテナ名でマージする
- Server-Side Apply の衝突には、そのフィールドを持つすべての manager (Update の manager も) が並ぶ: `Apply failed with 2 conflicts: conflicts with "playground" using apps/v1: … conflicts with "team-a": …`
- `resourceVersion=1` からの watch は ERROR の 1 行だけ: 410 Expired `too old resource version: 1 (4)`
- `allowWatchBookmarks=true` の watch は、LIST の resourceVersion から始めると (何も変わらないとき) 最初の BOOKMARK が約 60 秒後に届いた。resourceVersion を付けない watch は、今あるオブジェクトを ADDED で流したあと、すぐに BOOKMARK を送る
- `FailedScheduling` はノードごとの理由を並べる: `0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 node(s) didn't match Pod's node affinity/selector.` ノードにラベルを付けると待っていた Pod は同じ秒のうちにスケジュールされる
- 上限に達した PodDisruptionBudget がある Pod の Eviction → 429 `Cannot evict pod as it would violate the pod's disruption budget.`
- `docker compose pause worker-2`: 最後の Lease 更新から約 50 秒はノードは API 上 Ready のままで、その後 Unknown になり `unreachable` の taint が付く。その Pod は `Running` と表示され続け、`tolerationSeconds: 30` の Pod は 30 秒後に退避されてノードが戻るまで `Terminating` のまま。既定の 300 秒の Pod は 5 分間そのままだった
- セレクタが何にも合わない Service にも EndpointSlice はできる (エンドポイントなし)。API サーバーのプロキシは 503 `no endpoints available for service "…"` を返す。存在しない Service やポート名の誤りでも同じ文面
- NodePort (kube-proxy) は接続ごとに振り分ける: 1 本の keep-alive 接続で 8 回送ると 8 回とも同じ Pod、`Connection: close` で 8 回送ると 5 つの Pod に散った。API サーバーのプロキシはリクエストごとにエンドポイントを選ぶので、接続を使い回しても散る
- readiness の失敗 (`HTTP probe failed with statuscode: 500`) では再起動せずに EndpointSlice のエンドポイントが `ready: false` になり、liveness の失敗ではコンテナが再起動する (`failed liveness probe, will be restarted`)
- 存在しない ConfigMap は作成時には検査されない: 環境変数 → `CreateContainerConfigError`、ボリューム → `FailedMount`。更新すると、環境変数は古い値のまま、マウントしたファイルは kubelet が書き直したときに変わる (58 秒後に変わった回と、65 秒たっても古い値のままだった回がある)
- CRD のスキーマ検証: `spec.replicas in body should be less than or equal to 5`。知らないフィールドは `Warning` ヘッダー付きで捨てられ、`fieldValidation=Strict` なら拒否される。status サブリソースがあると、本体の更新に含めた status は無視される
- 10 分より短い TokenRequest は拒否される (422 `may not specify a duration less than 10 minutes`)
- `restartPolicy: Always` は `exit 0` で終わったコンテナも再起動する (Pod は `Running` のまま、再起動の間隔は約 10 → 20 → 40 → 80 秒と伸びた)。待っている間もコンテナの状態は `terminated` のままなので、STATUS 列はほとんど `Completed` / `Error` で、`CrashLoopBackOff` は次の再起動の少し前にしか出ない
- PID 1 が busybox の `sleep` (SIGTERM を無視する) の Pod は、既定の猶予 30 秒で消えるまで 31 秒かかった。traefik/whoami は SIGTERM ですぐ終わり、1 秒かからずに消えた
- 動いている Pod のイメージを変えると 200 で、kubelet が同じ Pod の中でコンテナを作り直す (`Container whoami definition changed, will be restarted`)。args・restartPolicy・nodeName の変更は 422 `pod updates may not change fields other than …`
- 失敗する init コンテナは `Init:Error` と表示され、アプリのコンテナは `PodInitializing` で待ち続ける。複数コンテナの Pod のログを `?container=` なしで取ると 400 `a container name must be specified for pod ctr-duo, choose one of: [web client reader]`。memory の limit 32Mi で 100Mi 使うと `OOMKilled`
- `resize` サブリソースでの CPU の変更は再起動なしで反映された。QoS クラスが変わる変更は 422 `Pod QOS Class may not change as a result of resizing`、ノードにない量の CPU は 403 `node didn't have enough allocatable resources: cpu, requested: 64000, allocatable: 18000`
- ReplicaSet のテンプレートのイメージを変えても、動いている Pod はそのまま。後から作られた Pod だけが新しいイメージになり、1 つの ReplicaSet で 2 つの版が動いた。同じラベルの素の Pod は数秒で ReplicaSet に消された
- Deployment を pause すると Progressing が `Unknown DeploymentPaused` になり、テンプレートを変えても resume するまで ReplicaSet はできない。`type: Recreate` だけを送ると 422 ``spec.strategy.rollingUpdate: Forbidden: may not be specified when strategy `type` is 'Recreate'``
- StatefulSet は db-0 を作り、db-0 が Ready になってから db-1 を作る。Pod ごとに PVC (`data-db-N`) ができ、local-path が Pod の置かれたノードのディレクトリとして用意する。db-1 を消すと同じ名前・同じ PVC の db-1 が戻り (ファイルには前の行が残っていた)、スケールダウンは大きい番号から消えて PVC は残る。`volumeClaimTemplates`・`serviceName`・`podManagementPolicy` の変更は 422 `field is immutable`
- DaemonSet のコントローラは各 Pod を nodeAffinity の `matchFields metadata.name` でノードに固定し、`node.kubernetes.io/unschedulable` などの toleration を足す。cordon したノードにも DaemonSet の Pod は置かれ、許容しない NoSchedule の taint があるノードには置かれなかった
- Job を propagationPolicy なしで消すと 200 と `Warning: 299 - "child pods are preserved by default when jobs are deleted; …"` が返り、Pod は残る。失敗する Job (restartPolicy Never、backoffLimit 2) は Pod 3 つで終わり、conditions は `FailureTarget` / `Failed`、reason `BackoffLimitExceeded`
- Pod 3 つのとき、PDB の `minAvailable: 50%` で許される退避は 1、`maxUnavailable: 50%` では 2。1 つの Pod に PDB が 2 つあると Eviction は 500 `This pod has more than one PodDisruptionBudget, which the eviction subresource does not support.`。ただの DELETE は PDB を見ない
- NoExecute の taint を `tolerationSeconds: 20` で許容した Pod は taint の 20 秒後に追い出され、許容しない Pod はすぐ、tolerationSeconds なしで許容した Pod は残った。control-plane に `PreferNoSchedule` を付けると、新しいレプリカ 6 つがすべてそこを避けた。toleration `{operator: Exists}` はすべての taint を許容する
- ノードの Lease は約 10 秒ごとに更新されるが、Node の Ready のハートビートは 5 分ごと (`nodeStatusReportFrequency 5m0s`)。API サーバーは kubelet への中継もする: `/api/v1/nodes/<node>/proxy/healthz`・`configz`・`pods`・`stats/summary`

## 開発

```sh
docker compose up -d control-plane worker-1 worker-2
cd playground && npm install
npm run dev      # Vite (:3100) + playground サーバー (:3101、node --watch)
npm run check    # tsc (フロントエンド + サーバー)
```

dev モードのサーバーはホストから `https://127.0.0.1:6443` と `http://127.0.0.1:30080` に接続し、CA を `../kubeconfig/kubeconfig.yaml` から読みます。先に `playground` コンテナを止めて (`docker compose stop playground`) 3100 番を空けてください。

Playground を起動した状態で、`playground/` から言語切り替えのブラウザテストを実行します。

```sh
npx playwright install chromium
npm run test:localization
```

| パス | 中身 |
| --- | --- |
| `docker-compose.yml` | k3s のノード 3 台 + playground |
| `k3s/tokens.csv` | デモ用の固定トークン (`--token-auth-file`) |
| `k3s/manifests/playground-seed.yaml` | `demo` 名前空間と RBAC。k3s が起動時に apply する |
| `k3s/seed/nodes.json` | 「seed の値に戻す」が使うノードのラベル / taint |
| `playground/server/` | 中継とトレース (`trace.ts`)、HTTPS クライアント (`kube.ts`)、informer (`informer.ts`)、Website コントローラ (`controller.ts`)、管理用のルート |
| `playground/src/pages/` | 1 ページ 1 ファイル |

## うまく動かないとき

- **ポートが使われている**: 127.0.0.1 の 3100・6443・30080 を使います。使われていれば `docker-compose.yml` の `ports:` の左側を変えます (あわせて `PLAYGROUND_URL`、`KUBE_PUBLIC_URL` / `NODEPORT_PUBLIC_URL` も)
- **Docker Hub から pull できない** (playground イメージのビルド): `docker pull public.ecr.aws/docker/library/node:24-alpine && docker tag public.ecr.aws/docker/library/node:24-alpine node:24-alpine`
- **k3s が起動しない**: privileged のコンテナと cgroup v2 が必要です。動作確認は Docker Desktop for Mac (Apple シリコン) で行っています。`docker compose logs control-plane` を見てください

## ライセンス

[MIT](LICENSE)
