# overwatch-hero-stats

Overwatch 公式 rates の勝率・ピック率・BAN率を日次で収集し、時系列で貯めるデータリポジトリ。
攻略サイト(overwatch-strategy-site)がビルド時に取得して表示する。

このファイルには現在の仕様だけを書く。変更の経緯は [docs/changelog.md](docs/changelog.md) にある。

## 出典と利用条件

- Blizzard 公式データ (overwatch.blizzard.com/rates) をもとに作成。公開表示するときは出典を明記する。
- 使用するのは数値のみ。公式画像・ロゴは転載不可。
- public リポジトリなので、サイト側のビルド時取得は匿名で読み取れる。非公開へ変更する場合だけ読み取りトークン(Contents:Read)が必要。

## 収集する範囲

次の組み合わせで 1,920 条件を取得する。

| 軸 | 値 |
|---|---|
| `input` | `PC` / `Console` |
| `map` | `all-maps` と個別マップ 31 件 |
| `region` | `Americas` / `Asia` / `Europe` |
| `rq` | `0`(クイック・プレイ) / `2`(競技) |
| `tier` | クイック・プレイは `All` のみ。競技は `All` / `Bronze` / `Silver` / `Gold` / `Platinum` / `Emerald` / `Diamond` / `Master` / `Grandmaster` |
| `role` | `All` のみ |

公式側の競技の値は `1` と `2` の間で切り替わる。収集時にどちらかを判定し、保存時は常に `2` とする。

## 使い方

必要なのは Node.js だけで、依存パッケージはない。Actions では 24.22.1 を使う。

```powershell
npm test                                             # テスト(公式への通信なし)
node fetch-hero-stats.mjs --dry --limit=5 --delay-ms=0 # 動作確認(通信あり・保存なし)
npm run stats:fetch                                  # フル収集(1,920 条件)
npm run stats:build-web-summary                      # projections/ の全期間再構築
```

フル収集は公式へのリクエストが多いため、通常は Actions に任せる。

| オプション | 内容 |
|---|---|
| `--dry` | 取得して先頭だけを表示し、保存しない(通信は発生する) |
| `--limit=<N>` | 先頭 N 条件だけを取得する。`--dry` を付けなければ保存の対象になる |
| `--delay-ms=<N>` | リクエストの開始間隔。`STATS_FETCH_DELAY_MS` より優先する |
| `--pretty` | 日別 JSON を整形して保存する |

### 環境変数

| 変数 | 既定値 | 内容 |
|---|---|---|
| `STATS_OUT_DIR` | `hero-stats/` | 日別 JSON の保存先。`stats:build-web-summary` では読み込み元。`stats:fetch` は、未指定でスクリプトと同じ階層に `hero-stats/` がなければ `../src/data/hero-stats/` に保存する |
| `STATS_WEB_SUMMARY_PATH` | `projections/web-summary.json` | 集約ファイルの保存先 |
| `STATS_WEB_LATEST_DIR` | `projections/web-latest/` | 6 系統の集約ファイルの保存先 |
| `STATS_FETCH_DELAY_MS` | `1000` | リクエストの開始間隔(ミリ秒) |
| `STATS_PASS1_FETCH_TIMEOUT_MS` | `6000` | 第1パスのタイムアウト。`STATS_FETCH_TIMEOUT_MS` を上限とする |
| `STATS_FETCH_TIMEOUT_MS` | `15000` | 再試行のタイムアウト |
| `STATS_MAX_FAILURE_RATE` | `0.05` | 保存を許す失敗率の上限(0〜1) |
| `STATS_EARLY_SKIP_UNCHANGED` | `0` | `1` にすると、未更新と早期に判定した日は残りの取得を省略する。Actions では `1` を指定している |
| `STATS_DATE_OVERRIDE` | なし | 保存日付の指定(`YYYY-MM-DD`)。動作検証用 |

`STATS_OUT_DIR` を `hero-stats/` 以外にすると、`stats:fetch` は集約ファイルを更新しない(集約ファイルの保存先も指定した場合を除く)。`stats:build-web-summary` は保存先を指定しない限り `projections/` を上書きするため、別のデータで試すときは保存先も変える。

## 保存形式

### 日別スナップショット

`hero-stats/YYYY-MM-DD.json` に保存する。日付は収集を始めた時点の UTC。2026-12-12 分以降は v2、それより前は v1 で、過去の v1 は書き換えない。

v1 は 1 条件を次の形で `snapshots` に並べる。

```json
{
  "filters": { "input": "PC", "map": "all-maps", "region": "Asia", "role": "All", "rq": "2", "tier": "All" },
  "url": "https://overwatch.blizzard.com/ja-jp/rates/data/?...",
  "heroCount": 1,
  "heroes": { "ana": { "win": 48.9, "pick": 42.7, "ban": 3.1 } }
}
```

v2(`schemaVersion: 2`)は同じ内容を配列に詰めたテキストの JSON で、サイズは v1 の約 3 分の 1。`snapshots` の各行は次の順に並ぶ。

```text
[input, map, region, rq, tier, ヒーローの配列, 公式 rq(省略可), role(省略可)]
```

- ヒーローの配列は `heroSlugs` と同じ順で、各要素は `[win, pick, ban]`。公式応答に行がないヒーローは `null`。
- 公式 rq と role を省略した行には、`officialCompetitiveRq`(競技の場合)と `defaultRole` を当てはめる。

読み込みには `hero-stats-format.mjs` の `expandSnapshotPayload()` を使う。v2 は v1 の形に展開され、v1 はそのまま返る。

収集範囲は `filterPlan`、欠損は `collectionQuality` に記録する。古い v1 にはこの 2 つがないファイルや、`-1` などの範囲外の値が残るファイルがあるため、サイト側でも読み込み時に「値の扱い」と同じ正規化が必要。

### 集約ファイル

| ファイル | 内容 |
|---|---|
| `projections/web-summary.json` | Asia / PC / 競技の、全マップ合計(`all-maps`)の時系列(全ティア)と、最新日の個別マップ別データ(`tier` は `All`) |
| `projections/web-latest/<input>-<region>.json` | PC / Console × Asia / Americas / Europe の 6 系統。競技の最新日の全マップ・全ティアと、比較用の過去 1 日分の `all-maps` |
| `projections/web-latest/index.json` | 6 系統の一覧と、最新日・比較日 |
| `projections/web-latest/history.json` | 差分更新に使う `all-maps` の履歴。保存日で数えて 14 日分 |
| `projections/last-check.json` | 最後に成功した収集の開始日時(`checkedAt`)。数値が前回と同じで日別 JSON を保存しない日も更新する |

- 比較日は最新日の 7 日以上前で最も新しい保存日。なければ直前の保存日を使う。
- 縮退した過去の日は集約から除く。`web-summary.json` では `degradedDates` に日付を残す。

## 値の扱い

- 勝率・ピック率・BAN率は有限の 0〜100 だけを保存する。範囲外・不正・未提供の値は 0 にせず `null` とし、欠損として `collectionQuality` に記録する。
- クイック・プレイでは BAN率を欠損の判定に含めない。

## 収集の流れ

1. 第1パスで全条件を 1 回ずつ取得する(最初の競技の条件だけは、公式側の競技の値を判定するため複数回試す)。`all-maps` の 60 条件を先に取得し、前回と同一かを判定する(未更新の早期判定)。既定では判定を記録するだけで、取得は続ける。Actions では同一と判定したら残りの取得を省略する。
2. 第2パスで、失敗した条件を最大 2 回再試行する。通信・HTTP・JSON の失敗、空の応答、ヒーロー ID の欠損、公式応答の選択値(`rates.selected`)の欠損や不一致が対象になる。公式側の競技の値が収集中に切り替わったときは、別の値の確認と切り替え後の再試行が加わり、2 回を超えることがある。
3. 回復しない条件を除外し、理由のコード(`selection-mismatch` など)と試行回数を `collectionQuality.failedFilters` に記録する。取得率が 2/3 未満のマップ(入力方法・マップ・地域の組み合わせのどれかが 2/3 未満の場合を含む)は、成功分も含めてマップ全体を隔離する。`all-maps` が該当するときは、隔離せずに収集を中断する。
4. 品質検査と重複排除を通ったデータを保存し、集約ファイルを差分更新する。同じ日に収集し直したときは、数値が変わったか、取得できた条件が増えた場合だけ当日分を上書きする。`--limit` で条件数が変わる場合は、この比較をせずに上書きする。

HTTP 429 / 503 の `Retry-After` には従い、最大 60 秒待つ。ただし、開始間隔が 0(`--delay-ms=0` など)のときは待たない。最後に、所要時間・リクエスト数・失敗した条件・結果をログと Actions の実行画面に出す。

## 日付が欠ける理由

どの理由で欠けたかは Actions のログで確認できる。

### データ未変化

次の日は保存せず、実行は成功として終わる。

- 直近のスナップショットとデータが同一。`capturedAt`・`patch`・`url` の違いと並び順は無視する。
- 両日にある条件の数値がすべて同一で、今回だけにある条件もない(前回より欠損が多いだけ)。
- `STATS_EARLY_SKIP_UNCHANGED=1` のときに、`all-maps` が前回と同一と判定された。この日は前回取得できなかった条件も取り直さない。

### 中断

次の場合は保存せず、実行は失敗として終わる。

- 隔離分を含む失敗が全体の 5% を超えた。第1パスの選択値の不一致だけで 5% を超えたときは、再試行せずに中断する。
- 競技の `rq` の候補がすべて選択値の不一致になった。
- 第1パスのタイムアウトが「60 × 再試行のタイムアウト ÷ 第1パスのタイムアウト」回(既定では 150 回、約 15 分)連続した。
- 再試行しても、`all-maps` の取得率が 2/3 未満だった(入力方法と地域の組み合わせのどれかが 2/3 未満の場合を含む)。
- 隔離後も、いずれかの軸、または入力方法・マップ・地域の組み合わせの取得率が 2/3 未満になった。
- ヒーローの行数が、前回のスナップショットにいるヒーローの 2/3 未満になった条件がある。
- 縮退を検知した。公式がフィルタを無視して既定ビューを返す状態で、全ティアが同値、競技の半数超で BAN率がすべて空か 0、競技とクイック・プレイが同値、のいずれかで判定する。
- `web-summary.json` か `web-latest/history.json` を読み込めない、形式が違う、または過去のスナップショットがあるのにファイルがない。この場合は公式へのリクエストを始める前に中断する。`--dry` では確認しない。

## GitHub Actions

`.github/workflows/hero-stats.yml` が収集と `main` へのコミットを行う。

- 起動は 4 時間おきの 1 日 6 回(03:23 / 07:23 / 11:23 / 15:23 / 19:23 / 23:23 UTC)。GitHub の schedule は遅延や未起動があるため、2 回目以降を予備とする。
- 同じブランチで当日(UTC)に作成された実行が成功していれば、schedule 起動は最初のステップで終わる。失敗・中断した日は次の起動で収集し直す。
- 手動は Actions の Run workflow から起動する。当日の成功の有無にかかわらず収集し、選択したブランチへコミットする。未更新の早期判定による省略は手動でも行う。
- 日別 JSON は直近 2 件だけを展開する(partial clone + sparse-checkout)。
- `actions/checkout` と `actions/setup-node` はコミット SHA で固定している。更新するときは、SHA と行末のバージョンのコメントを両方変える。

## 集約ファイルの復旧

集約ファイルの問題で収集が中断したときは、日別 JSON を全期間分そろえた状態で `npm run stats:build-web-summary` を実行し、`projections/` の変更をコミットする。日別 JSON が一部しかない状態で実行すると、集約もその分だけになる。

## 関連資料

次の資料は作成時点の記録で、現在の仕様と異なる箇所がある。

| 資料 | 内容 |
|---|---|
| [hero-stats-collector-fix-2026-07-05.md](hero-stats-collector-fix-2026-07-05.md) | HTML の読み取りから JSON エンドポイントへの切り替え |
| [hero-stats-collector-fix-2026-07-19.md](hero-stats-collector-fix-2026-07-19.md) | 縮退検知の追加と、縮退した過去 5 日分を残す理由 |
| [公式 rq 互換の設計](docs/superpowers/specs/2026-08-12-official-rq-compatibility-design.md) / [実装計画](docs/superpowers/plans/2026-08-12-official-rq-compatibility.md) | 公式の競技の値が変わったときの対応(英語) |
| [部分欠損の設計](docs/superpowers/specs/2026-08-18-partial-availability-design.md) | 再試行・隔離・`collectionQuality` の設計。選択値の不一致の扱いは 2026-10-28 に変更 |
| [WEB 側への対応依頼](docs/2026-10-05-web-handoff.md) | 無効値の正規化とエメラルドの表示対応。収集条件の数と選択値の不一致の扱いは当時のもの |
