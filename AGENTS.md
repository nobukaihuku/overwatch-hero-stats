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

## 検証・コミット・プッシュ手順

1. 変更に応じて `node --check <変更した .mjs>`、`npm test`、`git diff --check` を実行する。
2. 今回の作業に関係するファイルだけを明示してステージし、不要ファイルや未検証の収集データを混ぜない。
3. コミット・プッシュはユーザーの指示があるときに行い、無断で履歴改変や強制 push をしない。
4. コミット・プッシュ前レビュー：Ponytail 5.3.3 が利用可能な環境（Claude Code / Codex 等）では `$ponytail:ponytail-review` を実行し、利用不可の環境（Antigravity / Gemini 等）では `npm test` と自己点検（または独立監査）で代替して、完了報告に Ponytail 未実施の旨を明記する。
