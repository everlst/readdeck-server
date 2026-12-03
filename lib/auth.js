const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('./runtimePaths');
const store = require('./settingsStore');
const users = require('./userStore');
const REVOKED_FILE = path.join(CONFIG_DIR, 'revoked-tokens.json');
let revokedCache;

function readRevocations() {
  let stat;
  try { stat = fs.statSync(REVOKED_FILE); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    revokedCache = undefined;
    return {};
  }
  if (revokedCache?.mtimeMs === stat.mtimeMs && revokedCache.size === stat.size && revokedCache.ino === stat.ino) {
    return revokedCache.records;
  }
  const records = JSON.parse(fs.readFileSync(REVOKED_FILE, 'utf8'));
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('无效的会话吊销记录');
  revokedCache = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, records };
  return records;
}

function tokenSessionId(token, { jti }) {
  if (typeof jti === 'string' && jti.length > 0 && jti.length <= 128) return jti;
  return 'sha256:' + crypto.createHash('sha256').update(token).digest('hex');
}

function createToken(user = users.get('admin'), { jti = crypto.randomUUID() } = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ sub: user.id, version: user.version,
    iat: Date.now(), jti })).toString('base64url');
  const signature = crypto.createHmac('sha256', store.secrets().signingKey).update(header + '.' + body).digest('base64url');
  return header + '.' + body + '.' + signature;
}
function verifyToken(token) {
  try {
    if (typeof token !== 'string' || token.length > 4096) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return null;
    const [header, body, signature] = parts;
    if (JSON.parse(Buffer.from(header, 'base64url')).alg !== 'HS256') return null;
    const expected = crypto.createHmac('sha256', store.secrets().signingKey).update(header + '.' + body).digest();
    const supplied = Buffer.from(signature, 'base64url');
    if (signature !== supplied.toString('base64url') || expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url'));
    if (payload.exp !== undefined && (!Number.isFinite(payload.exp) || payload.exp <= Date.now())) return null;
    const id = tokenSessionId(token, payload);
    const records = readRevocations();
    // Pre-upgrade revocations used the bare sha256 key for a token without a jti.
    if (Object.hasOwn(records, 'jti:' + id) || (id.startsWith('sha256:') && Object.hasOwn(records, id))) return null;
    const user = users.get(payload.sub);
    if (!user?.enabled || payload.version !== user.version) return null;
    return { ...payload, ...users.publicUser(user) };
  } catch { return null; }
}

function revokeToken(token) {
  const payload = verifyToken(token);
  if (!payload) return false;

  const versions = new Map(users.all().map(user => [user.id, user.version]));
  const entries = Object.entries(readRevocations())
    .filter(([, record]) => versions.has(record.sub) && versions.get(record.sub) === record.version);
  const records = Object.fromEntries(entries);
  const id = tokenSessionId(token, payload);
  const key = id.startsWith('sha256:') ? id : 'jti:' + id;
  records[key] = { sub: payload.sub, version: payload.version, revokedAt: Date.now() };
  const temp = REVOKED_FILE + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(records)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, REVOKED_FILE);
    revokedCache = undefined;
  } finally { fs.rmSync(temp, { force: true }); }
  return true;
}

async function login(username, password) {
  const user = users.all().find(u => u.username === username && u.enabled);
  if (!user || !await store.checkPassword(password, user.password)) return null;
  return { token: createToken(user), ...users.publicUser(user) };
}
module.exports = { createToken, verifyToken, revokeToken, tokenSessionId, login };
