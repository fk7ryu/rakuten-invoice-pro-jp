/**
 * Service Worker の 2MB Data URL 制限を回避し、大容量の結合PDFやZIPを
 * Blob URL 経由で安全に保存するための内部ヘルパーページスクリプト
 */
(() => {
  const params = new URLSearchParams(location.search);
  const token = params.get('token');
  if (!token) return;

  const channel = new BroadcastChannel('invoice_blob_downloader');

  channel.onmessage = (event) => {
    const msg = event.data;
    if (!msg || msg.token !== token || msg.type !== 'PAYLOAD') return;

    let blobUrl = null;
    try {
      const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes);
      const blob = new Blob([bytes], { type: msg.mimeType || 'application/octet-stream' });
      blobUrl = URL.createObjectURL(blob);

      chrome.downloads.download(
        {
          url: blobUrl,
          filename: msg.filename,
          saveAs: false,
          conflictAction: 'uniquify'
        },
        (downloadId) => {
          if (chrome.runtime.lastError || typeof downloadId !== 'number') {
            const errMsg = (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'ダウンロード開始に失敗しました';
            if (blobUrl) URL.revokeObjectURL(blobUrl);
            channel.postMessage({ type: 'RESULT', token, ok: false, error: errMsg });
            channel.close();
            return;
          }

          const cleanup = (ok, error = '') => {
            chrome.downloads.onChanged.removeListener(onChanged);
            if (blobUrl) {
              URL.revokeObjectURL(blobUrl);
              blobUrl = null;
            }
            channel.postMessage({ type: 'RESULT', token, ok, downloadId, error });
            channel.close();
          };

          const onChanged = (delta) => {
            if (delta.id !== downloadId || !delta.state) return;
            if (delta.state.current === 'complete') {
              cleanup(true);
            } else if (delta.state.current === 'interrupted') {
              cleanup(false, (delta.error && delta.error.current) || 'ダウンロードが中断されました');
            }
          };

          chrome.downloads.onChanged.addListener(onChanged);

          // すでに即座に完了していた場合に備えて状態を一度照会
          chrome.downloads.search({ id: downloadId }, (items) => {
            const item = items && items[0];
            if (!item) return;
            if (item.state === 'complete') {
              cleanup(true);
            } else if (item.state === 'interrupted') {
              cleanup(false, item.error || 'ダウンロードが中断されました');
            }
          });
        }
      );
    } catch (err) {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      channel.postMessage({ type: 'RESULT', token, ok: false, error: err.message || String(err) });
      channel.close();
    }
  };

  // 準備完了を Service Worker へ通知
  channel.postMessage({ type: 'READY', token });
})();
