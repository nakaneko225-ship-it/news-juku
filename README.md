# ニュース塾（自分用ニュース学習アプリ）

3時間おき（日本時間 7・10・13・16・19・22・1時ごろ）にニュースのRSSから記事を集め、
GoogleのGemini（無料枠）で要約・用語解説・小テストを作って、iPhoneで読めるWebアプリに表示する。
集めた記事は24時間たつと自動で消える。読んだ記録や用語帳、復習の予定はiPhoneのブラウザの中だけに保存される。

## しくみ

- `scripts/feeds.json` … ジャンルごとのRSSの一覧。1回に1ジャンルあたり何本作るか（`perGenrePerRun`）もここ。
- `scripts/collect.mjs` … 記事を集めてAIで解説を作り、`docs/data` に保存する。24時間たった記事を消す。
- `.github/workflows/collect.yml` … GitHub Actionsで3時間おきに上を動かし、`docs` をGitHub Pagesに公開する。
- `docs/index.html` … アプリの画面。

記事の本文は保存も公開もしない。見出し、AIが書いた要約と解説、元記事へのリンクだけを置く。
検索エンジンには載らないように設定してある（ただしURLを知っていれば誰でも開ける）。

## 初回の設定

1. Google AI Studio（https://aistudio.google.com/）でAPIキーを作る。クレジットカードの登録はしない。
   請求先を設定しない限り、無料枠を超えても料金は発生せず、その回の作成が止まるだけ。
2. このリポジトリの Settings → Secrets and variables → Actions → New repository secret で、
   名前 `GEMINI_API_KEY`、値にAPIキーを入れて保存する。
3. Settings → Pages の Source を「GitHub Actions」にする。
4. Actions → 「ニュースを集める」→ Run workflow で1回動かす。数分後に Pages のURLで記事が見られる。
5. iPhoneのSafariでそのURLを開き、共有ボタン →「ホーム画面に追加」。

## 調整

- 1回に作る本数: `scripts/feeds.json` の `perGenrePerRun`（初期値3。8ジャンルで最大24本/回、1日最大約170本）。
- 使うAIのモデル: リポジトリ変数 `GEMINI_MODEL`（未設定なら、使えるFlash-Liteの中で一番新しいものを自動で選ぶ）。
- 別のAIを使う: 変数 `AI_PROVIDER=openai`、`OPENAI_BASE_URL`、`OPENAI_MODEL`、シークレット `OPENAI_API_KEY`（Groq、Cloudflare、OpenRouterなどOpenAI互換のもの）。
- 無料枠の上限に達すると、その回はそこで止まり、次の回に続きを作る。
