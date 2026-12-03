const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const config = require('./config');
const { ensureDir, hashString, statSafe } = require('./utils');

const STREAM_CACHE_VERSION = 'stream-4k-v1';
const COVER_CACHE_VERSION = 'cover-webp-v1';
const PERSISTENT_COVER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const WEBP_QUALITY = 86;
const SHARP_INPUT_OPTIONS = { failOn: 'none', limitInputPixels: false };

function imageContentType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return {
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
  }[ext] || '';
}

function maxImageDimension() {
  return Math.max(1, Number(config.IMAGE_MAX_DIMENSION || 4096));
}

function needsResize(metadata, maxDimension = maxImageDimension()) {
  const width = Number(metadata?.width || 0);
  const height = Number(metadata?.height || 0);
  return width > maxDimension || height > maxDimension;
}

async function readImageMetadata(filePathOrBuffer) {
  return sharp(filePathOrBuffer, SHARP_INPUT_OPTIONS).metadata();
}

// Bundled libvips does not decode BMP. Check its bitmap layout before serving it.
async function readBitmapMetadata(filePath) {
  const file = await fs.open(filePath, 'r');
  try {
    const header = Buffer.alloc(54);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead < 26 || header[0] !== 0x42 || header[1] !== 0x4d) return null;
    const diskSize = (await file.stat()).size;
    const fileSize = header.readUInt32LE(2) || diskSize;
    if (fileSize > diskSize) return null;
    const pixelOffset = header.readUInt32LE(10);
    const dibSize = header.readUInt32LE(14);
    if (![12, 16, 40, 52, 56, 64, 108, 124].includes(dibSize) ||
        pixelOffset < 14 + dibSize || pixelOffset >= fileSize) return null;
    const core = dibSize === 12;
    const width = core ? header.readUInt16LE(18) : header.readInt32LE(18);
    const height = core ? header.readUInt16LE(20) : Math.abs(header.readInt32LE(22));
    const planes = header.readUInt16LE(core ? 22 : 26);
    const depth = header.readUInt16LE(core ? 24 : 28);
    if (width <= 0 || height <= 0 || planes !== 1 || ![1, 2, 4, 8, 16, 24, 32].includes(depth)) return null;
    const compression = dibSize < 40 ? 0 : header.readUInt32LE(30);
    const paletteEntries = dibSize >= 40 ? header.readUInt32LE(46) : 0;
    const colors = paletteEntries || (depth <= 8 ? 2 ** depth : 0);
    if (14 + dibSize + colors * (core ? 3 : 4) > pixelOffset) return null;
    if ((compression === 1 && depth === 8) || (compression === 2 && depth === 4)) {
      const size = header.readUInt32LE(34);
      if (size < 2 || size > fileSize - pixelOffset) return null;
      const end = Buffer.alloc(2);
      await file.read(end, 0, 2, pixelOffset + size - 2);
      if (end[0] !== 0 || end[1] !== 1) return null;
    } else {
      if (compression !== 0 && !([3, 6].includes(compression) && [16, 32].includes(depth))) return null;
      const rowBytes = Math.ceil(width * depth / 32) * 4;
      if (rowBytes * height > fileSize - pixelOffset) return null;
    }
    return { format: 'bmp', width, height };
  } finally {
    await file.close();
  }
}

async function resizeToWebpFile(input, targetPath, maxDimension = maxImageDimension()) {
  await ensureDir(path.dirname(targetPath));
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await sharp(input, SHARP_INPUT_OPTIONS)
      .rotate()
      .resize({
        width: maxDimension,
        height: maxDimension,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: WEBP_QUALITY, effort: 4 })
      .toFile(tmpPath);
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function streamableImage(filePath, options = {}) {
  const maxDimension = Math.max(1, Number(options.maxDimension || maxImageDimension()));
  let metadata;
  try {
    metadata = await readImageMetadata(filePath);
  } catch (error) {
    const bitmap = await readBitmapMetadata(filePath);
    if (bitmap) return { filePath, contentType: 'image/bmp', resized: false, metadata: bitmap };
    throw new Error('无法识别图片格式', { cause: error });
  }

  const contentType = metadata.format === 'heif' && metadata.compression === 'av1'
    ? 'image/avif' : { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[metadata.format];
  if (contentType && !needsResize(metadata, maxDimension)) {
    return { filePath, contentType, resized: false, metadata };
  }

  const stat = await statSafe(filePath);
  const cacheKey = hashString([
    STREAM_CACHE_VERSION,
    path.resolve(filePath),
    stat?.size || 0,
    stat?.mtimeMs || 0,
    metadata.width || 0,
    metadata.height || 0,
    maxDimension,
  ].join('|'), 32);
  const targetPath = path.join(config.THUMBNAIL_CACHE_DIR, 'stream-4k', `${cacheKey}.webp`);
  const cached = await statSafe(targetPath);
  if (!cached?.isFile() || cached.size <= 0) {
    await resizeToWebpFile(filePath, targetPath, maxDimension);
  }
  return {
    filePath: targetPath,
    contentType: 'image/webp',
    resized: true,
    metadata,
  };
}

async function persistentCoverFromBuffer(buffer, fallbackExt = '.jpg') {
  const safeFallbackExt = String(fallbackExt || '.jpg').toLowerCase();
  const metadata = await readImageMetadata(buffer);
  const canPersistOriginal = PERSISTENT_COVER_EXTS.has(safeFallbackExt);
  if (!needsResize(metadata) && canPersistOriginal) {
    return {
      buffer,
      ext: safeFallbackExt,
      resized: false,
      metadata,
    };
  }

  let pipeline = sharp(buffer, SHARP_INPUT_OPTIONS).rotate();
  if (needsResize(metadata)) {
    pipeline = pipeline.resize({
      width: maxImageDimension(),
      height: maxImageDimension(),
      fit: 'inside',
      withoutEnlargement: true,
    });
  }
  const resized = await pipeline.webp({ quality: WEBP_QUALITY, effort: 4 }).toBuffer();
  return {
    buffer: resized,
    ext: '.webp',
    resized: true,
    metadata,
  };
}

async function persistentCoverFromFile(sourcePath) {
  const image = await streamableImage(sourcePath);
  if (!image.resized) {
    const ext = path.extname(sourcePath).toLowerCase() || '.jpg';
    if (!PERSISTENT_COVER_EXTS.has(ext)) {
      const stat = await statSafe(sourcePath);
      const cacheKey = hashString([
        COVER_CACHE_VERSION,
        path.resolve(sourcePath),
        stat?.size || 0,
        stat?.mtimeMs || 0,
        image.metadata?.width || 0,
        image.metadata?.height || 0,
        maxImageDimension(),
      ].join('|'), 32);
      const targetPath = path.join(config.THUMBNAIL_CACHE_DIR, 'cover-webp', `${cacheKey}.webp`);
      const cached = await statSafe(targetPath);
      if (!cached?.isFile() || cached.size <= 0) {
        await resizeToWebpFile(sourcePath, targetPath, maxImageDimension());
      }
      return {
        filePath: targetPath,
        ext: '.webp',
        resized: true,
        metadata: image.metadata,
      };
    }
    return {
      filePath: sourcePath,
      ext,
      resized: false,
      metadata: image.metadata,
    };
  }
  return {
    filePath: image.filePath,
    ext: '.webp',
    resized: true,
    metadata: image.metadata,
  };
}

module.exports = {
  imageContentType,
  maxImageDimension,
  needsResize,
  persistentCoverFromBuffer,
  persistentCoverFromFile,
  readImageMetadata,
  streamableImage,
};
