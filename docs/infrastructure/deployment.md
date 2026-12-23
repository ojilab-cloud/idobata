# 共通 CD 向け CI 成果物

このリポジトリはアプリの検査と配布用 payload の生成を担当する。本番の Wrangler 設定、account、bindings、認証設定、制御ファイルの合成と配備は基盤側の共通 CD（設定は非公開）が担当する。このリポジトリから本番へ配備する workflow / script はない。

## 配備時の受入れ条件

[資格台帳](security.md) と [MCP 移行手順](../interfaces/mcp.md#mcp-認可の設定と移行) の確認条件を満たしてから配備する。CI 成功や成果物の生成だけを受入れ完了の証拠にしない。個別環境の稼働・受入れ記録は非公開の運用台帳で管理する。

## CI と成果物の契約

`.github/workflows/ci.yml` の workflow 名は `CI`、job は `test`、runner は GitHub-hosted の `ubuntu-24.04` である。PR、merge group、main push で型検査、lint、単体・D1 integration テスト、payload 拒否テスト、実ビルドと archive 検査を行う。権限は `contents: read` のみで、本番資格と OIDC 権限は渡さない。

CI は `release.tar` の pack と check まで行い、artifact をアップロードしない。現時点では呼び出し元の `.github/workflows/release.yml` が存在しないため、署名付き配布は起動しない。再利用可能な builder `idobata-build.yml` は存在するが、main push の `release.yml` からの呼び出しだけを受け付ける。配布の有効化には、後続の変更で呼び出し元 workflow と配布手順を追加する必要がある。

配布用 payload は無圧縮の POSIX ustar `release.tar` 一つで、次の相対パスの通常ファイルと親ディレクトリだけを含む。

```text
dist/idobata/index.js
dist/client/<static assets>
migrations/NNNN_<name>.sql
```

静的資産には `dist/client/static/third-party-licenses.txt` を含む。

`NNNN` は 4 桁の数字、`<name>` は英数字と underscore とする。Worker の追加 chunk や sourcemap、別の dist root、migration 以外のファイルが出現した場合は配布を止める。ビルド方式を変える場合は、この契約と共通 CD の検査を先に確認する。

## ローカルでの検査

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

`wrangler.jsonc` はローカル専用で、KV / D1 はゼロ値の placeholder ID、Queue はローカル名、MCP は loopback origin を使用する。ローカル秘密情報は `.dev.vars` に置く。ただし Vite は `.dev.vars` が存在すると Worker の出力先にコピーするため、そのまま pack すると想定外のファイルとして拒否する。配布用ビルドは `.dev.vars` のない clean checkout で行うか、ローカルの `.dev.vars` を安全な場所に退避してから再ビルドする。この設定と `.wrangler` は payload に含めない。本番の資格取得、binding ID、認証 vars / secrets、assets 制御ファイル、D1 migration と Worker 配備の順序、rollback の判断は共通 CD 側で管理する。アプリの認証規則、24 時間上限、refresh 禁止は変更しない。
