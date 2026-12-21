# Chrome Web Store 公開・審査申請ガイド（楽天版 v1.3.0 最新版）

- **Chrome Web Store URL**: `https://chromewebstore.google.com/detail/jngiplcihhpbmdhkjkhfkcjahlagflan`
- **公式サイト（LP）URL**: `https://fk7ryu.github.io/rakuten-invoice-pro-jp/`
- **プライバシーポリシーURL**: `https://fk7ryu.github.io/rakuten-invoice-pro-jp/privacy.html`

---

## 1. ストア掲載用テキスト（Chrome Web Store「ストアの掲載情報」コピペ用）

### 詳細説明（v1.2.0 結合PDF・ZIP・楽天ブックス・出力条件明記版）
```text
確定申告や月次経理、経費精算で毎回楽天市場の購入履歴から注文詳細を1つずつ開いて領収書を発行・PDF保存・リネームする作業をワンクリックで自動化します。
通常の楽天市場ショップだけでなく、楽天ブックスの領収書一括取得にも対応しています。

【主な機能】
■ 楽天公式領収書PDF・適格請求書（インボイス）の一括保存（個別PDF / 1つの結合PDF / ZIP）
・指定したページ数や期間（開始日〜終了日）の注文をスキャンし、チェックした注文だけをまとめて保存します。
・宛名入力が必要な未発行の注文も、設定した宛名を自動入力して「発行する」を実行します（楽天ブックスの領収書発行にも対応）。
・保存形式は「個別PDF」「1つのPDFファイルに結合して保存（1ページ目に対象期間・合計金額・明細一覧の表紙サマリー表を自動追加可能）」「1つのZIPファイルにまとめて保存」の3種類から選べます。

■ 会計ソフト別CSVの同時出力（Proプラン）
・標準一覧（Excel確認用）に加え、「freee会計」「マネーフォワード クラウド会計」「弥生会計」のインポート形式に合わせたUTF-8（BOM付き）CSVを出力します。Windows / MacのExcelでも文字化けせずそのまま開けます。

■ ファイル名の自動リネーム＆月別フォルダ分け（電子帳簿保存法の整理に便利）
・「20261201_5100円_Rakuten_注文番号.pdf」のように日付・金額・注文番号・商品名を含めたファイル名へ自動整形します。
・プリセットから1クリックで「年/月別フォルダ分け」や「freee・マネーフォワード向け命名形式」に切り替え可能です。

■ 取得済み注文のスキップ＆検索フィルタ・合計金額表示
・一度保存した注文番号を記録し、毎月の経理作業での重複ダウンロードを防ぎます。
・スキャン結果から商品名・注文番号で絞り込み検索ができ、選択中の件数と合計金額をリアルタイムで確認できます。

【領収書PDFが出力される条件】
楽天市場の「購入履歴 ＞ 注文詳細」画面に『発行する（領収書を発行する）』ボタンが表示されている注文が対象です。
・取得可能：商品の発送が完了し、お支払いが確定している注文（クレジットカード決済など購入履歴からの発行に対応した決済）
・対象外（楽天市場の仕様により発行ボタンが表示されないもの）：発送前・決済確定前の注文、代金引換・コンビニ払い・後払い決済（受領証が領収書となるもの）、ふるさと納税、一部非対応ショップ

【料金プラン】
・無料プラン：月10件まで個別PDF・結合PDF・ZIP一括保存が可能（毎月自動リセット）
・Proプラン：個別PDF・結合PDF・ZIP一括保存が無制限 ＋ 会計ソフト別CSV出力（freee / マネーフォワード / 弥生会計 / 標準一覧）

【プライバシーとセキュリティ】
・購入履歴や領収書データはすべてお使いのChromeブラウザ内（ローカル環境）のみで処理され、外部サーバーへ送信・保存されることは一切ありません。

【姉妹ツール】
・Amazon.co.jp対応の「Amazon領収書一括ダウンローダー」も公開中です。
https://chromewebstore.google.com/detail/olhecjhlhnjdpdbfieddmcckhnlkliia
```

---

## 2. 審査フォーム用回答テンプレート（権限・単一目的）

### Single purpose description（単一目的の説明）
> Batch-collects order receipts and invoices from Rakuten (order.my.rakuten.co.jp and books.rakuten.co.jp) purchase history pages, saves them as individual PDFs, a single merged PDF, or a ZIP archive with customizable filenames, and optionally exports a bookkeeping CSV.

### Permission justifications（各権限の理由）
- **`downloads`**
  - Used to save downloaded/generated receipt PDF files, merged PDFs, ZIP archives, and summary CSV files directly into the user's Downloads folder with formatted filenames.
- **`storage`**
  - Used to persist user preferences (recipient name, output mode, filename template, date filters), downloaded order IDs to prevent duplicates, and monthly free-tier usage count locally.
- **`tabs`**
  - Used to open order detail and receipt pages sequentially in a background tab so receipts can be issued and exported as PDFs, and to run an internal extension helper tab for large Blob downloads.
- **`debugger`**
  - Used solely to automate issuing receipts and invoke `Page.printToPDF` / intercept PDF responses on the temporary background order tab without triggering interactive print dialogs. The debugger is detached immediately after processing and never inspects or transmits user browsing data.
- **`notifications`**
  - Used to notify the user when a batch PDF download job completes or encounters an error.
- **`host_permissions` (`https://order.my.rakuten.co.jp/*`, `https://*.rakuten.co.jp/*`)**
  - Required to read order metadata (date, order ID, price, detail URL) from Rakuten purchase history pages and fetch/issue receipt PDFs using the user's authenticated session.
