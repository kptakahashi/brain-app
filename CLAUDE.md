# brain-app

Brain のスマホの画面(PWA)。ビルドの段は無く、リポジトリのファイルがそのまま配られる。

## 検査

```bash
npm ci
git config core.hooksPath .githooks   # 一度だけ。JS か package*.json を変えた commit で ESLint が走る
npm run lint                          # 完了と言う前に通す
```

- CI(.github/workflows/lint.yml)は push to main と PR で `npm run lint` と `npm audit --audit-level=high` を回す
- lint の狙いは XSS。GitHub のトークンを端末の localStorage に置いている(gh.js)ので、データから作る HTML は `esc()`(app.js)を通す
- lint の例外は `// eslint-disable-next-line 規則 -- 理由` を 1 行ずつ書く。足すのは、差し込む値が `esc()` 済みか数値・固定文字だと読んで確かめたときだけ(README「開発」)

## 公開のされ方

- main に入ったものが GitHub Pages(main の / root)でそのまま公開される。main に保護は無いので、変更は PR にし、diff を読んでからマージする。出典: Thinking#0008
- 端末では sw.js がファイルを抱えていて、画面のファイル(index.html 以外)はキャッシュ優先で返す。なので画面のファイルを変えたら sw.js の `VERSION` を 1 上げる。上げないと新しい Service Worker が入らず、変更が端末に届かない(sw.js 冒頭の注記と fetch の末尾)
- `?v=` は index.html の 4 か所(style.css・gh.js・drill.js・app.js)と sw.js の `FILES` の 4 か所を同じ数にする。sw.js は `?v=` まで含めて照合するので、ずれると電波の無いときに起動できない
- `VERSION` と `?v=` は別の番号(今は v86 と 73)。画面のファイルを変えたら両方を 1 上げる。Pages は `cache-control: max-age=600` を返すので、`?v=` が同じままだと新しい Service Worker がブラウザの手元の古いファイルを抱えることがある

## コードから読み取れない決めごと

- 取得に失敗したら(オフラインなど)前の表示や既定値のまま続ける。空の `catch {}` はその印(eslint.config.mjs の no-empty)
- package.json には開発用の道具だけを書く(package.json の description)。画面が使うものは同じオリジンのファイルだけ(CSP の `script-src 'self'`)
- データ(Vault・カード・音声・依頼)はこのリポジトリでなく Thinking(private)にあり、画面は api.github.com 経由で読み書きする(README「データはどこにあるか」、CSP の `connect-src`)
- 画面には、本人がすることだけを書く。何の機能か、どう使うかの説明は、見出しの横の「?」を押したときだけ出す (app.js の helpHead)。説明文は削りすぎるくらいに削り、要ると分かってから戻す
- 練習問題の問題文には、考えるのに要る数字と状況をすべて書く。本の事例を使うときも、事例の名前ではなく、数字と状況を書く
- 練習問題は、問題を解いて解説を読む流れにする。解説には、使う考え方、記号の定義、計算式、計算の理由、間違いやすい点、応用を書き、読み手が自分で答えを導けるようにする
- 判断の記録は Thinking にある。本文を写さず「出典: Thinking#NNNN」で参照する

## してはいけないこと

- index.html の CSP を緩めない。lint に次ぐ XSS への 2 枚目の壁で、トークンを抱えた画面を守っている(README「開発」、eslint.config.mjs 冒頭)
- Vault の中身、トークン、本人の生活や仕事の具体、Thinking の内部の詳細を、コード・commit・PR 本文・このファイルに書かない。このリポジトリは公開で、main に入れば Pages でも配られる
