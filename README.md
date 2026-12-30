# claude-code-duet

FreeStyleリブレの血糖値を1時間ごとにCloudflareへためて、Claudeから読めるようにする自分専用の仕組みです。

```
リブレのアプリ → リブレLinkUp → このWorker(1時間ごと・D1に保存) → Claude Code / claude.ai
```

## 知っておくこと

- リブレLinkUpの**非公式API**を使います。Abbottの仕様変更で止まったり、アクセスを制限されたりすることがあります。403などを返されたら6時間休みます。
- 1回の取得で約12時間ぶん(15分刻み)が入ります。使い始める前のデータは入りません。
- 値は読み取り専用です。診断や薬の量の判断には使わないでください。
- **このリポジトリは公開です。** パスワードや鍵はCloudflareのシークレットに、血糖値はD1に入れ、どちらもここには置かないでください。

## 準備

1. **リブレLinkUpの専用アカウントを作る**
   「リブレLinkUp」アプリを入れ、リブレ本体とは**別のメールアドレスとパスワード**で登録します。
   リブレのアプリで メニュー →「アプリ連携済み」→「リブレLinkUp」からそのメールを招待し、LinkUp側で承認して、値が見えることを確かめます。
2. **Cloudflareにつなぐ**
   Workers & Pages → Create → GitHubのこのリポジトリを選びます。プロジェクト名は `libre-log`(`wrangler.jsonc` の `name` と同じ)にします。デプロイコマンドは `npx wrangler deploy` のままで、データベースも自動で作られます。
3. **シークレットを3つ入れる**
   作ったWorkerの Settings → Variables and Secrets で、種類を **Secret** にして追加します。

   | 名前 | 中身 |
   |---|---|
   | `LIBRE_EMAIL` | 手順1のLinkUp専用メール |
   | `LIBRE_PASSWORD` | 手順1のLinkUp専用パスワード |
   | `MCP_KEY` | 自分で決める長いパスワード(20文字以上、空白なし) |

4. **Claudeにつなぐ**
   https://claude.ai/customize/connectors → Add → Add custom connector
   - URL: `https://libre-log.<自分のサブドメイン>.workers.dev/mcp`
   - 認証: **API key** を選び、`MCP_KEY` と同じ値を入れ、送り方は **Authorization: Bearer**

Claudeに「いまの血糖値は?」と聞いて、アプリと同じ値が返れば完了です。

## やめるとき

リブレのアプリでLinkUpの招待を消すと、その時点で新しい値は届かなくなります。ためた値を消すには、CloudflareでD1の `libre-log` とWorkerを削除します。

## 開発

`npm install` のあと `npm test`。LinkUpの模擬サーバーを相手に、本物のWorkers実行環境とD1で動かします。
