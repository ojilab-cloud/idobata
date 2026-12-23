# 署名付き Release と共通 CD

このリポジトリはアプリの検査と配布用 payload の生成・署名・Release への公開を担当する。本番の Wrangler 設定、account、bindings、認証設定、制御ファイルの合成と配備は基盤側の共通 CD（設定は非公開）が担当する。このリポジトリから本番へ配備する workflow / script はない。

## 配備時の受入れ条件

[資格台帳](security.md) と [MCP 移行手順](../interfaces/mcp.md#mcp-認可の設定と移行) の確認条件を満たしてから配備する。CI 成功、Release の生成、署名検証の成功だけを本番受入れ完了の証拠にしない。個別環境の稼働・受入れ記録は非公開の運用台帳で管理する。

## CI と署名権限

`.github/workflows/ci.yml` の workflow 名は `CI`、job は `test`、runner は GitHub-hosted の `ubuntu-24.04` とする。PR、merge group、main push で型検査、lint、単体・D1 integration テスト、payload 拒否テスト、実ビルドと archive 検査を行う。CI の権限は `contents: read` のみで、本番資格、OIDC、attestation 作成権限は持たない。

main push では `.github/workflows/release.yml` も起動する。同じ source SHA に対して CI と同じ検査を行った後、固定した reusable builder、検証、公開の順に実行する。すべて GitHub-hosted の `ubuntu-24.04` で動かす。

builder の build ジョブは `contents: read` のみで、依存関係を `--frozen-lockfile --ignore-scripts` で導入する。環境ファイルを名前で拒否し、ビルド時の環境変数を PATH、HOME、CI、LC_ALL、TZ に限定する。別 VM の attest ジョブだけが `id-token: write` と `attestations: write` を持つ。このジョブは checkout や payload の実行・展開をせず、受け取った通常ファイル一件のサイズと SHA-256 を検査して署名する。

verify ジョブは `contents: read` で来歴と履歴を検査する。publish ジョブは `contents: write` で Release を公開するが、checkout や payload の実行・展開は行わない。各境界は `pnpm test:release` のオフライン試験で検査する。実際の GitHub・Sigstore 上での証明書と公開処理は、初回公開時に別途確認する。

## 配布物の契約

配布元は GitHub Release `sha-<source SHA 先頭 12 桁>` とし、asset は `release.tar` と `release.tar.sigstore.json` の二つだけとする。Actions artifact はジョブ間の一時転送に限り、配布元にはしない。tag は source の完全 SHA を指す軽量 tag とし、既存の tag と asset を workflow から上書きしない。

`release.tar` は最大 128 MiB（134217728 bytes）の無圧縮 POSIX ustar で、次の相対パスの通常ファイルと親ディレクトリだけを含む。`release.tar.sigstore.json` はこの tar の署名・来歴を検証するための Sigstore bundle である。

```text
dist/idobata/index.js
dist/client/<static assets>
migrations/NNNN_<name>.sql
```

静的資産には `dist/client/static/third-party-licenses.txt` を含む。

`NNNN` は 4 桁の数字、`<name>` は英数字と underscore とする。Worker の追加 chunk や sourcemap、別の dist root、migration 以外のファイルが出現した場合は配布を止める。ビルド方式を変える場合は、この契約と共通 CD の検査を先に確認する。

## 利用者による署名と来歴の検証

検証する source SHA と signer SHA は、asset や bundle の申告から選ばず、レビュー済みの履歴と信頼するポリシーから独立に決める。最初の signer は親なし root A `00bcfba91a54d668fd2234d31e9b3b47bc08df08` である。A には release workflow がなく、A 自体には署名付き Release を作らない。最初の署名対象は A の子 B である。

以下は Bash、curl、jq、GitHub CLI の `gh attestation verify` を使用する。二つの Bash ブロックはそれぞれ別のスクリプトとして保存し、信頼する checkout のルートから `bash <保存したスクリプト>` で実行する。`set -euo pipefail` は失敗時に実行中のシェルを終了させるため、対話シェルへ直接貼り付けない。最初のスクリプト内の `cd` は呼出元の作業ディレクトリを変えない。

各スクリプトの `SOURCE_SHA` を、配布したい同一のレビュー済みコミットの 40 桁 SHA に置き換える。スクリプト間では変数を引き継がない。初回公開が実証済みであることや、その Release が存在することをこの例で保証するものではない。

```bash
set -euo pipefail
SOURCE_SHA='<レビュー済みの source の完全 SHA>'
SIGNER_SHA='00bcfba91a54d668fd2234d31e9b3b47bc08df08'
[[ "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ ]]
TAG="sha-${SOURCE_SHA:0:12}"

# 既存ファイルのない作業ディレクトリで、公開 asset を匿名取得する。
mkdir verified-release
cd verified-release
curl --fail --silent --show-error \
  "https://api.github.com/repos/ojilab-cloud/idobata/git/ref/tags/$TAG" \
  | jq -e --arg sha "$SOURCE_SHA" '.object.type == "commit" and .object.sha == $sha'
for name in release.tar release.tar.sigstore.json; do
  curl --fail --location --silent --show-error \
    "https://github.com/ojilab-cloud/idobata/releases/download/$TAG/$name" \
    --output "$name"
done

gh attestation verify release.tar \
  --bundle release.tar.sigstore.json \
  --repo ojilab-cloud/idobata \
  --signer-workflow ojilab-cloud/idobata/.github/workflows/idobata-build.yml \
  --signer-digest "$SIGNER_SHA" \
  --source-ref refs/heads/main \
  --source-digest "$SOURCE_SHA" \
  --predicate-type https://slsa.dev/provenance/v1 \
  --deny-self-hosted-runners \
  --cert-oidc-issuer https://token.actions.githubusercontent.com \
  --format json > verified-attestation.json

# gh が成功した出力に対し、名前だけでは区別できない repository の ID も照合する。
jq -e 'any(.[]; .verificationResult.signature.certificate |
  .sourceRepositoryIdentifier == "1508785518" and
  .sourceRepositoryOwnerIdentifier == "322163411" and
  .sourceRepositoryVisibilityAtSigning == "public" and
  .runnerEnvironment == "github-hosted")' verified-attestation.json
```

このスクリプトは候補リポジトリのスクリプトを使わず、GitHub CLI で署名と指定した identity を検証した後、成功した出力を `jq -e` で照合する。ID、公開状態、runner のいずれかが異なる場合や、該当する証明書がない場合は失敗する。ID 固定は、名前が同じでも別の repository を受け入れないための検査である。

下表の全項目を照合する場合は、続く信頼する checkout の verifier を実行する。GitHub CLI と jq の検査だけで、この verifier の predicate を含む全検査を実行したことにはならない。

| 照合項目 | 期待値 |
| --- | --- |
| repository / ID | `ojilab-cloud/idobata` / `1508785518` |
| owner ID | `322163411` |
| source ref / trigger / visibility | `refs/heads/main` / `push` / `public` |
| source digest / build config digest | `SOURCE_SHA` |
| build config | `ojilab-cloud/idobata/.github/workflows/release.yml@refs/heads/main` |
| signer workflow / digest | `ojilab-cloud/idobata/.github/workflows/idobata-build.yml` / `SIGNER_SHA` |
| issuer / runner | `https://token.actions.githubusercontent.com` / `github-hosted` |
| subject | `release.tar` 一件、その SHA-256 と実ファイルが一致 |
| statement / predicate / build type | in-toto v1 / SLSA provenance v1 / GitHub Actions workflow v1 |
| predicate 内の workflow | repository、ref、path が上記と一致し、未知のキーがない |
| builder / invocation | builder ID が signer URI と一致し、invocation ID が同じ repository の run・attempt URI と一致 |

この追加照合は、信頼できる checkout の `scripts/release/verify-release.mjs` に期待値を明示して実行する。取得した tar の中のコードや未検証のコミットのスクリプトは実行しない。次のコマンドは信頼する checkout のルートから実行し、`SOURCE_SHA` は先ほどと同じ値を指定する。両 asset がその直下の `verified-release/` にある場合の例を示す。

```bash
set -euo pipefail
SOURCE_SHA='<レビュー済みの source の完全 SHA>'
SIGNER_SHA='00bcfba91a54d668fd2234d31e9b3b47bc08df08'
[[ "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ ]]

node scripts/release/verify-release.mjs verified-release/release.tar \
  --repo ojilab-cloud/idobata \
  --signer-workflow ojilab-cloud/idobata/.github/workflows/idobata-build.yml \
  --signer-digest "$SIGNER_SHA" \
  --source-ref refs/heads/main \
  --source-digest "$SOURCE_SHA" \
  --predicate-type https://slsa.dev/provenance/v1 \
  --repository-id 1508785518 \
  --owner-id 322163411 \
  --build-config-path .github/workflows/release.yml \
  --build-trigger push \
  --bundle verified-release/release.tar.sigstore.json

# 署名・全 identity の検証が成功してから payload の構造を検査する。
node scripts/release/archive.mjs check verified-release/release.tar
```

`--repo`、`--signer-workflow`、`--signer-digest`、`--source-ref`、`--source-digest`、`--predicate-type` は公式 `gh attestation verify` と同じ指定である。repository ID、owner ID、公開状態、trigger、履歴などの追加照合は、このプロジェクトが従来から採用している検査であり、SLSA の必須要件や GitHub CLI の既定検査そのものではない。期待値の取得方法を変更するものではなく、asset や bundle の自己申告から値を採用しない。

`verify-release.mjs` は成功した `gh attestation verify` の出力だけを照合に使い、repository ID `1508785518` と owner ID `322163411` の不一致も拒否する。tar の改変、別 signer、別 source、別 ref、別 repository、bundle の欠落、署名検証の失敗は受け入れない。archive 検査は署名検証の代わりにはならず、署名検証も配備設定の安全性を保証するものではない。

## 公開履歴と builder の更新

公開前の verify ジョブは full-history checkout で `check-history.mjs` を実行し、signer が親なしで source の祖先であることを要求する。shallow checkout を親なし root と誤認しないよう、履歴が浅い場合は拒否する。

現在の検査は初回 signer A だけを許可するためのもので、親を持つ更新版 builder の SHA は拒否する。builder を更新するときは、先に builder の変更を main に入れ、次の変更で caller の pin と検証呼出しの signer 指定を更新する。その pin 更新前に履歴検査を「最初の許可 signer は親なしの A、以降の signer は A の子孫かつ source の祖先」に対応させ、無関係な履歴を拒否する負例試験も追加する。現行の親なし検査を単に削除して更新を通す運用にはしない。

公開処理の再実行では、同じ tag と tar に対する検証済みの既存 bundle を保持する。完全な draft は同じ内容なら再開できるが、部分 draft や内容の不一致は失敗する。エラーが draft の削除を案内した場合は、その draft だけを削除し、tag を残して同じ run を再実行する。tag の衝突、重複 draft、公開済み asset の不整合は、上書きせず原因を調べる。

## SLSA Build L3 に関する自己評価の範囲

この構成は SLSA v1.2 Build L3 の要件を意識した設計であり、第三者による認証ではない。GitHub-hosted VM 間の隔離、GitHub の OIDC claim、GitHub Actions の attestation と公開 Sigstore、利用者による独立した signer 固定を信頼の前提とする。

| 観点 | 実装上の対応と確認の範囲 |
| --- | --- |
| builder の識別 | 完全 SHA 固定の reusable workflow と証明書 identity を照合する。 |
| ビルドと署名の分離 | build に OIDC 権限を与えず、別ジョブで opaque な tar の digest に署名する。 |
| caller と source の拘束 | repository ID、main push、caller workflow と履歴を検査する。 |
| 来歴と配布物の結合 | 署名・全 identity・subject digest の検証後、配布 asset を再取得して digest を照合する。 |
| ローカル検証 | オフライン負例で境界と失敗時の動作を検査する。実証明書、実 runner、Release API の動作を実証したことは意味しない。 |

初回公開時には実 run のジョブ権限、証明書の全 identity、独立した `gh` 検証、asset の匿名取得、Attestations API との statement 一致、Rekor の記録を確認して、その証拠を別途記録する。確認前に「L3 の実証が完了した」とは扱わない。

## ローカルでの payload 検査

Node は `.node-version`、pnpm は `packageManager` に合わせる。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test:release
pnpm test:unit
pnpm test:d1
pnpm build
pnpm release:pack
pnpm release:check
tar -tf release.tar
```

`pnpm build` は Vite が静的資産をコピーする前に `public/` 全体の型を検査し、symlink、hard link、特殊ファイルを拒否する。pack 時にも同じ source 検査を行うため、Vite が link を通常ファイルに変換した場合も、その source を残したまま配布できない。

`release:pack` は既存の出力を上書きしない。再生成するときは前回の `release.tar` を削除する。`release:check` は展開や配備を行わず、archive 全体の構造を検査する。

生成された `dist/idobata/wrangler.json`、`dist/.wrangler`、静的資産ツリーの `.assetsignore`、`_headers`、`_redirects` は明示的に除外する。その他の想定外の build path、dotfile、symlink、hard link、特殊ファイルは拒否する。除外対象の中の link や特殊ファイルも拒否し、黙って無視しない。archive 側でも path traversal、重複、制御ファイル、PAX/GNU 拡張、不正 checksum、欠落した親ディレクトリ、不正な終端、128 MiB 超過を拒否する。時刻と所有者を固定し、同じ payload から同じ archive を生成する。mode は通常ファイルを `0644`、ディレクトリを `0755` に限定する。

`wrangler.jsonc` はローカル専用で、KV / D1 はゼロ値の placeholder ID、Queue はローカル名、MCP は loopback origin を使用する。ローカル秘密情報は `.dev.vars` に置く。ただし配布用 builder は `.dev.vars` と `.env*` を名前で拒否するため、環境ファイルのない clean checkout で配布用ビルドを行う。この設定と `.wrangler` は payload に含めない。本番の資格取得、binding ID、認証 vars / secrets、assets 制御ファイル、D1 migration と Worker 配備の順序、rollback の判断は共通 CD 側で管理する。アプリの認証規則、24 時間上限、refresh 禁止は変更しない。
