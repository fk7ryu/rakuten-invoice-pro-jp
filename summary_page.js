/**
 * 結合PDFの先頭（1ページ目〜）に挿入する「表紙・合計サマリー表」のHTMLを生成する共通ヘルパー
 * Chrome の Page.printToPDF でレンダリングするため、日本語フォント崩れゼロ・自動改ページ対応。
 */

function escapeSummaryHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSummaryDate(item) {
  if (item.dateIso) return item.dateIso.replace(/-/g, '/');
  if (item.date && /^\d{8}$/.test(item.date)) {
    return `${item.date.slice(0, 4)}/${item.date.slice(4, 6)}/${item.date.slice(6, 8)}`;
  }
  return item.date || '-';
}

function formatSummaryToday(todayStr) {
  if (todayStr && /^\d{8}$/.test(todayStr)) {
    return `${todayStr.slice(0, 4)}/${todayStr.slice(4, 6)}/${todayStr.slice(6, 8)}`;
  }
  const now = new Date();
  return `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`;
}

function parseSummaryPrice(item) {
  const num = Number(String(item.priceNum || '0').replace(/[^\d.-]/g, ''));
  return Number.isFinite(num) ? num : 0;
}

/**
 * 表紙・合計サマリーHTMLを生成
 * @param {Object} params
 * @param {Array} params.items - 保存完了した注文アイテム一覧
 * @param {string} params.vendorName - 例: 'Amazon.co.jp' / '楽天市場'
 * @param {string} params.toolName - 例: 'Amazon領収書一括ダウンローダー'
 * @param {string} params.accentColor - 例: '#FF9900' / '#BF0000'
 * @param {string} params.todayStr - YYYYMMDD
 * @param {string} [params.receiptName] - 宛名（任意）
 * @param {Array<string>} [params.unmergedOrderIds] - 保護付き等で個別保存になった注文番号一覧
 */
function buildSummaryCoverHtml({
  items = [],
  vendorName = '',
  toolName = '',
  accentColor = '#FF9900',
  todayStr = '',
  receiptName = '',
  unmergedOrderIds = []
}) {
  const safeItems = Array.isArray(items) ? items : [];
  const unmergedSet = new Set(unmergedOrderIds || []);

  // 対象期間と合計金額を集計
  const validDates = safeItems
    .map((it) => formatSummaryDate(it))
    .filter((d) => /^\d{4}\/\d{2}\/\d{2}$/.test(d))
    .sort();
  const periodText =
    validDates.length === 0
      ? '-'
      : validDates[0] === validDates[validDates.length - 1]
        ? validDates[0]
        : `${validDates[0]} 〜 ${validDates[validDates.length - 1]}`;

  const totalAmount = safeItems.reduce((sum, it) => sum + parseSummaryPrice(it), 0);
  const createdDate = formatSummaryToday(todayStr);

  const rowsHtml = safeItems
    .map((it, idx) => {
      const dateText = escapeSummaryHtml(formatSummaryDate(it));
      const orderId = escapeSummaryHtml(it.orderId || '-');
      const titleRaw = String(it.title || '（商品名なし）').trim();
      const titleText = escapeSummaryHtml(titleRaw.length > 52 ? `${titleRaw.slice(0, 52)}…` : titleRaw);
      const pdfType = escapeSummaryHtml(it.pdfType || '領収書PDF');
      const isSeparate = unmergedSet.has(it.orderId);
      const badgeHtml = isSeparate
        ? `<span class="sep-badge">別ファイル保存</span>`
        : '';
      const priceText = `¥${parseSummaryPrice(it).toLocaleString('ja-JP')}`;
      return `
        <tr>
          <td class="col-no">${idx + 1}</td>
          <td class="col-date">${dateText}</td>
          <td class="col-id">${orderId}</td>
          <td class="col-title">${titleText}${badgeHtml}</td>
          <td class="col-type">${pdfType}</td>
          <td class="col-price">${priceText}</td>
        </tr>`;
    })
    .join('\n');

  const unmergedNoteHtml =
    unmergedSet.size > 0
      ? `<div class="note-box">
          <strong>ご注意：</strong>「別ファイル保存」と記載された ${unmergedSet.size} 件は、発行元の編集保護（暗号化）により結合PDFへ含められなかったため、欠落防止として同じフォルダへ個別PDFで保存されています。
        </div>`
      : '';

  const receiptNameHtml = receiptName
    ? `<div class="meta-line">宛名：<strong>${escapeSummaryHtml(receiptName)}</strong></div>`
    : '';

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <style>
    @page {
      size: A4 portrait;
      margin: 12mm;
    }
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    body {
      margin: 0;
      font-family: "Yu Gothic UI", "Hiragino Sans", "Meiryo", "Noto Sans CJK JP", sans-serif;
      color: #1e293b;
      font-size: 9.5pt;
      line-height: 1.45;
      background: #ffffff;
    }
    .header {
      background: #0f172a;
      color: #ffffff;
      padding: 18px 22px;
      border-radius: 8px;
      border-left: 7px solid ${escapeSummaryHtml(accentColor)};
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-bottom: 14px;
    }
    .header h1 {
      margin: 0 0 4px 0;
      font-size: 16pt;
      font-weight: 700;
      letter-spacing: 0.02em;
    }
    .header .sub {
      font-size: 9.5pt;
      color: #cbd5e1;
    }
    .header-meta {
      text-align: right;
      font-size: 8.5pt;
      color: #cbd5e1;
      white-space: nowrap;
    }
    .header-meta .meta-line {
      margin-bottom: 2px;
    }
    .header-meta strong {
      color: #ffffff;
    }
    .kpi-grid {
      display: flex;
      gap: 10px;
      margin-bottom: 16px;
    }
    .kpi-card {
      flex: 1;
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      padding: 10px 14px;
    }
    .kpi-card.total {
      background: #fffbeb;
      border-color: ${escapeSummaryHtml(accentColor)};
    }
    .kpi-label {
      font-size: 8pt;
      color: #64748b;
      margin-bottom: 3px;
      font-weight: 600;
    }
    .kpi-value {
      font-size: 13pt;
      font-weight: 700;
      color: #0f172a;
    }
    .kpi-card.total .kpi-value {
      font-size: 15pt;
      color: #0f172a;
    }
    .section-title {
      font-size: 10pt;
      font-weight: 700;
      color: #0f172a;
      margin: 0 0 8px 0;
      padding-left: 8px;
      border-left: 3.5px solid ${escapeSummaryHtml(accentColor)};
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 8pt;
    }
    thead {
      display: table-header-group;
    }
    tr {
      page-break-inside: avoid;
    }
    th {
      background: #1e293b;
      color: #ffffff;
      padding: 6px 6px;
      text-align: left;
      font-weight: 600;
      border: 1px solid #1e293b;
    }
    th.col-no, th.col-date, th.col-type { text-align: center; }
    th.col-price { text-align: right; }
    td {
      padding: 5px 6px;
      border: 1px solid #e2e8f0;
      vertical-align: top;
      word-break: break-all;
    }
    tbody tr:nth-child(even) {
      background: #f8fafc;
    }
    .col-no { width: 5%; text-align: center; color: #64748b; }
    .col-date { width: 13%; text-align: center; white-space: nowrap; }
    .col-id { width: 20%; font-family: "Consolas", "Courier New", monospace; font-size: 7.4pt; white-space: nowrap; }
    .col-title { width: 38%; word-break: break-word; }
    .col-type { width: 11%; text-align: center; font-size: 7.3pt; color: #475569; white-space: nowrap; }
    .col-price { width: 13%; text-align: right; font-weight: 600; white-space: nowrap; }
    .sep-badge {
      display: inline-block;
      margin-left: 5px;
      padding: 1px 5px;
      font-size: 6.8pt;
      background: #fef3c7;
      color: #92400e;
      border: 1px solid #fcd34d;
      border-radius: 3px;
      font-weight: 700;
      vertical-align: middle;
    }
    .total-row td {
      background: #f1f5f9 !important;
      font-weight: 700;
      font-size: 9pt;
      border-top: 2px solid #0f172a;
      padding: 7px 6px;
    }
    .note-box {
      margin-top: 12px;
      padding: 8px 12px;
      background: #fffbeb;
      border: 1px solid #fcd34d;
      border-radius: 5px;
      font-size: 8pt;
      color: #92400e;
    }
    .footer {
      margin-top: 14px;
      padding-top: 8px;
      border-top: 1px solid #cbd5e1;
      display: flex;
      justify-content: space-between;
      font-size: 7.5pt;
      color: #64748b;
    }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>領収書・請求書 一括出力サマリー</h1>
      <div class="sub">${escapeSummaryHtml(vendorName)} ｜ 次ページ以降に各領収書PDFが収録されています</div>
    </div>
    <div class="header-meta">
      <div class="meta-line">作成日：<strong>${escapeSummaryHtml(createdDate)}</strong></div>
      ${receiptNameHtml}
    </div>
  </div>

  <div class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">対象期間</div>
      <div class="kpi-value" style="font-size: 11.5pt;">${escapeSummaryHtml(periodText)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">収録件数</div>
      <div class="kpi-value">${safeItems.length} 件</div>
    </div>
    <div class="kpi-card total">
      <div class="kpi-label">合計金額（税込参考値）</div>
      <div class="kpi-value">¥${totalAmount.toLocaleString('ja-JP')}</div>
    </div>
  </div>

  <h2 class="section-title">領収書一覧明細</h2>
  <table>
    <thead>
      <tr>
        <th class="col-no">#</th>
        <th class="col-date">注文日</th>
        <th class="col-id">注文番号</th>
        <th class="col-title">商品名</th>
        <th class="col-type">種別</th>
        <th class="col-price">金額</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
      <tr class="total-row">
        <td colspan="5" style="text-align: right;">合計（${safeItems.length}件）</td>
        <td class="col-price">¥${totalAmount.toLocaleString('ja-JP')}</td>
      </tr>
    </tbody>
  </table>

  ${unmergedNoteHtml}

  <div class="footer">
    <div>生成元：${escapeSummaryHtml(toolName)}</div>
    <div>※ 本表紙は注文履歴の表示情報をもとに自動集計した参考一覧です。</div>
  </div>
</body>
</html>`;
}
