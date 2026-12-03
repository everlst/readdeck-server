const fs = require('fs').promises;
const fss = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { isIgnoredLibraryEntry } = require('./libraryIgnore');

const IMAGE_RE = /\.(avif|bmp|gif|jpe?g|png|webp)$/i;
const COVER_IMAGE_RE = /^cover.*\.(?:gif|jpe?g|png|webp)$/i;

function hashString(value, length = 16) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, length);
}

function safePath(base, ...segments) {
  const basePath = path.resolve(base);
  const resolved = path.resolve(basePath, ...segments);
  if (resolved !== basePath && !resolved.startsWith(basePath + path.sep)) {
    throw new Error('Path traversal detected');
  }
  return resolved;
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch (e) {
    return false;
  }
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf-8'));
  } catch (e) {
    return fallback;
  }
}

async function writeJson(filePath, data) {
  await ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tmp, filePath);
}

async function listDirSafe(dir) {
  try {
    return await fs.readdir(dir);
  } catch (e) {
    return [];
  }
}

async function statSafe(filePath) {
  try {
    return await fs.stat(filePath);
  } catch (e) {
    return null;
  }
}

function isImageFile(name) {
  return IMAGE_RE.test(name || '');
}

function isCoverFile(name) {
  return COVER_IMAGE_RE.test(path.basename(String(name || '')));
}

function imageExt(name) {
  const ext = path.extname(name || '').toLowerCase();
  return ext || '.jpg';
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[［【]/g, '[')
    .replace(/[］】]/g, ']')
    .replace(/[：]/g, ':')
    .replace(/巻/g, '卷')
    .replace(/[\s._\-–—~～·・/\\]+/g, '')
    .trim();
}

function parseVolumeNumberFromText(value) {
  const text = String(value || '').normalize('NFKC');
  const numberPattern = '0*([0-9]{1,3}(?:\\s*\\.\\s*[0-9]{1,2})?)';
  const patterns = [
    new RegExp(`[<〈《（(]\\s*${numberPattern}\\s*[>〉》）)]`),
    new RegExp(`(?:vol\\.?|volume)\\s*${numberPattern}\\s*(?:卷|巻|冊|册)?`, 'i'),
    new RegExp(`第\\s*${numberPattern}\\s*(?:卷|巻|冊|册)`, 'i'),
    new RegExp(`${numberPattern}\\s*(?:卷|巻|冊|册)`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const number = Number(match[1].replace(/\s+/g, ''));
    if (Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

function looksLikeLibraryMountSegment(name) {
  return /^(?:\d+|library\d*|comics\d*|manga\d*|漫画\d*|漫畫\d*)$/i
    .test(String(name || '').trim());
}

function resourceRootFromRelativePath(relativePath) {
  const parts = String(relativePath || '').split(/[\\/]/).filter(Boolean);
  while (parts.length > 1 && looksLikeLibraryMountSegment(parts[0])) {
    parts.shift();
  }
  return parts[0] || '';
}

function resourceSeriesRootRelativePath(relativePath) {
  const parts = String(relativePath || '').split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length > 1 && looksLikeLibraryMountSegment(parts[0])) {
    return path.join(parts[0], parts[1]);
  }
  return parts[0];
}

function naturalCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'zh-Hans-CN', {
    numeric: true,
    sensitivity: 'base',
  });
}

function unique(values) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const text = String(value || '').trim();
    const key = normalizeText(text);
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function hasChinese(text) {
  return /[\u3400-\u9fff]/.test(text || '');
}

function hasJapanese(text) {
  return /[\u3040-\u30ff]/.test(text || '');
}

function commandExists(command) {
  return new Promise(resolve => {
    execFile('which', [command], (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
      timeout: options.timeout || 120000,
      cwd: options.cwd,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        error.stdout = stdout;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function streamCommandToFile(command, args, outputFile, options = {}) {
  const { timeout = 120000, maxOutputBytes = 256 * 1024 * 1024, maxStderrBytes = 8192, cwd } = options;
  if (![timeout, maxOutputBytes, maxStderrBytes].every(n => Number.isSafeInteger(n) && n >= 0) || !timeout) {
    throw new RangeError('Invalid command limits');
  }
  const controller = new AbortController();
  const staging = `${outputFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = [];
  let stderrBytes = 0;
  child.stderr.on('data', chunk => {
    const take = Math.min(chunk.length, maxStderrBytes - stderrBytes);
    if (take > 0) {
      stderr.push(Buffer.from(chunk.subarray(0, take)));
      stderrBytes += take;
    }
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stderr.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(Object.assign(new Error(`${command} exited with ${signal || code}: ${Buffer.concat(stderr).toString()}`),
        { code: 'ERR_COMMAND_EXIT' }));
    });
  });
  let written = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      written += chunk.length;
      if (written > maxOutputBytes) callback(new Error('Command output limit exceeded'));
      else callback(null, chunk);
    },
  });
  const output = fss.createWriteStream(staging, { flags: 'wx' });
  let created = false;
  output.once('open', () => { created = true; });
  const copied = pipeline(child.stdout, limit, output, { signal: controller.signal });
  const timer = setTimeout(() => controller.abort(new Error('Command timed out')), timeout);
  // The command may close stdout and keep running, so abort both sides.
  controller.signal.addEventListener('abort', () => {
    child.kill('SIGKILL');
    child.stderr.destroy();
  }, { once: true });
  try {
    await Promise.all([exited, copied]);
    await fs.rename(staging, outputFile);
  } catch (error) {
    const failure = controller.signal.aborted ? controller.signal.reason : error;
    controller.abort();
    await Promise.allSettled([copied, exited]);
    if (created) await fs.rm(staging, { force: true });
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}

function isSafeArchiveEntry(entry) {
  return typeof entry === 'string' && entry.length > 0 && !/[\\\x00-\x1f]/.test(entry) &&
    !entry.startsWith('/') && !/^[a-z]:/i.test(entry) && !entry.split('/').includes('..');
}

async function assertSafeArchive(bsdtar, archivePath) {
  const options = { timeout: 180000, maxBuffer: 128 * 1024 * 1024 };
  const listing = await runCommand(bsdtar, ['-tvf', archivePath], options);
  const lines = listing.stdout ? listing.stdout.replace(/\n$/, '').split('\n') : [];
  if (!lines.every(line => /^[-d][rwxStTs-]{9}/.test(line))) {
    throw new Error('压缩包包含不支持的条目类型');
  }
  const { stdout } = await runCommand(bsdtar, ['-tf', archivePath], options);
  const entries = stdout ? stdout.replace(/\n$/, '').split('\n') : [];
  if (entries.length !== lines.length || !entries.every(isSafeArchiveEntry)) {
    throw new Error('压缩包包含无效路径');
  }
  return entries;
}

async function safeArchivePath(root, entry, { allowMissing = false, directory = false } = {}) {
  if (!isSafeArchiveEntry(entry)) throw new Error('无效的压缩包路径');
  const base = path.resolve(root);
  const target = safePath(base, entry);
  if (!(await fs.lstat(base)).isDirectory()) throw new Error('无效的解压目录');
  const realBase = await fs.realpath(base);
  const relative = path.relative(base, target);
  if (!relative && !directory) throw new Error('无效的压缩包文件');
  let current = base;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') break;
      throw error;
    }
    const validType = current !== target || directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
    if (!validType || await fs.realpath(current) !== path.join(realBase, path.relative(base, current))) {
      throw new Error('解压路径包含链接或不支持的文件类型');
    }
  }
  return target;
}

async function walkImages(rootDir, recursive = true) {
  const out = [];

  async function walk(dir) {
    const entries = await listDirSafe(dir);
    for (const entry of entries.sort(naturalCompare)) {
      if (isIgnoredLibraryEntry(entry)) continue;
      const fp = path.join(dir, entry);
      const stat = await fs.lstat(fp).catch(() => null);
      if (!stat) continue;
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory() && recursive) {
        await walk(fp);
      } else if (stat.isFile() && isImageFile(entry)) {
        out.push(fp);
      }
    }
  }

  await walk(rootDir);
  return out;
}

async function dirSize(dir) {
  let total = 0;
  const entries = await listDirSafe(dir);
  for (const entry of entries) {
    const fp = path.join(dir, entry);
    const stat = await fs.lstat(fp).catch(() => null);
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) total += await dirSize(fp);
    else total += stat.size;
  }
  return total;
}

module.exports = {
  IMAGE_RE,
  assertSafeArchive,
  commandExists,
  dirSize,
  ensureDir,
  hasChinese,
  hasJapanese,
  hashString,
  imageExt,
  isCoverFile,
  isImageFile,
  listDirSafe,
  looksLikeLibraryMountSegment,
  naturalCompare,
  normalizeText,
  parseVolumeNumberFromText,
  pathExists,
  readJson,
  resourceRootFromRelativePath,
  resourceSeriesRootRelativePath,
  runCommand,
  safePath,
  safeArchivePath,
  statSafe,
  streamCommandToFile,
  unique,
  walkImages,
  writeJson,
};
