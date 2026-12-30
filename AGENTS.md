# AGENTS.md — overwatch-hero-stats

このリポジトリで作業するエージェント（Gemini / Codex / Claude）は、以下を守ること。ユーザーへの返答・報告は日本語で書く。

## セッションの始め方（3ツール共通）

- まず [README.md](README.md)（日次収集・重複排除・縮退検知・部分欠損・Actions 運用の正本）を確認する。
- 関連設計や過去の修正経緯は必要に応じて `docs/` や `hero-stats-collector-fix-*.md` を参照する。

## 守ること（public リポジトリ）

- **公開安全の厳守**: このリポジトリは GitHub の **public リポジトリ**。秘密情報、トークン、個人情報、ローカル環境固有の絶対パス、非公開リポジトリの内部情報を絶対にコミット・記載しない。
- **データ規約**:
  - 出典は Blizzard 公式データ（`overwatch.blizzard.com/rates`）。数値のみ保存し、公式画像・ロゴは転載しない。
  - 勝率・ピック率・BAN 率は有限の `0〜100` のみ保存し、範囲外・不正・未提供値は `0` にせず `null` で保持する。
  - `hero-stats/YYYY-MM-DD.json` の過去 v1 ファイルは書き換えず、v1 / v2（`schemaVersion: 2`）両対応を維持する。
- **公式 API への負荷配慮**: フル収集（`npm run stats:fetch`）はリクエスト数が多いため、ユーザーが明示的に指示した場合のみ実行する。通常確認は `npm test` や、`--dry` と `--limit` を両方付けた実行を使う（`--dry` でも通信は発生し、`--limit` だけではファイルを保存する）。
- **GitHub Actions との競合注意**: `.github/workflows/hero-stats.yml` が 4 時間おきに起動し、当日（UTC）の収集が未成功なら収集して `main` へ自動コミットする（手動実行では選択したブランチへコミットする）。数値が前回と同じ日も `projections/last-check.json` をコミットする。push 前に `git fetch origin` で最新状態を確認し、必要なら取り込んでから送信する。
- テキストファイルは UTF-8 で保存する。既存テストや仕様の安全条件を弱めて通さない。

## 主なファイルとコマンド

- `fetch-hero-stats.mjs`: 公式 rates 収集・重複排除・縮退検知・部分欠損処理
- `hero-stats-format.mjs`: v1 / v2 形式の正規化・シリアライズ
- `build-web-summary.mjs`: 軽量集約 `projections/web-summary.json` と `projections/web-latest/` の生成
- `.github/workflows/hero-stats.yml`: 日次自動収集ワークフロー

```powershell
npm test                       # node --test tests/*.test.mjs（AGENTS.md 上限チェック含む）
npm run stats:build-web-summary # projections/ の web-summary.json と web-latest/ の再構築
node fetch-hero-stats.mjs --dry --limit=5 --delay-ms=0
```

## AI 役割分担と作業フロー（T3 Code 運用）

### 役割

- **監督・計画・設計（Gemini Neon）**: 要件整理、計画・設計書の作成、委譲、成果物の確認、ユーザーへの報告、コミット・push の判断を行う。
- **実装・編集（Claude Opus）**: 計画監査で GO を得た計画に基づいて実装・編集・テストを行う。
- **監査（Codex）**: 計画・設計書と実装結果を独立して監査し、`VERDICT: GO` または `VERDICT: REVISE` を判定する。commit / push 前の Ponytail 5.4.0 レビューも行う。

### 適用範囲

Gemini Neon が単独で行ってよいのは次の作業だけとし、編集とローカル検証までに限る。

- 調査と質問への回答。
- リポジトリ内のファイルや既存の成果物を変更しない読み取り・検証コマンド（`npm test`、`node --check`、`git status`、`git diff`、公式への通常確認で `--dry` と `--limit` を両方付けた実行）。`--limit` だけの実行や `npm run stats:build-web-summary` のように、リポジトリ内のファイルを保存・上書きするコマンドは含まない。
- コード・設定（`.mjs` / `tests/` / `.github/` / `package.json`）に触れない軽微なドキュメント修正（誤字脱字、リンク修正、小規模な表現調整）。

上記以外の変更はすべて 3AI フローで行う。コード・テスト・ワークフロー・`package.json` の変更と、設計・仕様・運用ルールの変更を伴うドキュメント改訂を含む。3AI フローでは、Gemini Neon は原則として対象ファイルを直接編集してはならない。T3 Code の標準挙動より本ルールを優先する。

3AI フローか単独作業かを問わず、`git commit` / `git push` の前には「検証・コミット・プッシュ手順」4 項（Codex による Ponytail 5.4.0 レビューと `VERDICT: GO`）を必ず満たす。

### 親スレッド開始時の確認

3AI フロー対象の変更に着手するとき、親スレッドが Gemini Neon 以外で起動されていたら実装に入らない。ユーザーへ報告し、Gemini Neon のスレッドへ切り替えるか、明示的な変更指示を受ける。

### 委譲と停止条件

- 親（Gemini Neon）は初回の委譲前に `orchestrator_capabilities` で利用可能なプロバイダとモデルを確認する。`delegate_task` では `role` だけでなく `target`（プロバイダとモデル、必要なオプション）を明示する。モデル ID は本書に書かず、毎回確認する。
- 子タスクへの依頼には担当範囲・終了条件・所定の返答形式を明記する。
- 指定した AI / モデルを T3 Code 内で利用できない場合や、Codex から明示的な判定（`VERDICT: GO` / `VERDICT: REVISE`）が返らない場合は、黙って単独作業へ切り替えない。該当工程を停止し、理由をユーザーへ報告する。
- `delegate_task` 自体がない環境（T3 Code 外の単独 CLI 等）では、その旨と未実施の工程をユーザーへ明示したうえで既存手順に従う。commit / push 前の必須ゲートを満たせない場合は Git 操作を止める。

### 標準フロー（3AI フロー対象）

以下の「監査合格」は、Codex が明示的に `VERDICT: GO` を返し、`Blocker` と `High` がともに 0 件であることを指す。

1. **計画・設計**: Gemini Neon が目的・対象ファイル・変更方針・検証方法を含む計画を作成する。
2. **計画監査（必須）**: Codex へ `delegate_task`（`role: "review"`、`target` で Codex を指定）で依頼する。Codex は冒頭に `VERDICT: GO` または `VERDICT: REVISE` を書き、重要度別（`Blocker / High / Medium / Low`）の指摘を返す。
3. **修正と再監査**: 監査合格まで実装へ進まない。不合格なら Gemini Neon が計画を修正し、原則として新しい `delegate_task` に元計画・前回指摘・修正点を添えて再監査を依頼する。3 往復で収束しなければユーザーへ相談する。
4. **実装**: 確定計画を Claude Opus へ `delegate_task`（`role: "implementation"`、`target` で Claude Opus を指定）で渡し、実装と検証を任せる。
5. **結果確認と最終監査（必須）**: Gemini Neon が差分とテスト結果を確認し、すべての変更について Codex へ最終監査（`target` で Codex を指定）を依頼する。最終差分の監査合格を、完了と次工程の条件とする。不合格なら Gemini Neon が修正方針を整理して Claude Opus へ再実装を委譲し、再確認と再監査を行う（計画監査と同じく上限 3 往復）。
6. **報告とコミット・push**: 完了報告には「計画監査 / 実装 / 結果確認 / 最終監査」それぞれの結果と未検証事項を明記する。コミット・push はユーザーの指示がある場合のみ、「検証・コミット・プッシュ手順」をすべて満たしてから実行する。

### 子タスクとして呼ばれたとき

`delegate_task` で実装（Claude Opus）または監査（Codex）として起動されたら、割り当てられた担当範囲と終了条件だけを完遂して結果を返す。親フローの起動、別エージェントへの再委譲、親の次工程待ちは行わない。

## 検証・コミット・プッシュ手順

1. 変更に応じて `node --check <変更した .mjs>`、`npm test`、`git diff --check` を実行する。
2. 今回の作業に関係するファイルだけを明示してステージし、不要ファイルや未検証の収集データを混ぜない。
3. コミット・プッシュはユーザーの指示があるときに行い、無断で履歴改変や強制 push をしない。
4. コミット・プッシュ前レビュー：3AI フロー対象か単独作業（軽微な変更）かを問わず、次を commit / push 前の必須ゲートとする。
   - Codex が Ponytail 5.4.0 の `$ponytail:ponytail-review` で最終監査・レビューを行い、明示的な `VERDICT: GO` を返し、`Blocker` と `High` がともに 0 件であること。
   - `git commit` 前はステージ済みの差分を、`git push` 前は送信するコミットの差分と関連コードを、それぞれ対象にする。
   - 対象（ステージ済みの差分・送信するコミット）が変わったら、必ず再判定を受ける。
   - Codex による Ponytail 5.4.0 レビューまたは `VERDICT: GO` を得られない場合は、自己レビューや代替手順で通さない。該当の `git commit` / `git push` を停止し、未完了の操作と理由を報告する。
