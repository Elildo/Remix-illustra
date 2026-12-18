import { exportArtboardToSvg } from './svgExporter.js';

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_IDAT_BYTES = 65536;
const FRAME_BUDGET_MS = 8;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32Bytes(buf, start = 0, end = buf.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function createAbortError() {
  const err = new Error('Exportação PNG cancelada.');
  err.name = 'AbortError';
  return err;
}

function checkAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/**
 * Yields back to the browser main loop without stalling in background tabs.
 */
export function yieldToMainThread() {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(done, 16);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        clearTimeout(timer);
        done();
      });
    }
  });
}

function makePngChunk(typeStr, data) {
  const len = data ? data.length : 0;
  const out = new Uint8Array(12 + len);
  out[0] = (len >>> 24) & 0xff;
  out[1] = (len >>> 16) & 0xff;
  out[2] = (len >>> 8) & 0xff;
  out[3] = len & 0xff;
  for (let i = 0; i < 4; i++) out[4 + i] = typeStr.charCodeAt(i);
  if (len > 0) out.set(data, 8);
  const crc = crc32Bytes(out, 4, 8 + len);
  out[8 + len] = (crc >>> 24) & 0xff;
  out[9 + len] = (crc >>> 16) & 0xff;
  out[10 + len] = (crc >>> 8) & 0xff;
  out[11 + len] = crc & 0xff;
  return out;
}

function buildPngIhdrChunk(width, height) {
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return makePngChunk('IHDR', ihdr);
}

/**
 * Updates only the root <svg> width/height attributes to exact pixel output dimensions
 * while keeping viewBox untouched so 1x..4x rasterization stays sharp across tile chunks.
 */
export function patchSvgRootDimensions(svgString, targetWidth, targetHeight) {
  const w = Math.max(1, Math.round(targetWidth));
  const h = Math.max(1, Math.round(targetHeight));
  return String(svgString).replace(/<svg\b([^>]*)>/i, (fullMatch, attrs) => {
    let nextAttrs = attrs;
    if (/\bwidth\s*=\s*(['"])[^'"]*\1/i.test(nextAttrs)) {
      nextAttrs = nextAttrs.replace(/\bwidth\s*=\s*(['"])[^'"]*\1/i, `width="${w}"`);
    } else {
      nextAttrs += ` width="${w}"`;
    }
    if (/\bheight\s*=\s*(['"])[^'"]*\1/i.test(nextAttrs)) {
      nextAttrs = nextAttrs.replace(/\bheight\s*=\s*(['"])[^'"]*\1/i, `height="${h}"`);
    } else {
      nextAttrs += ` height="${h}"`;
    }
    return `<svg${nextAttrs}>`;
  });
}

/**
 * Builds spatial tile chunks covering (width x height) for non-blocking SVG rasterization.
 */
export function buildRasterTileChunks(width, height, chunkSize = 512) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const size = Math.max(128, Math.round(chunkSize));
  const tiles = [];
  for (let y = 0; y < h; y += size) {
    const th = Math.min(size, h - y);
    for (let x = 0; x < w; x += size) {
      const tw = Math.min(size, w - x);
      tiles.push({ x, y, width: tw, height: th });
    }
  }
  return tiles;
}

/**
 * Streams RGBA row strips through CompressionStream('deflate') into standard PNG IDAT chunks
 * without allocating a single monolithic raw pixel buffer or blocking the main thread.
 */
export async function encodeRgbaProviderToPngBlobChunked(width, height, readRgbaStrip, options = {}) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const signal = options.signal;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const rowBytes = w * 4;
  const stride = 1 + rowBytes;
  const stripRows = Math.max(
    16,
    Math.min(256, Number(options.stripRows) || Math.floor((2 * 1024 * 1024) / Math.max(1, stride)))
  );

  checkAborted(signal);
  if (typeof CompressionStream === 'undefined') {
    throw new Error('CompressionStream indisponível.');
  }

  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const idatChunks = [];

  // Drain compressed deflate stream concurrently with writing strips to avoid backpressure stall
  const readerTask = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      for (let off = 0; off < value.length; off += MAX_IDAT_BYTES) {
        const end = Math.min(off + MAX_IDAT_BYTES, value.length);
        idatChunks.push(makePngChunk('IDAT', value.subarray(off, end)));
      }
    }
  })();

  let sliceStartMs = nowMs();
  try {
    for (let y = 0; y < h; y += stripRows) {
      checkAborted(signal);
      const rows = Math.min(stripRows, h - y);
      const rgba = await readRgbaStrip(y, rows);
      const filtered = new Uint8Array(rows * stride);
      for (let r = 0; r < rows; r++) {
        const dst = r * stride;
        const src = r * rowBytes;
        filtered[dst] = 0; // PNG filter type 0 (None)
        filtered.set(rgba.subarray(src, src + rowBytes), dst + 1);
      }

      await writer.write(filtered);

      if (onProgress) {
        const ratio = Math.min(1, (y + rows) / h);
        onProgress({
          stage: 'encode',
          progress: 0.65 + ratio * 0.35,
          label: `Comprimindo PNG... ${Math.round(65 + ratio * 35)}%`,
        });
      }

      if (y + rows < h && nowMs() - sliceStartMs >= FRAME_BUDGET_MS) {
        await yieldToMainThread();
        sliceStartMs = nowMs();
      }
    }
    await writer.close();
    await readerTask;
  } catch (err) {
    try { await writer.abort(err); } catch { /* ignore */ }
    try { await reader.cancel(err); } catch { /* ignore */ }
    throw err;
  }

  checkAborted(signal);
  const ihdrChunk = buildPngIhdrChunk(w, h);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));
  return new Blob([PNG_SIG, ihdrChunk, ...idatChunks, iendChunk], { type: 'image/png' });
}

export async function exportArtboardToPngBlob(doc, artboard, options = {}) {
  const scale = Math.max(0.25, Number(options.scale ?? 1) || 1);
  const signal = options.signal;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const chunkSize = Math.max(128, Math.round(Number(options.chunkSize) || 512));

  checkAborted(signal);
  if (onProgress) {
    onProgress({ stage: 'svg', progress: 0.04, label: 'Preparando geometria e filtros...' });
    await yieldToMainThread();
    checkAborted(signal);
  }

  const rawSvg = exportArtboardToSvg(doc, artboard, {
    transparent: options.transparent,
    customBackground: options.customBackground,
    excludeGuides: options.excludeGuides,
  });

  const targetW = Math.max(1, Math.round(artboard.width * scale));
  const targetH = Math.max(1, Math.round(artboard.height * scale));
  const svgString = patchSvgRootDimensions(rawSvg, targetW, targetH);

  if (onProgress) {
    onProgress({ stage: 'decode', progress: 0.12, label: 'Decodificando SVG em alta resolução...' });
    await yieldToMainThread();
    checkAborted(signal);
  }

  const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Falha ao rasterizar SVG para PNG.'));
      i.src = url;
    });
    if (typeof img.decode === 'function') {
      await img.decode().catch(() => {});
    }
    checkAborted(signal);

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Contexto Canvas 2D indisponível.');

    // Rasterize SVG into spatial chunks (tiles) while yielding between frames
    const tiles = buildRasterTileChunks(targetW, targetH, chunkSize);
    const totalTiles = tiles.length;
    const bgColor = !options.transparent ? (options.customBackground ?? artboard.background ?? '#FFFFFF') : null;
    let sliceStartMs = nowMs();

    for (let idx = 0; idx < totalTiles; idx++) {
      checkAborted(signal);
      const tile = tiles[idx];
      if (bgColor) {
        ctx.fillStyle = bgColor;
        ctx.fillRect(tile.x, tile.y, tile.width, tile.height);
      }
      ctx.drawImage(
        img,
        tile.x,
        tile.y,
        tile.width,
        tile.height,
        tile.x,
        tile.y,
        tile.width,
        tile.height
      );

      if (onProgress) {
        const tileRatio = (idx + 1) / totalTiles;
        const pct = 0.15 + tileRatio * 0.50;
        onProgress({
          stage: 'rasterize',
          progress: pct,
          chunkIndex: idx + 1,
          totalChunks: totalTiles,
          label: `Rasterizando blocos (${idx + 1}/${totalTiles})...`,
        });
      }

      if (idx + 1 < totalTiles && nowMs() - sliceStartMs >= FRAME_BUDGET_MS) {
        await yieldToMainThread();
        sliceStartMs = nowMs();
      }
    }

    checkAborted(signal);

    if (typeof CompressionStream !== 'undefined') {
      return await encodeRgbaProviderToPngBlobChunked(
        targetW,
        targetH,
        (yStart, rows) => ctx.getImageData(0, yStart, targetW, rows).data,
        { signal, onProgress }
      );
    }

    if (onProgress) {
      onProgress({ stage: 'encode', progress: 0.85, label: 'Gerando arquivo PNG...' });
    }
    const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png', 1));
    if (!pngBlob) throw new Error('Falha ao gerar arquivo PNG.');
    if (onProgress) {
      onProgress({ stage: 'done', progress: 1, label: 'PNG concluído!' });
    }
    return pngBlob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
