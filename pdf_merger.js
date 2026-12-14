/**
 * 複数のPDFバイト配列（Uint8Array）を1つのPDFファイルに結合する共通ヘルパー
 * Service Worker内で importScripts('pdf-lib.min.js', 'pdf_merger.js') として読み込む
 */

async function mergePdfBuffers(entries) {
  if (!self.PDFLib || !self.PDFLib.PDFDocument) {
    throw new Error('PDF結合ライブラリ(PDFLib)が読み込まれていません');
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('結合対象のPDFデータがありません');
  }

  const mergedPdf = await self.PDFLib.PDFDocument.create();
  let mergedDocCount = 0;

  for (const entry of entries) {
    if (!entry || !(entry.data instanceof Uint8Array) || entry.data.length === 0) {
      continue;
    }
    try {
      const srcPdf = await self.PDFLib.PDFDocument.load(entry.data, { ignoreEncryption: true });
      const pageIndices = srcPdf.getPageIndices();
      if (pageIndices.length === 0) continue;

      const copiedPages = await mergedPdf.copyPages(srcPdf, pageIndices);
      for (const page of copiedPages) {
        mergedPdf.addPage(page);
      }
      mergedDocCount++;
    } catch (err) {
      console.warn(`[PDF結合スキップ] ${entry.name || 'unknown'}:`, err);
    }
  }

  if (mergedDocCount === 0 || mergedPdf.getPageCount() === 0) {
    throw new Error('有効なPDFページを結合できませんでした');
  }

  return await mergedPdf.save();
}
