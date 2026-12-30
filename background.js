importScripts('ExtPay.js', 'zip_builder.js', 'csv_formatter.js', 'pdf-lib.min.js', 'pdf_merger.js', 'summary_page.js');

// ExtensionPayで発行した楽天版の拡張機能ID（スラッグ）を設定してください
const EXTPAY_EXTENSION_ID = 'rakuten-invoice-pro-jp';
const FREE_MONTHLY_LIMIT = 10;

// 初回インストール時に使い方ガイドを自動で開く
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') });
  }
});

let isCancelled = false;
let isRunning = false;
let activeProgressTabId = null;
let lastRunStatus = null;
let activeAutoDownloadFilename = null;
const downloadIdFilenameMap = new Map();

// 楽天ページからの直接PDFダウンロードを指定ファイル名へ確実にリネーム
chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  const mappedName = downloadIdFilenameMap.get(downloadItem.id);
  if (mappedName) {
    downloadIdFilenameMap.delete(downloadItem.id);
    suggest({ filename: mappedName, conflictAction: 'uniquify' });
    return;
  }
  if (
    activeAutoDownloadFilename &&
    downloadItem.url &&
    !downloadItem.url.startsWith('data:') &&
    !downloadItem.url.startsWith('blob:chrome-extension:') &&
    (downloadItem.url.includes('rakuten.co.jp') || downloadItem.mime === 'application/pdf')
  ) {
    suggest({ filename: activeAutoDownloadFilename, conflictAction: 'uniquify' });
    return;
  }
  suggest();
});

const isExtPayConfigured = () =>
  EXTPAY_EXTENSION_ID && EXTPAY_EXTENSION_ID !== 'YOUR_RAKUTEN_EXTPAY_ID';

const extpay = isExtPayConfigured() ? ExtPay(EXTPAY_EXTENSION_ID) : null;
if (extpay) {
  extpay.startBackground();
}

// 現在の年月（YYYY-MM）を取得
function getCurrentMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

// ローカルタイムゾーンでの今日の日付（YYYYMMDD）を取得
function getLocalTodayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

// 月間利用回数を取得
async function getMonthlyUsage() {
  const currentMonth = getCurrentMonthKey();
  return new Promise((resolve) => {
    chrome.storage.local.get(['monthlyUsage'], (res) => {
      const usage = res.monthlyUsage;
      if (usage && usage.month === currentMonth) {
        resolve({ month: currentMonth, count: usage.count || 0 });
      } else {
        const fresh = { month: currentMonth, count: 0 };
        chrome.storage.local.set({ monthlyUsage: fresh }, () => resolve(fresh));
      }
    });
  });
}

// 月間利用回数を加算
async function incrementMonthlyUsage(addedCount) {
  if (!addedCount) return;
  const usage = await getMonthlyUsage();
  const updated = { month: usage.month, count: usage.count + addedCount };
  return new Promise((resolve) => {
    chrome.storage.local.set({ monthlyUsage: updated }, () => resolve(updated));
  });
}

// ローカル開発版（update_urlがない）か判定
const isUnpackedDev = () => !chrome.runtime.getManifest().update_url;

// 課金状態と無料枠残数を取得
async function getLicenseStatus() {
  let isPaid = false;
  const devMode = isUnpackedDev();

  if (devMode) {
    const devPro = await new Promise((resolve) => {
      chrome.storage.local.get(['devProMode'], (res) => {
        resolve(res.devProMode === undefined ? true : Boolean(res.devProMode));
      });
    });
    if (devPro) {
      isPaid = true;
    }
  }

  if (!isPaid && extpay) {
    try {
      const user = await extpay.getUser();
      isPaid = Boolean(user && user.paid);
    } catch (err) {
      console.warn('[ExtPay] ユーザー状態取得エラー:', err);
    }
  }

  const usage = await getMonthlyUsage();
  const remaining = isPaid ? Infinity : Math.max(0, FREE_MONTHLY_LIMIT - usage.count);

  return {
    isPaid,
    isConfigured: isExtPayConfigured(),
    isUnpackedDev: devMode,
    monthlyUsed: usage.count,
    monthlyLimit: FREE_MONTHLY_LIMIT,
    remaining: isPaid ? null : remaining
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'GET_LICENSE_STATUS') {
    getLicenseStatus().then((status) => sendResponse(status));
    return true;
  }

  if (message.action === 'OPEN_PAYMENT_PAGE') {
    if (extpay) {
      extpay.openPaymentPage();
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, reason: 'NOT_CONFIGURED' });
    }
    return false;
  }

  if (message.action === 'OPEN_LOGIN_PAGE') {
    if (extpay) {
      extpay.openLoginPage();
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, reason: 'NOT_CONFIGURED' });
    }
    return false;
  }

  if (message.action === 'TOGGLE_DEV_PRO') {
    if (!isUnpackedDev()) {
      sendResponse({ devProMode: false });
      return false;
    }
    chrome.storage.local.get(['devProMode'], (res) => {
      const current = res.devProMode === undefined ? true : Boolean(res.devProMode);
      const next = !current;
      chrome.storage.local.set({ devProMode: next }, () => {
        sendResponse({ devProMode: next });
      });
    });
    return true;
  }

  if (message.action === 'GET_RUN_STATUS') {
    if (isRunning && sender.tab && sender.tab.id) {
      activeProgressTabId = sender.tab.id;
    }
    sendResponse({ isRunning, status: lastRunStatus });
    return false;
  }

  if (message.action === 'START_DOWNLOAD') {
    const sourceTabId = sender.tab ? sender.tab.id : null;
    if (isRunning) {
      notifyProgress(
        sourceTabId,
        0,
        0,
        '別のタブでPDF保存を実行中です。完了または中止後にお試しください。',
        true,
        { __onlyThisTab: true }
      );
      return;
    }
    const { items, exportCsv, receiptName, csvFormat, zipOutput, mergePdfOutput, includeSummaryCover, debitAccount, creditAccount } = message.payload;
    processPdfQueue(items, exportCsv, sourceTabId, {
      receiptName: receiptName || '',
      csvFormat: csvFormat || 'standard',
      zipOutput: Boolean(zipOutput),
      mergePdfOutput: Boolean(mergePdfOutput),
      includeSummaryCover: includeSummaryCover !== false,
      debitAccount: String(debitAccount || '').trim() || '消耗品費',
      creditAccount: String(creditAccount || '').trim() || '未払金'
    });
  } else if (message.action === 'CANCEL_DOWNLOAD') {
    isCancelled = true;
  }
});

function notifyProgress(tabId, current, total, statusText, done = false, extra = {}) {
  const { __onlyThisTab, ...payloadExtra } = extra || {};
  if (!__onlyThisTab) {
    lastRunStatus = done ? null : { current, total, statusText };
  }
  const targetTabId = __onlyThisTab ? tabId : (activeProgressTabId || tabId);
  if (!targetTabId) return;
  chrome.tabs.sendMessage(targetTabId, {
    action: 'PROGRESS_UPDATE',
    current,
    total,
    statusText,
    done,
    ...payloadExtra
  }).catch(() => {});
}

function isRakutenLoginUrl(url) {
  if (!url) return false;
  return (
    url.includes('id.rakuten.co.jp') ||
    url.includes('login.account.rakuten.com')
  );
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('ページ読み込みがタイムアウトしました'));
    }, timeoutMs);

    function listener(updatedTabId, changeInfo, tab) {
      if (
        updatedTabId === tabId &&
        changeInfo.status === 'complete' &&
        tab &&
        tab.url &&
        tab.url !== 'about:blank'
      ) {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve(tab);
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Data URL の安全な上限閾値（Base64化後に Chrome の 2MiB Data URL 制限を超えない 1.2MB）
const SAFE_DATA_URL_MAX_BYTES = 1200 * 1024;

function downloadDataUrl(dataUrl, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url: dataUrl,
        filename,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(downloadId);
        }
      }
    );
  });
}

// 任意のサイズ（2MB超の大容量結合PDF・ZIP含む）の Uint8Array を安全にファイル保存
async function downloadBinaryBytes(inputBytes, mimeType, filename) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  if (bytes.byteLength <= SAFE_DATA_URL_MAX_BYTES) {
    const dataUrl = `data:${mimeType};base64,${arrayBufferToBase64(bytes)}`;
    return downloadDataUrl(dataUrl, filename);
  }

  // 1.2MB超の大容量データは拡張機能内ヘルパーページの Blob URL 経由で保存（2MB制限回避）
  const token = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const channel = new BroadcastChannel('invoice_blob_downloader');
  let helperTab = null;

  try {
    return await new Promise((resolve, reject) => {
      let payloadSent = false;
      const timer = setTimeout(() => {
        reject(new Error('大容量ファイルの保存処理がタイムアウトしました'));
      }, 120000);

      channel.onmessage = (event) => {
        const msg = event.data;
        if (!msg || msg.token !== token) return;
        if (msg.type === 'READY' && !payloadSent) {
          payloadSent = true;
          channel.postMessage({
            type: 'PAYLOAD',
            token,
            bytes,
            mimeType,
            filename
          });
        } else if (msg.type === 'RESULT') {
          clearTimeout(timer);
          if (msg.ok) {
            resolve(msg.downloadId);
          } else {
            reject(new Error(msg.error || '大容量ファイルの保存に失敗しました'));
          }
        }
      };

      chrome.tabs
        .create({
          url: chrome.runtime.getURL(`downloader.html?token=${encodeURIComponent(token)}`),
          active: false
        })
        .then((tab) => {
          helperTab = tab;
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  } finally {
    try {
      channel.close();
    } catch (_) {}
    if (helperTab && helperTab.id) {
      await chrome.tabs.remove(helperTab.id).catch(() => {});
    }
  }
}

function arrayBufferToBase64(input) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeUtf8BomBytes(text) {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
  const body = new TextEncoder().encode(text);
  const merged = new Uint8Array(bom.length + body.length);
  merged.set(bom, 0);
  merged.set(body, bom.length);
  return merged;
}

function encodeUtf8BomBase64(text) {
  return arrayBufferToBase64(encodeUtf8BomBytes(text).buffer);
}

async function recordDownloadedOrderIds(newIds) {
  if (!newIds.length) return null;
  return new Promise((resolve) => {
    chrome.storage.local.get(['downloadedOrderIds'], (res) => {
      const existing = Array.isArray(res.downloadedOrderIds) ? res.downloadedOrderIds : [];
      const merged = Array.from(new Set([...existing, ...newIds]));
      chrome.storage.local.set({ downloadedOrderIds: merged }, () => {
        resolve(merged.length);
      });
    });
  });
}

// 先頭バイトが %PDF- か判定
function isPdfBytes(bytes) {
  return (
    bytes &&
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

// バイト配列を保存（zipEntries指定時はメモリ格納）
async function savePdfBytes(bytes, filename, zipEntries = null, orderId = '') {
  if (zipEntries) {
    zipEntries.push({
      orderId,
      name: filename.replace(/^楽天領収書\//, ''),
      fullFilename: filename,
      data: bytes
    });
    return true;
  }
  await downloadBinaryBytes(bytes, 'application/pdf', filename);
  return true;
}

// まずURLが直接PDFを返すか確認し、PDFならそのまま保存（zipEntries指定時はZIP格納）
async function tryDownloadDirectPdf(url, filename, zipEntries = null) {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return false;
  }
  const res = await fetch(url, { credentials: 'include' });
  if (isRakutenLoginUrl(res.url)) {
    throw new Error('楽天会員のログインセッションが切れました。再ログインしてください。');
  }
  if (!res.ok) {
    return false;
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (!isPdfBytes(bytes) && !contentType.includes('pdf') && !contentType.includes('octet-stream')) {
    return false;
  }
  if (bytes.length < 100) {
    return false;
  }
  return savePdfBytes(bytes, filename, zipEntries);
}

// 開いているタブのコンテキスト内（Referer/Cookie維持）でPDFをfetchして保存
async function tryFetchPdfFromTab(targetTabId, fetchUrl, filename, zipEntries = null) {
  if (!fetchUrl) return false;
  try {
    const evalRes = await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Runtime.evaluate', {
      expression: `(async () => {
        try {
          const res = await fetch(${JSON.stringify(fetchUrl)}, { credentials: 'include' });
          if (!res.ok) return null;
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          if (bytes.length < 100) return null;
          const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (!isPdf && !ct.includes('pdf')) return null;
          let binary = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return btoa(binary);
        } catch (_) {
          return null;
        }
      })()`,
      awaitPromise: true,
      returnByValue: true
    });
    const base64 = evalRes && evalRes.result ? evalRes.result.value : null;
    if (!base64) return false;
    const bytes = base64ToUint8Array(base64);
    return savePdfBytes(bytes, filename, zipEntries);
  } catch (_) {
    return false;
  }
}

// タブを指定してPDF生成・保存（zipEntries指定時はZIP格納）
async function renderTabAsPdf(tabId, filename, zipEntries = null) {
  const pdfResult = await chrome.debugger.sendCommand({ tabId }, 'Page.printToPDF', {
    printBackground: true,
    preferCSSPageSize: true,
    paperWidth: 8.27,
    paperHeight: 11.69,
    marginTop: 0.4,
    marginBottom: 0.4,
    marginLeft: 0.4,
    marginRight: 0.4
  });
  const bytes = base64ToUint8Array(pdfResult.data);
  if (zipEntries) {
    zipEntries.push({
      name: filename.replace(/^楽天領収書\//, ''),
      fullFilename: filename,
      data: bytes
    });
    return;
  }
  await downloadBinaryBytes(bytes, 'application/pdf', filename);
}

// URLからハッシュ(#...)を除いた部分を比較用に取得
function stripUrlHash(url) {
  return String(url || '').split('#')[0];
}

// 注文詳細・購入履歴・配送状況・領収書発行入力画面など「領収書本体ではないHTMLページ」か判定
function isNonReceiptHtmlPage(url, title = '') {
  const u = String(url || '');
  const t = String(title || '');
  if (
    /\/order-detail\b|\/purchase-history\b|\/delivery\/status\b|\/receiptInput\b|[?&]act=detail\b/i.test(u)
  ) {
    return true;
  }
  if (/注文詳細|注文・配送状況|購入履歴/.test(t)) {
    return true;
  }
  return false;
}

// URLまたは表示済みタブからPDFを取得・生成（PDFビューア表示時のprintToPDFエラーを回避）
async function saveReceiptFromTab(targetTabId, targetUrl, filename, zipEntries = null, debuggerAlreadyAttached = false) {
  if (targetUrl && targetUrl !== 'about:blank') {
    const directSaved = await tryDownloadDirectPdf(targetUrl, filename, zipEntries).catch(() => false);
    if (directSaved) {
      return { ok: true, pdfType: '楽天公式PDF', url: targetUrl };
    }
  }

  let attachedHere = false;
  if (!debuggerAlreadyAttached) {
    try {
      await chrome.debugger.attach({ tabId: targetTabId }, '1.3');
      attachedHere = true;
      await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Page.enable');
    } catch (_) {
      // PDFビューア等へ遷移してdebuggerアタッチ不可の場合はブラウザのダウンロードAPIを試行
      if (!zipEntries && targetUrl && /^https?:/i.test(targetUrl)) {
        await downloadDataUrl(targetUrl, filename);
        return { ok: true, pdfType: '楽天公式PDF', url: targetUrl };
      }
      throw new Error('別タブの領収書PDFを取得できませんでした');
    }
  }

  try {
    const infoRes = await chrome.debugger.sendCommand({ tabId: targetTabId }, 'Runtime.evaluate', {
      expression: '({ href: location.href, contentType: document.contentType || "", title: document.title || "" })',
      returnByValue: true
    }).catch(() => null);
    const pageInfo = infoRes && infoRes.result ? infoRes.result.value : null;
    const pageHref = (pageInfo && pageInfo.href) || targetUrl || '';
    const docType = ((pageInfo && pageInfo.contentType) || '').toLowerCase();
    const pageTitle = (pageInfo && pageInfo.title) || '';

    // 同一オリジン（Referer/Cookie付き）でPDFとして直接取得できるか試行
    if (pageHref && pageHref !== 'about:blank') {
      const tabFetched = await tryFetchPdfFromTab(targetTabId, pageHref, filename, zipEntries);
      if (tabFetched) {
        return { ok: true, pdfType: '楽天公式PDF', url: pageHref };
      }
    }

    // タブがPDFビューア状態の場合は Page.printToPDF が失敗するため downloads.download を使用
    if (docType === 'application/pdf' || /\.pdf(\?|$)/i.test(pageHref)) {
      if (!zipEntries && targetUrl && /^https?:/i.test(targetUrl)) {
        await downloadDataUrl(targetUrl, filename);
        return { ok: true, pdfType: '楽天公式PDF', url: targetUrl };
      }
      throw new Error('PDFビューアからのデータ取得に失敗しました');
    }

    // 注文詳細ページや発行入力画面が誤って領収書としてPDF化されるのを確実に防ぐ
    if (isNonReceiptHtmlPage(pageHref, pageTitle)) {
      throw new Error('領収書ではなく注文詳細画面だったため保存をスキップしました');
    }

    await renderTabAsPdf(targetTabId, filename, zipEntries);
    return { ok: true, pdfType: '領収書ページPDF', url: pageHref || targetUrl };
  } finally {
    if (attachedHere) {
      await chrome.debugger.detach({ tabId: targetTabId }).catch(() => {});
    }
  }
}

// タブを使って注文詳細・領収書発行ページから領収書を探し出しPDFを生成・保存（最大3段階遷移に対応）
async function printTabToPdf(tabId, item, receiptName, zipEntries = null, hop = 0) {
  const startUrl = item.sourceUrl || item.url;
  if (hop === 0) {
    const loadPromise = waitForTabComplete(tabId);
    await chrome.tabs.update(tabId, { url: startUrl });
    const updatedTab = await loadPromise;

    if (isRakutenLoginUrl(updatedTab.url)) {
      throw new Error('楽天会員のログインセッションが切れました。再ログインしてください。');
    }

    await new Promise((r) => setTimeout(r, 1200));
    if (isCancelled) return false;
  }

  const tabInfo = await chrome.tabs.get(tabId);
  const currentUrl = tabInfo.url || startUrl;
  if (isRakutenLoginUrl(currentUrl)) {
    throw new Error('楽天会員のログインセッションが切れました。再ログインしてください。');
  }

  // すでにPDFビューアが開いている場合はそのままPDFを保存
  const docCheck = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: '({ contentType: document.contentType || "" })',
    returnByValue: true
  }).catch(() => null);
  const docContentType = ((docCheck && docCheck.result && docCheck.result.value && docCheck.result.value.contentType) || '').toLowerCase();
  if (docContentType === 'application/pdf') {
    const res = await saveReceiptFromTab(tabId, currentUrl, item.filename, zipEntries, true);
    item.pdfType = res.pdfType;
    item.url = res.url || currentUrl;
    return true;
  }

  // URLに関わらず、ページ内の楽天ブックス発行フォームや「領収書を発行する / 発行する」ボタン・リンクを探す（最大8秒ポーリング）
  const safeNameJson = JSON.stringify(receiptName || '');
  let found = null;
  for (let poll = 0; poll < 16; poll++) {
    if (isCancelled) return false;
    const evalRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(() => {
        const desiredName = ${safeNameJson};

        // 楽天ブックス等の領収書発行フォーム（#receiptInputForm / receiptPrint）を最優先で検出
        const booksForm = document.getElementById('receiptInputForm') || document.querySelector('form[action*="receiptPrint"]');
        if (booksForm) {
          return { type: 'books_form' };
        }

        const setReactInput = (input, val) => {
          input.focus();
          const tracker = input._valueTracker;
          if (tracker) {
            try { tracker.setValue(''); } catch (_) {}
          }
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(input, val);
          else input.value = val;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          input.blur();
        };

        // 「領収書・請求書」セクション内の「発行する / 領収書を発行する」ボタン・リンクを幅広く探す
        const allTargets = Array.from(
          document.querySelectorAll('button, input[type="button"], input[type="submit"], input[type="image"], [role="button"], a')
        ).filter((el) => {
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden';
        });

        const getLabel = (el) => (el.textContent || el.value || el.alt || '').replace(/\\s+/g, '').trim();

        const isIssueText = (t) =>
          t === '発行する' ||
          t === '領収書を発行する' ||
          t === '再発行する' ||
          t === '領収書を表示する' ||
          t === '領収書をダウンロード' ||
          t === '領収書・請求書を発行する' ||
          ((t.includes('領収書を発行') || t.includes('領収書発行')) && !/ヘルプ|とは|について|ガイド|faq|方法|できない/i.test(t));

        const issueEl =
          allTargets.find((el) => isIssueText(getLabel(el))) ||
          allTargets.find((el) => {
            const t = getLabel(el);
            if (!t || /ヘルプ|とは|について|ガイド|faq|方法|できない/i.test(t)) return false;
            const h = el.tagName === 'A' ? (el.getAttribute('href') || '') : '';
            if (/help|faq|guide/i.test(h)) return false;
            return /^領収書/.test(t) || /領収書.*(発行|表示|ダウンロード|確認)/.test(t);
          });

        if (issueEl) {
          // <a>タグで有効なURL遷移リンクの場合はURLを直接返す（ハッシュ(#)のみの違いは別ページ遷移としない）
          if (issueEl.tagName === 'A') {
            const href = issueEl.getAttribute('href') || '';
            if (href && href !== '#' && !href.startsWith('#') && !href.startsWith('javascript:')) {
              const absHref = new URL(href, location.href).href;
              if (absHref.split('#')[0] !== location.href.split('#')[0]) {
                return { type: 'url', url: absHref };
              }
            }
          }

          // 宛名入力欄を近傍のコンテナ（最大6階層上）から探す
          let container = issueEl.parentElement;
          let nameInput = null;
          const inputSelector =
            'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="image"])';
          for (let depth = 0; depth < 6 && container; depth++) {
            nameInput = container.querySelector(inputSelector);
            if (nameInput) break;
            container = container.parentElement;
          }
          let needsNativeNameInput = false;
          const fillVal = desiredName || '上様';
          if (
            nameInput &&
            !nameInput.disabled &&
            !nameInput.readOnly &&
            (desiredName ? nameInput.value.trim() !== desiredName : !nameInput.value.trim())
          ) {
            nameInput.setAttribute('data-rkt-name-input', '1');
            nameInput.scrollIntoView({ block: 'center', behavior: 'instant' });
            nameInput.focus();
            needsNativeNameInput = true;
          }

          issueEl.scrollIntoView({ block: 'center', behavior: 'instant' });
          const rect = issueEl.getBoundingClientRect();
          return {
            type: 'ready_to_click',
            needsNativeNameInput,
            fillVal,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            hasRect: rect.width > 0 && rect.height > 0
          };
        }

        // パスに receipt / ryoshusho を含むリンクがあれば取得（クエリ文字列の誤爆やページ内アンカーを除外）
        const receiptLink = allTargets.find((el) => {
          if (el.tagName !== 'A') return false;
          const t = (el.textContent || '').trim();
          const h = el.getAttribute('href') || '';
          if (!h || h === '#' || h.startsWith('#') || h.startsWith('javascript:')) return false;
          if (/ヘルプ|とは|について|ガイド|faq/i.test(t + h)) return false;
          try {
            const u = new URL(h, location.href);
            if (u.href.split('#')[0] === location.href.split('#')[0]) return false;
            return /receipt|ryoshusho/i.test(u.pathname);
          } catch (_) {
            return false;
          }
        });
        if (receiptLink) {
          return { type: 'url', url: new URL(receiptLink.getAttribute('href'), location.href).href };
        }

        return { type: 'none' };
      })()`,
      returnByValue: true
    });

    found = evalRes && evalRes.result ? evalRes.result.value : null;
    if (found && found.type !== 'none') break;
    await new Promise((r) => setTimeout(r, 500));
  }

  if (found && found.type === 'books_form') {
    const formPostRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `(async () => {
        const form = document.getElementById('receiptInputForm') || document.querySelector('form[action*="receiptPrint"]');
        if (!form) return null;
        const desiredName = ${safeNameJson};
        const nameInput = form.querySelector('input[type="text"], input:not([type])');
        if (nameInput && !nameInput.disabled && !nameInput.readOnly) {
          if (desiredName) {
            nameInput.value = desiredName;
          } else if (!nameInput.value.trim()) {
            nameInput.value = '上様';
          }
        }
        const actionUrl = new URL(form.getAttribute('action') || './receiptPrint', location.href).href;
        const params = new URLSearchParams(new FormData(form));
        try {
          const res = await fetch(actionUrl, {
            method: (form.getAttribute('method') || 'POST').toUpperCase(),
            body: params,
            credentials: 'include'
          });
          if (!res.ok) return { ok: false, actionUrl };
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          const isPdf = bytes.length >= 100 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (!isPdf && !ct.includes('pdf')) return { ok: false, actionUrl };
          let binary = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return { ok: true, base64: btoa(binary), actionUrl };
        } catch (_) {
          return { ok: false, actionUrl };
        }
      })()`,
      awaitPromise: true,
      returnByValue: true
    }).catch(() => null);

    const formPostVal = formPostRes && formPostRes.result ? formPostRes.result.value : null;
    if (formPostVal && formPostVal.ok && formPostVal.base64) {
      const bytes = base64ToUint8Array(formPostVal.base64);
      await savePdfBytes(bytes, item.filename, zipEntries);
      item.pdfType = '楽天ブックス公式PDF';
      item.url = formPostVal.actionUrl || currentUrl;
      return true;
    }
    throw new Error('楽天ブックス領収書フォームからのPDF取得に失敗しました');
  }

  if (found && found.type === 'url' && found.url) {
    // 1. 直接PDFとして取得できるか試行
    const directSaved = await tryDownloadDirectPdf(found.url, item.filename, zipEntries).catch(() => false);
    if (directSaved) {
      item.pdfType = '楽天公式PDF';
      item.url = found.url;
      return true;
    }
    // 2. 現在のページ（Referer/Cookie付き）のコンテキストからPDFを直接fetchできるか試行
    const tabFetched = await tryFetchPdfFromTab(tabId, found.url, item.filename, zipEntries).catch(() => false);
    if (tabFetched) {
      item.pdfType = '楽天公式PDF';
      item.url = found.url;
      return true;
    }
    // 3. 必ず遷移先のURLを開いてから（最大2ホップまで）ボタン探索またはPDF保存を行う
    const receiptLoad = waitForTabComplete(tabId);
    await chrome.tabs.update(tabId, { url: found.url });
    await receiptLoad;
    await new Promise((r) => setTimeout(r, 1000));
    if (hop < 2) {
      return printTabToPdf(tabId, item, receiptName, zipEntries, hop + 1);
    }
    const res = await saveReceiptFromTab(tabId, found.url, item.filename, zipEntries, true);
    item.pdfType = res.pdfType;
    item.url = res.url || found.url;
    return true;
  }

  if (found && found.type === 'ready_to_click') {
    // 未発行注文（宛名空欄）の場合は CDP Input.insertText と React state 更新を併用して確実に宛名を入力し、ボタン有効化を待つ
    if (found.needsNativeNameInput && found.fillVal) {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(() => {
          const inp = document.querySelector('[data-rkt-name-input="1"]');
          if (!inp) return;
          inp.focus();
          const prev = inp.value;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(inp, '');
          else inp.value = '';
          if (inp._valueTracker) {
            try { inp._valueTracker.setValue(prev); } catch (_) {}
          }
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        })()`
      }).catch(() => {});

      await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', {
        text: String(found.fillVal)
      }).catch(() => {});

      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(() => {
          const inp = document.querySelector('[data-rkt-name-input="1"]');
          if (!inp) return;
          const val = ${JSON.stringify(found.fillVal)};
          if (!inp.value.trim()) {
            if (inp._valueTracker) {
              try { inp._valueTracker.setValue(''); } catch (_) {}
            }
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(inp, val);
            else inp.value = val;
          }
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          inp.blur();
        })()`
      }).catch(() => {});

      // React側のバリデーション完了（「発行する」ボタンの disabled 解除）を最大2.5秒待機
      for (let w = 0; w < 10; w++) {
        const enabledRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `(() => {
            const allTargets = Array.from(document.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"], a'));
            const btn = allTargets.find((el) => /^(発行する|領収書を発行する|領収書発行|再発行する)$/.test((el.textContent || el.value || '').replace(/\\s+/g, '').trim()));
            return btn ? !(btn.disabled || btn.getAttribute('aria-disabled') === 'true') : true;
          })()`,
          returnByValue: true
        }).catch(() => null);
        if (enabledRes && enabledRes.result && enabledRes.result.value === true) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    } else {
      await new Promise((r) => setTimeout(r, 300));
    }
    activeAutoDownloadFilename = zipEntries ? null : item.filename;

    let startedDownload = null;
    let newTab = null;
    let interceptedPdfUrl = null;
    let sameTabNavigatedUrl = null;
    const initialPageUrl = currentUrl;

    const onCreatedTab = (tab) => {
      const u = tab.pendingUrl || tab.url || '';
      if (u.startsWith('chrome-extension://')) return;
      if (tab.id !== tabId && (tab.openerTabId === tabId || tab.openerTabId === undefined) && !newTab) {
        newTab = tab;
      }
    };
    const onCreatedDownload = (downloadItem) => {
      if (
        downloadItem.url &&
        (downloadItem.url.startsWith('data:') || downloadItem.url.startsWith('blob:chrome-extension:'))
      ) {
        return;
      }
      if (!startedDownload) {
        startedDownload = downloadItem;
        if (zipEntries) {
          // ZIPまとめ保存モード時は単体ファイルとしての二重ダウンロードをキャンセルする
          chrome.downloads.cancel(downloadItem.id, () => {
            void chrome.runtime.lastError;
            chrome.downloads.erase({ id: downloadItem.id }, () => {
              void chrome.runtime.lastError;
            });
          });
        } else {
          // サーバー応答が遅れて onDeterminingFilename が呼ばれても確実にリネームできるようIDごとに保持
          downloadIdFilenameMap.set(downloadItem.id, item.filename);
        }
      }
    };
    const onUpdatedTab = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.url && stripUrlHash(changeInfo.url) !== stripUrlHash(initialPageUrl)) {
        // 同一注文詳細ページ内のクエリ変化だけでは遷移完了と誤認しない
        try {
          const prevPath = new URL(initialPageUrl).pathname;
          const nextPath = new URL(changeInfo.url).pathname;
          if (nextPath !== prevPath) {
            sameTabNavigatedUrl = changeInfo.url;
          }
        } catch (_) {
          sameTabNavigatedUrl = changeInfo.url;
        }
      }
    };
    const netListener = (source, method, params) => {
      if (source.tabId !== tabId) return;
      if (method === 'Page.javascriptDialogOpening') {
        // 初回発行時の window.confirm（「一度発行すると宛名の変更はできません」等）を自動承諾
        chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        return;
      }
      if (method === 'Network.responseReceived') {
        const mime = (params.response?.mimeType || '').toLowerCase();
        const url = params.response?.url || '';
        if (mime.includes('pdf') || /\.pdf(\?|$)/i.test(url)) {
          interceptedPdfUrl = url;
        }
      }
    };

    chrome.tabs.onCreated.addListener(onCreatedTab);
    chrome.downloads.onCreated.addListener(onCreatedDownload);
    chrome.tabs.onUpdated.addListener(onUpdatedTab);
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable').catch(() => {});
    chrome.debugger.onEvent.addListener(netListener);

    try {
      // 非アクティブタブでは Input.dispatchMouseEvent が効かない・固定ヘッダーに遮られるため、確実な DOM クリックを実行する
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(() => {
          window.__capturedOpenUrl = null;
          const allTargets = Array.from(
            document.querySelectorAll('button, input[type="button"], input[type="submit"], input[type="image"], [role="button"], a')
          ).filter((el) => {
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden';
          });
          const getLabel = (el) => (el.textContent || el.value || el.alt || '').replace(/\\s+/g, '').trim();
          const isIssueText = (t) =>
            t === '発行する' ||
            t === '領収書を発行する' ||
            t === '領収書発行' ||
            t === '再発行する' ||
            t === '領収書を表示する' ||
            t === '領収書をダウンロード' ||
            t === '領収書・請求書を発行する' ||
            ((t.includes('領収書を発行') || t.includes('領収書発行')) && !/ヘルプ|とは|について|ガイド|faq|方法|できない/i.test(t));
          const btn =
            allTargets.find((el) => isIssueText(getLabel(el))) ||
            allTargets.find((el) => /^領収書/.test(getLabel(el)) && !/ヘルプ|とは|について|ガイド|faq|方法|できない/i.test(getLabel(el)));
          if (!btn) return false;
          btn.setAttribute('data-rkt-clicked', '1');
          btn.scrollIntoView({ block: 'center', behavior: 'instant' });
          btn.focus();
          btn.click();
          return true;
        })()`,
        returnByValue: true
      });

      // いずれか1つ（直接ダウンロード・別タブ・PDF通信傍受・同一タブ遷移）が検知された時点で早期に待機終了（最大8秒）
      // 途中で初回発行の確認モーダル（「一度発行すると変更できません」のOK/発行するボタン）が出現した場合は自動クリックする
      for (let waitStep = 0; waitStep < 40; waitStep++) {
        if (isCancelled || startedDownload || newTab || interceptedPdfUrl || sameTabNavigatedUrl) break;
        if (waitStep === 3 || waitStep === 7 || waitStep === 12) {
          await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: `(() => {
              const modals = Array.from(
                document.querySelectorAll('[role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="dialog" i], [class*="popup" i]')
              ).filter((el) => {
                const st = window.getComputedStyle(el);
                return st.display !== 'none' && st.visibility !== 'hidden';
              });
              for (const modal of modals) {
                const btns = Array.from(modal.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"], a'));
                const confirmBtn = btns.find((b) => {
                  if (b.hasAttribute('data-rkt-clicked')) return false;
                  const t = (b.textContent || b.value || '').replace(/\\s+/g, '').trim();
                  return /^(発行する|OK|はい|確定|確定する|発行|同意して発行する)$/i.test(t);
                });
                if (confirmBtn) {
                  confirmBtn.setAttribute('data-rkt-clicked', '1');
                  confirmBtn.focus();
                  confirmBtn.click();
                  return true;
                }
              }
              return false;
            })()`
          }).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (startedDownload || newTab || interceptedPdfUrl || sameTabNavigatedUrl) {
        await new Promise((r) => setTimeout(r, 300));
      }
      activeAutoDownloadFilename = null;

      if (startedDownload) {
        if (!zipEntries) {
          item.pdfType = '楽天公式PDF';
          return true;
        }
        const dlUrl = interceptedPdfUrl || startedDownload.finalUrl || startedDownload.url;
        if (dlUrl && /^https?:/i.test(dlUrl)) {
          const zipSaved =
            (await tryDownloadDirectPdf(dlUrl, item.filename, zipEntries).catch(() => false)) ||
            (await tryFetchPdfFromTab(tabId, dlUrl, item.filename, zipEntries).catch(() => false));
          if (zipSaved) {
            item.pdfType = '楽天公式PDF';
            item.url = dlUrl;
            return true;
          }
        }
      }

      if (interceptedPdfUrl) {
        const directSaved = await tryDownloadDirectPdf(interceptedPdfUrl, item.filename, zipEntries).catch(() => false);
        if (directSaved) {
          item.pdfType = '楽天公式PDF(通信取得)';
          item.url = interceptedPdfUrl;
          return true;
        }
      }

      if (newTab) {
        try {
          const finishedTab = await waitForTabComplete(newTab.id).catch(() => newTab);
          await new Promise((r) => setTimeout(r, 900));
          const targetUrl = finishedTab.url || newTab.pendingUrl || '';
          // まず直接PDF取得を試行
          if (targetUrl && targetUrl !== 'about:blank') {
            const directSaved = await tryDownloadDirectPdf(targetUrl, item.filename, zipEntries).catch(() => false);
            if (directSaved) {
              item.pdfType = '楽天公式PDF';
              item.url = targetUrl;
              return true;
            }
          }
          // 別タブが「領収書発行画面(HTML)」の場合は、さらにその中の発行ボタンを探索して押す
          if (hop < 2) {
            let newTabAttached = false;
            try {
              await chrome.debugger.attach({ tabId: newTab.id }, '1.3');
              newTabAttached = true;
              await chrome.debugger.sendCommand({ tabId: newTab.id }, 'Page.enable');
              const ntInfo = await chrome.debugger.sendCommand({ tabId: newTab.id }, 'Runtime.evaluate', {
                expression: '({ contentType: document.contentType || "" })',
                returnByValue: true
              }).catch(() => null);
              const ntType = ((ntInfo && ntInfo.result && ntInfo.result.value && ntInfo.result.value.contentType) || '').toLowerCase();
              if (ntType !== 'application/pdf') {
                return await printTabToPdf(newTab.id, item, receiptName, zipEntries, hop + 1);
              }
              const res = await saveReceiptFromTab(newTab.id, targetUrl, item.filename, zipEntries, true);
              item.pdfType = res.pdfType;
              if (res.url || targetUrl) item.url = res.url || targetUrl;
              return true;
            } finally {
              if (newTabAttached) {
                await chrome.debugger.detach({ tabId: newTab.id }).catch(() => {});
              }
            }
          }
          const res = await saveReceiptFromTab(newTab.id, targetUrl, item.filename, zipEntries, false);
          item.pdfType = res.pdfType;
          if (res.url || targetUrl) item.url = res.url || targetUrl;
          return true;
        } finally {
          await chrome.tabs.remove(newTab.id).catch(() => {});
        }
      }

      if (sameTabNavigatedUrl) {
        const curTab = await chrome.tabs.get(tabId).catch(() => null);
        if (curTab && curTab.status !== 'complete') {
          await waitForTabComplete(tabId, 10000).catch(() => null);
        }
        await new Promise((r) => setTimeout(r, 900));

        // リスナーの二重登録を防ぐため再帰前に解除
        chrome.tabs.onCreated.removeListener(onCreatedTab);
        chrome.downloads.onCreated.removeListener(onCreatedDownload);
        chrome.tabs.onUpdated.removeListener(onUpdatedTab);
        chrome.debugger.onEvent.removeListener(netListener);

        if (hop < 3) {
          const stInfo = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: '({ contentType: document.contentType || "" })',
            returnByValue: true
          }).catch(() => null);
          const stType = ((stInfo && stInfo.result && stInfo.result.value && stInfo.result.value.contentType) || '').toLowerCase();
          if (stType !== 'application/pdf') {
            return await printTabToPdf(tabId, item, receiptName, zipEntries, hop + 1);
          }
        }

        const res = await saveReceiptFromTab(tabId, sameTabNavigatedUrl, item.filename, zipEntries, true);
        item.pdfType = res.pdfType;
        item.url = res.url || sameTabNavigatedUrl;
        return true;
      }

      // window.open がフックされた場合
      const capturedRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: 'window.__capturedOpenUrl || null',
        returnByValue: true
      }).catch(() => null);
      const capturedUrl = capturedRes && capturedRes.result ? capturedRes.result.value : null;

      if (capturedUrl) {
        const absUrl = new URL(capturedUrl, currentUrl).href;
        const directSaved = await tryDownloadDirectPdf(absUrl, item.filename, zipEntries).catch(() => false);
        if (directSaved) {
          item.pdfType = '楽天公式PDF';
          item.url = absUrl;
          return true;
        }
        const receiptLoad = waitForTabComplete(tabId);
        await chrome.tabs.update(tabId, { url: absUrl });
        await receiptLoad;
        await new Promise((r) => setTimeout(r, 900));
        const res = await saveReceiptFromTab(tabId, absUrl, item.filename, zipEntries, true);
        item.pdfType = res.pdfType;
        item.url = res.url || absUrl;
        return true;
      }

      throw new Error('領収書の発行・ダウンロードが開始されませんでした');
    } finally {
      chrome.tabs.onCreated.removeListener(onCreatedTab);
      chrome.downloads.onCreated.removeListener(onCreatedDownload);
      chrome.tabs.onUpdated.removeListener(onUpdatedTab);
      chrome.debugger.onEvent.removeListener(netListener);
      activeAutoDownloadFilename = null;
    }
  }

  activeAutoDownloadFilename = null;

  // ボタンが存在しない完成済みの領収書ページ（パスに /receipt や /ryoshusho を含み、注文詳細・入力画面ではないページ）のみPDFとして保存
  let currentPath = '';
  try {
    currentPath = new URL(currentUrl).pathname;
  } catch (_) {}
  const finalTitleRes = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression: 'document.title || ""',
    returnByValue: true
  }).catch(() => null);
  const finalTitle = (finalTitleRes && finalTitleRes.result && finalTitleRes.result.value) || '';

  if (/receipt|ryoshusho/i.test(currentPath) && !isNonReceiptHtmlPage(currentUrl, finalTitle)) {
    await renderTabAsPdf(tabId, item.filename, zipEntries);
    item.pdfType = '領収書ページPDF';
    return true;
  }

  throw new Error('この注文の領収書発行ボタンが見つかりませんでした');
}

// PDF一括生成メイン処理
async function processPdfQueue(rawItems, exportCsv, sourceTabId, options = {}) {
  const receiptName = options.receiptName || '';
  const csvFormat = options.csvFormat || 'standard';
  const zipOutput = Boolean(options.zipOutput);
  const mergePdfOutput = Boolean(options.mergePdfOutput);
  const includeSummaryCover = options.includeSummaryCover !== false;
  const debitAccount = String(options.debitAccount || '').trim() || '消耗品費';
  const creditAccount = String(options.creditAccount || '').trim() || '未払金';
  const collectInMemory = zipOutput || mergePdfOutput;

  isRunning = true;
  isCancelled = false;
  activeProgressTabId = sourceTabId;
  lastRunStatus = { current: 0, total: rawItems.length, statusText: 'PDF保存を開始しています...' };

  let workerTab = null;
  let debuggerAttached = false;
  let successCount = 0;
  const completedItems = [];
  const failedItems = [];
  const zipEntries = collectInMemory ? [] : null;

  // finally ブロックから確実に参照・解除できるよう関数直下のスコープで定義する
  const onWorkerDetach = (source) => {
    if (workerTab && source.tabId === workerTab.id) {
      debuggerAttached = false;
    }
  };
  chrome.debugger.onDetach.addListener(onWorkerDetach);

  try {
    const license = await getLicenseStatus();
    if (!license.isPaid && license.remaining <= 0) {
      notifyProgress(
        sourceTabId,
        0,
        rawItems.length,
        `今月の無料枠（${FREE_MONTHLY_LIMIT}件）に達しました。Proプランで無制限になります。`,
        true,
        { licenseStatus: license }
      );
      return;
    }

    const items = license.isPaid ? rawItems : rawItems.slice(0, license.remaining);
    const allowCsv = Boolean(exportCsv && license.isPaid);

    const ensureWorkerTab = async (forceRecreate = false) => {
      if (forceRecreate && workerTab) {
        if (debuggerAttached) {
          await chrome.debugger.detach({ tabId: workerTab.id }).catch(() => {});
          debuggerAttached = false;
        }
        await chrome.tabs.remove(workerTab.id).catch(() => {});
        workerTab = null;
      }

      if (workerTab) {
        const exists = await chrome.tabs.get(workerTab.id).catch(() => null);
        if (!exists) {
          workerTab = null;
          debuggerAttached = false;
        } else if (!debuggerAttached) {
          try {
            await chrome.debugger.attach({ tabId: workerTab.id }, '1.3');
            debuggerAttached = true;
            await chrome.debugger.sendCommand({ tabId: workerTab.id }, 'Page.enable');
            await chrome.debugger.sendCommand({ tabId: workerTab.id }, 'Page.addScriptToEvaluateOnNewDocument', {
              source: `
                window.print = function() {};
                window.confirm = function() { return true; };
                window.alert = function() {};
              `
            });
          } catch (_) {
            await chrome.tabs.remove(workerTab.id).catch(() => {});
            workerTab = null;
            debuggerAttached = false;
          }
        }
      }

      if (workerTab) return;

      workerTab = await chrome.tabs.create({ url: 'about:blank', active: false });
      await chrome.debugger.attach({ tabId: workerTab.id }, '1.3');
      debuggerAttached = true;
      await chrome.debugger.sendCommand({ tabId: workerTab.id }, 'Page.enable');
      await chrome.debugger.sendCommand({ tabId: workerTab.id }, 'Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.print = function() {};
          window.confirm = function() { return true; };
          window.alert = function() {};
          window.__capturedOpenUrl = null;
          const __origOpen = window.open;
          window.open = function(url) {
            if (url) window.__capturedOpenUrl = String(url);
            try { return __origOpen.apply(this, arguments); } catch (_) { return null; }
          };
        `
      });
    };

    let sessionExpiredMsg = null;

    for (let i = 0; i < items.length; i++) {
      if (isCancelled) break;

      const item = items[i];
      if (!item.sourceUrl) {
        item.sourceUrl = item.url;
      }
      notifyProgress(
        sourceTabId,
        i,
        items.length,
        `PDF保存中 (${i + 1}/${items.length}): ${item.orderId}`
      );

      let saved = false;

      // 1. 領収書URLが直接PDFを返すか試行
      const entriesLenBefore = zipEntries ? zipEntries.length : 0;
      try {
        const directSaved = await tryDownloadDirectPdf(item.sourceUrl, item.filename, zipEntries);
        if (directSaved) {
          saved = true;
          item.pdfType = '楽天公式PDF';
        }
      } catch (err) {
        if (err.message.includes('ログインセッション')) {
          sessionExpiredMsg = err.message;
          break;
        }
      }

      // 2. HTMLページの場合はタブで開いて Page.printToPDF でPDF生成（最大2回試行）
      if (!saved) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (isCancelled) break;
          try {
            await ensureWorkerTab(attempt > 1);
            const ok = await printTabToPdf(workerTab.id, item, receiptName, zipEntries);
            if (ok) {
              saved = true;
              if (!item.pdfType) item.pdfType = '印刷生成PDF';
            }
            break;
          } catch (err) {
            console.error(`[PDF生成失敗 attempt=${attempt}] ${item.orderId}:`, err);
            if (err.message.includes('ログインセッション')) {
              sessionExpiredMsg = err.message;
              break;
            }
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 1200));
            }
          }
        }
        if (sessionExpiredMsg) break;
      }

      if (saved) {
        if (zipEntries) {
          for (let ei = entriesLenBefore; ei < zipEntries.length; ei++) {
            if (!zipEntries[ei].orderId) zipEntries[ei].orderId = item.orderId;
          }
        }
        successCount++;
        completedItems.push(item);
      } else if (!isCancelled) {
        failedItems.push(item);
      }

      if (i < items.length - 1 && !isCancelled) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    const today = getLocalTodayStr();

    // Proプランのみ会計ソフト別CSV生成
    let csvInfo = null;
    if (!isCancelled && allowCsv && completedItems.length > 0) {
      csvInfo = buildFormattedCsv(completedItems, csvFormat, '楽天市場', {
        debitAccount,
        creditAccount
      });
    }

    // 結合PDF / ZIP出力 / CSV出力を先に完了させてから無料枠・取得済み履歴を記録する
    let mergedSummaryText = '';
    if (mergePdfOutput && zipEntries && zipEntries.length > 0) {
      notifyProgress(sourceTabId, items.length, items.length, 'PDFを1つのファイルに結合中...');
      const { mergedBytes: rawMergedBytes, mergedCount, unmergedEntries } = await mergePdfBuffers(zipEntries);
      let finalMergedBytes = rawMergedBytes;

      // オプションON時は1ページ目に「表紙・合計サマリー表」を自動追加
      if (includeSummaryCover && rawMergedBytes && completedItems.length > 0) {
        try {
          notifyProgress(sourceTabId, items.length, items.length, '表紙・合計サマリーページを作成中...');
          // 直前の注文詳細ページやCSP・PDFビューア状態の影響を受けないよう真っ新な about:blank タブで生成
          await ensureWorkerTab(true);
          const unmergedOrderIds = unmergedEntries.map((u) => u.orderId).filter(Boolean);
          const coverHtml = buildSummaryCoverHtml({
            items: completedItems,
            vendorName: '楽天市場',
            toolName: '楽天領収書一括ダウンローダー',
            accentColor: '#BF0000',
            todayStr: today,
            receiptName,
            unmergedOrderIds
          });
          const frameTree = await chrome.debugger.sendCommand({ tabId: workerTab.id }, 'Page.getFrameTree');
          const frameId = frameTree && frameTree.frameTree && frameTree.frameTree.frame ? frameTree.frameTree.frame.id : null;
          if (frameId) {
            await chrome.debugger.sendCommand({ tabId: workerTab.id }, 'Page.setDocumentContent', {
              frameId,
              html: coverHtml
            });
            await new Promise((r) => setTimeout(r, 150));
            const coverPdfRes = await chrome.debugger.sendCommand({ tabId: workerTab.id }, 'Page.printToPDF', {
              printBackground: true,
              preferCSSPageSize: true,
              paperWidth: 8.27,
              paperHeight: 11.69,
              marginTop: 0,
              marginBottom: 0,
              marginLeft: 0,
              marginRight: 0
            });
            if (coverPdfRes && coverPdfRes.data) {
              const coverBytes = base64ToUint8Array(coverPdfRes.data);
              const withCover = await mergePdfBuffers([
                { name: '00_表紙サマリー.pdf', data: coverBytes },
                { name: '01_領収書本体.pdf', data: rawMergedBytes }
              ]);
              if (withCover.mergedBytes) {
                finalMergedBytes = withCover.mergedBytes;
              }
            }
          }
        } catch (coverErr) {
          console.warn('[表紙サマリー生成スキップ]:', coverErr);
        }
      }

      if (finalMergedBytes) {
        await downloadBinaryBytes(finalMergedBytes, 'application/pdf', `楽天領収書/${today}_楽天領収書まとめ.pdf`);
      }
      // 編集保護付き等で結合できなかったPDFは欠落防止のため個別PDFとしてフォールバック保存
      for (const unmerged of unmergedEntries) {
        const fallbackName = unmerged.fullFilename || `楽天領収書/${unmerged.name}`;
        await downloadBinaryBytes(unmerged.data, 'application/pdf', fallbackName);
      }
      if (unmergedEntries.length === 0) {
        mergedSummaryText = `完了: ${mergedCount}件を1つのPDFに結合しました`;
      } else if (mergedCount > 0) {
        mergedSummaryText = `完了: ${mergedCount}件を結合PDF、${unmergedEntries.length}件(保護付きPDF)を個別保存しました`;
      } else {
        mergedSummaryText = `完了: 保護付きPDFのため${unmergedEntries.length}件を個別PDFで保存しました`;
      }
      if (csvInfo) {
        await downloadBinaryBytes(
          encodeUtf8BomBytes(csvInfo.csvText),
          'text/csv;charset=utf-8',
          `楽天領収書/${today}_楽天領収書_${csvInfo.fileSuffix}.csv`
        );
      }
    } else if (zipOutput && zipEntries && zipEntries.length > 0) {
      if (csvInfo) {
        zipEntries.push({
          name: `${today}_楽天領収書_${csvInfo.fileSuffix}.csv`,
          data: encodeUtf8BomBytes(csvInfo.csvText)
        });
      }
      const zipBytes = buildZipArchive(zipEntries);
      await downloadBinaryBytes(zipBytes, 'application/zip', `楽天領収書/${today}_楽天領収書まとめ.zip`);
    } else if (csvInfo) {
      await downloadBinaryBytes(
        encodeUtf8BomBytes(csvInfo.csvText),
        'text/csv;charset=utf-8',
        `楽天領収書/${today}_楽天領収書_${csvInfo.fileSuffix}.csv`
      );
    }

    if (!license.isPaid && successCount > 0) {
      await incrementMonthlyUsage(successCount);
    }

    const historyCount = await recordDownloadedOrderIds(completedItems.map((it) => it.orderId));
    const latestLicense = await getLicenseStatus();

    const finalMsg = sessionExpiredMsg
      ? `${sessionExpiredMsg} (${successCount}件保存済み)`
      : isCancelled
        ? `中止しました (${successCount}/${items.length}件 保存済み)`
        : failedItems.length > 0
          ? `完了: ${successCount}/${items.length}件保存（失敗: ${failedItems.length}件）`
          : mergePdfOutput && mergedSummaryText
            ? mergedSummaryText
            : zipOutput && zipEntries && zipEntries.length > 0
              ? `完了: ${successCount}件の保存が完了しました（ZIP出力あり）`
              : `完了: ${successCount}/${items.length}件のPDFを保存しました`;

    notifyProgress(sourceTabId, items.length, items.length, finalMsg, true, {
      historyCount,
      licenseStatus: latestLicense,
      failedItems
    });

    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: '楽天領収書一括ダウンローダー',
      message: finalMsg
    });
  } catch (err) {
    console.error('[楽天領収書PDF] 致命的エラー:', err);
    notifyProgress(sourceTabId, 0, rawItems.length, `エラー: ${err.message}`, true);
  } finally {
    chrome.debugger.onDetach.removeListener(onWorkerDetach);
    if (debuggerAttached && workerTab) {
      try {
        await chrome.debugger.detach({ tabId: workerTab.id });
      } catch (_) {}
    }
    if (workerTab) {
      try {
        await chrome.tabs.remove(workerTab.id);
      } catch (_) {}
    }
    isRunning = false;
    activeProgressTabId = null;
    lastRunStatus = null;
  }
}
