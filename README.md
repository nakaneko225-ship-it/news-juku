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

---

# 英語ニュース（別アプリ・`docs/eigo/`）

ニュース塾とは別のアプリ。URL は `https://nakaneko225-ship-it.github.io/news-juku/eigo/`。
The Guardian の主要記事を1日5本選び、単語タップ（意味・発音・例文・派生語）、段落ごとの和訳、
記事ごとの小テスト、スワイプ式の単語カード、学習記録で英語を勉強する。

- サーバー側の処理はない。iPhoneのブラウザが Guardian（Content API）と Gemini に直接つなぐ。
- キー2つ（Guardian の developer key と Gemini のキー）はアプリの「設定」に貼り、iPhoneの中だけに保存される。このリポジトリには置かない。
- Guardian の記事本文はリポジトリに保存しない。iPhoneに24時間だけ置き、過ぎたら消して、開くときに取り直す。
- 記録・単語カードはiPhoneのブラウザ内（`eg.` で始まる保存名。ニュース塾の記録とは混ざらない）。
- `?demo=1` を付けて開くと、キーなしでサンプル記事のデモが動く。

### 英語ニュースの自動準備（アプリを開いていなくても和訳を作る）

- 上のワークフローの最後に `scripts/eigo.mjs` が動き、その日の記事5本と見出し・和訳・単語の意味・小テストを作る（日本時間7時台の回で作り、足りない分は次の回で埋める）。
- 結果はGuardianのキーで暗号化して `docs/eigo/data/today.json` に置き、Pagesにだけ載せる。リポジトリにはコミットしない（`.gitignore`）。翌日の分で置き換わる。
- 必要なシークレット: `GUARDIAN_API_KEY`（必須。アプリに入れたのと同じキー）、`EIGO_GEMINI_API_KEY`（任意。なければ `GEMINI_API_KEY` を使う）。
- この手順が失敗してもニュース塾の更新は止まらない（continue-on-error）。
- 軽量化: よく出る基本語（`docs/eigo/common.json`、wordfreq の英語上位約2000語）には短い意味を作らない。作った短い意味は `docs/eigo/dict.json`（単語と日本語の意味だけ、記事の本文は入らない）に保存して次の記事でも使い回す。アプリも同じものを取り込む。
- 文法・慣用表現・熟語: 小テストと同じ呼び出しで記事ごとに4〜8個選び、本文に下線、タップで解説、単語カードの「文法・表現」タブで復習。
