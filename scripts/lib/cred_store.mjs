// Pure Node.js (ESM, zero dependencies) credential store for WorkBuddy-helper.
// Maintains byte-level compatibility with scripts/import_manual.sh,
// scripts/export_creds.sh, and scripts/make_cred_file.sh.
// Security invariant: never expose accessToken, refreshToken, WB1 strings,
// or raw credential JSON in stdout, stderr, logs, or error messages.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CREDS_WARNING = '重要凭证，切勿分享和发给别人！！！';
export const CREDS_ID = 'sandbox-creds-WB2';
export const CREDS_FILE_NAME = `${CREDS_WARNING}${CREDS_ID}.txt`;
export const MIN_VALID_SECONDS = 86400;

const CRED_FILES = ['token', 'user_id', 'refresh_token'];
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const SKILL_ROOT = path.resolve(__dirname, '..', '..');

export function resolveConfigDir(customDir) {
  if (customDir && String(customDir).trim()) {
    return path.resolve(String(customDir).trim());
  }
  if (process.env.WB_CONFIG_DIR && process.env.WB_CONFIG_DIR.trim()) {
    return path.resolve(process.env.WB_CONFIG_DIR.trim());
  }
  return path.join(SKILL_ROOT, 'config');
}

export function maskUid(uid) {
  const s = String(uid ?? '').trim();
  if (!s || s.length <= 8) return '***';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(decoded);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

export function formatLocalDate(epochSeconds) {
  const d = new Date(epochSeconds * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function redactTokenSummary({ token, refresh_token, user_id, exp }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const expNum = Number.isFinite(exp) ? exp : 0;
  const remainingSec = expNum > 0 ? expNum - nowSec : 0;
  return {
    uidMasked: maskUid(user_id),
    tokenLen: typeof token === 'string' ? token.length : 0,
    refreshTokenLen: typeof refresh_token === 'string' ? refresh_token.length : 0,
    exp: expNum || null,
    expiresAt: expNum > 0 ? formatLocalDate(expNum) : null,
    daysLeft: remainingSec > 0 ? Math.floor(remainingSec / 86400) : 0,
  };
}

/**
 * Recursively extracts token, refresh_token, and user_id from supported JSON shapes:
 * 1. Flat: { token, user_id, refresh_token }
 * 2. API response: { code: 0, data: { accessToken, refreshToken, uid? } }
 * 3. Desktop info: { auth: { accessToken, refreshToken }, account: { uid } }
 */
export function extractCredsFromPayload(input, { nowSec = Math.floor(Date.now() / 1000), minValidSeconds = MIN_VALID_SECONDS } = {}) {
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch {
      return { ok: false, error: '输入不是合法 JSON（应包含 accessToken 和 refreshToken）' };
    }
  }
  if (!data || typeof data !== 'object') {
    return { ok: false, error: '输入不是合法 JSON 对象' };
  }

  const found = {};
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
      const kl = k.toLowerCase();
      if (kl === 'accesstoken' || kl === 'token') {
        if (typeof v === 'string' && !('tok' in found)) {
          found.tok = v.trim();
        } else if (v && typeof v === 'object') {
          found.tokEnv = true;
        } else {
          walk(v);
        }
      } else if (kl === 'refreshtoken' || kl === 'refresh_token') {
        if (typeof v === 'string' && !('rt' in found)) {
          found.rt = v.trim();
        } else if (v && typeof v === 'object') {
          found.rtEnv = true;
        } else {
          walk(v);
        }
      } else if ((kl === 'uid' || kl === 'user_id') && typeof v === 'string' && !('uid' in found)) {
        found.uid = v.trim();
      } else {
        walk(v);
      }
    }
  };
  walk(data);

  if (found.tokEnv || found.rtEnv) {
    return {
      ok: false,
      error: '检测到加密信封（$wbEncrypted），无法直接导入明文凭证',
    };
  }

  const token = found.tok || '';
  const refresh_token = found.rt || '';
  let user_id = found.uid || '';
  let uidDerived = false;

  const missing = [];
  if (!token) missing.push('accessToken');
  if (!refresh_token) missing.push('refreshToken');
  if (missing.length > 0) {
    return { ok: false, error: `JSON 中缺少必需字段: ${missing.join(', ')}` };
  }

  const payload = decodeJwtPayload(token);
  if (!payload) {
    return { ok: false, error: 'accessToken 不是合法的三段式 JWT' };
  }
  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp <= 0) {
    return { ok: false, error: '无法解析 token 有效期（exp 字段缺失或非法）' };
  }
  if (!user_id && payload.sub != null) {
    user_id = String(payload.sub).trim();
    if (user_id) uidDerived = true;
  }
  if (!user_id) {
    return { ok: false, error: '无法确定 uid（JSON 中无 uid，且 token payload 无 sub）' };
  }
  if (exp - nowSec < minValidSeconds) {
    return { ok: false, error: 'token 已过期或剩余有效期不足 1 天' };
  }

  return {
    ok: true,
    creds: { token, user_id, refresh_token },
    exp,
    uidDerived,
    summary: redactTokenSummary({ token, refresh_token, user_id, exp }),
  };
}

export function readCreds(configDir) {
  const dir = resolveConfigDir(configDir);
  const missing = [];
  const creds = {};

  for (const name of CRED_FILES) {
    const filePath = path.join(dir, name);
    if (!fs.existsSync(filePath)) {
      missing.push(name);
      continue;
    }
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) {
      missing.push(name);
      continue;
    }
    creds[name] = content;
  }

  if (missing.length > 0) {
    return { ok: false, configDir: dir, missing, error: `缺少或为空: ${missing.join(', ')}` };
  }

  return { ok: true, configDir: dir, creds };
}

export function inspectLocalCreds(configDir, { nowSec = Math.floor(Date.now() / 1000), minValidSeconds = MIN_VALID_SECONDS } = {}) {
  const loaded = readCreds(configDir);
  if (!loaded.ok) {
    return { ok: false, configDir: loaded.configDir, reason: 'missing', error: loaded.error };
  }
  const payload = decodeJwtPayload(loaded.creds.token);
  if (!payload || !Number.isFinite(Number(payload.exp))) {
    return { ok: false, configDir: loaded.configDir, reason: 'invalid_jwt', error: '本地 token 不是合法 JWT' };
  }
  const exp = Number(payload.exp);
  const summary = redactTokenSummary({ ...loaded.creds, exp });
  if (exp - nowSec <= minValidSeconds) {
    return { ok: false, configDir: loaded.configDir, reason: 'expiring', summary, error: '本地 token 已过期或剩余不足 1 天' };
  }
  return { ok: true, configDir: loaded.configDir, reason: 'valid', summary };
}

/**
 * Writes token, user_id, refresh_token to configDir with mode 0o600 and no trailing newline
 * (matching scripts/import_manual.sh byte-for-byte).
 */
export function writeCreds(configDir, inputCreds, { validateExpiry = true, nowSec = Math.floor(Date.now() / 1000), minValidSeconds = MIN_VALID_SECONDS } = {}) {
  const dir = resolveConfigDir(configDir);
  const token = String(inputCreds?.token ?? inputCreds?.accessToken ?? '').trim();
  const refresh_token = String(inputCreds?.refresh_token ?? inputCreds?.refreshToken ?? '').trim();
  let user_id = String(inputCreds?.user_id ?? inputCreds?.uid ?? '').trim();

  if (!token || !refresh_token) {
    throw new Error('写入凭证失败: token 或 refresh_token 为空');
  }

  const payload = decodeJwtPayload(token);
  if (!payload) {
    throw new Error('写入凭证失败: accessToken 不是合法 JWT');
  }
  const exp = Number(payload.exp);
  if (!Number.isFinite(exp) || exp <= 0) {
    throw new Error('写入凭证失败: 无法解析 token 有效期');
  }
  if (!user_id && payload.sub != null) {
    user_id = String(payload.sub).trim();
  }
  if (!user_id) {
    throw new Error('写入凭证失败: 缺少 user_id');
  }
  if (validateExpiry && exp - nowSec < minValidSeconds) {
    throw new Error('写入凭证失败: token 已过期或剩余有效期不足 1 天');
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entries = [
    ['token', token],
    ['user_id', user_id],
    ['refresh_token', refresh_token],
  ];
  for (const [name, value] of entries) {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, value, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // chmod may be a no-op on Windows filesystems
    }
  }

  return {
    configDir: dir,
    ...redactTokenSummary({ token, refresh_token, user_id, exp }),
  };
}

/**
 * Encodes credentials into WB1:<base64> matching Python's default json.dumps(cred)
 * format used by scripts/export_creds.sh (key order: token, user_id, refresh_token;
 * separators: ", " and ": ").
 */
export function encodeWb1Line(creds) {
  const token = String(creds?.token ?? '').trim();
  const user_id = String(creds?.user_id ?? '').trim();
  const refresh_token = String(creds?.refresh_token ?? '').trim();
  if (!token || !user_id || !refresh_token) {
    throw new Error('生成 WB1 凭证串失败: 凭证字段不完整');
  }
  // Match Python json.dumps(dict) exact spacing and key order
  const json = `{"token": ${JSON.stringify(token)}, "user_id": ${JSON.stringify(user_id)}, "refresh_token": ${JSON.stringify(refresh_token)}}`;
  return `WB1:${Buffer.from(json, 'utf8').toString('base64')}`;
}

export function writeCredFile(configDir, outPath) {
  const loaded = readCreds(configDir);
  if (!loaded.ok) {
    throw new Error(`无法生成凭证文件: ${loaded.error}`);
  }
  const wb1Line = encodeWb1Line(loaded.creds);
  const targetPath = outPath ? path.resolve(outPath) : path.join(loaded.configDir, CREDS_FILE_NAME);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const content = `${CREDS_WARNING}\n${wb1Line}\n`;
  fs.writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // chmod may be a no-op on Windows filesystems
  }

  const payload = decodeJwtPayload(loaded.creds.token);
  const summary = redactTokenSummary({ ...loaded.creds, exp: Number(payload?.exp) });
  return {
    outPath: targetPath,
    fileName: path.basename(targetPath),
    warning: CREDS_WARNING,
    credsId: CREDS_ID,
    ...summary,
  };
}
