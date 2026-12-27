// Official browser OAuth polling login for WorkBuddy CN (https://www.workbuddy.cn).
// Zero external dependencies, pure Node.js ESM.
// Security invariant: never log accessToken, refreshToken, WB1 strings, or raw JSON.

import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveConfigDir, writeCreds } from './lib/cred_store.mjs';

export const API_HOST = 'https://www.workbuddy.cn';
export const API_DOMAIN = 'www.workbuddy.cn';
export const USER_AGENT = 'WorkBuddy/5.5.2';
export const POLL_INTERVAL_MS = 2000;
export const ACCOUNT_POLL_INTERVAL_MS = 1500;
export const TOKEN_TIMEOUT_MS = 5 * 60 * 1000;
export const ACCOUNT_TIMEOUT_MS = 60 * 1000;

export const CODE_TOKEN_PENDING = 11217;
export const CODE_ACCOUNT_PENDING = 12151;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isSafeHttpsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === API_DOMAIN || host.endsWith(`.${API_DOMAIN}`);
  } catch {
    return false;
  }
}

export function openBrowser(url) {
  if (!isSafeHttpsUrl(url)) {
    return false;
  }
  const ignoreErr = () => {};
  if (process.platform === 'win32') {
    const safeUrl = url.replace(/'/g, "''");
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', `Start-Process -FilePath '${safeUrl}'`],
      { windowsHide: true },
      ignoreErr
    );
    return true;
  }
  if (process.platform === 'darwin') {
    execFile('open', [url], ignoreErr);
    return true;
  }
  execFile('xdg-open', [url], ignoreErr);
  return true;
}

async function parseJsonSafe(res, label) {
  if (!res.ok) {
    throw new Error(`${label} HTTP 异常: status=${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`${label} 返回非 JSON 响应`);
  }
}

export async function createAuthState({ fetchFn = fetch } = {}) {
  const res = await fetchFn(`${API_HOST}/v2/plugin/auth/state?platform=workbuddy`, {
    method: 'POST',
    headers: {
      'X-Domain': API_DOMAIN,
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
      'User-Agent': USER_AGENT,
    },
  });
  const json = await parseJsonSafe(res, 'auth/state');
  if (json?.code !== 0 || !json?.data?.state || !json?.data?.authUrl) {
    throw new Error(`auth/state 失败: code=${json?.code ?? 'unknown'} msg=${String(json?.msg ?? '').slice(0, 120)}`);
  }
  return {
    state: String(json.data.state),
    authUrl: String(json.data.authUrl),
  };
}

export async function pollToken(
  state,
  { fetchFn = fetch, timeoutMs = TOKEN_TIMEOUT_MS, pollIntervalMs = POLL_INTERVAL_MS, sleepFn = sleep } = {}
) {
  const deadline = Date.now() + timeoutMs;
  const encodedState = encodeURIComponent(state);
  while (Date.now() < deadline) {
    const res = await fetchFn(`${API_HOST}/v2/plugin/auth/token?state=${encodedState}`, {
      headers: {
        'X-Domain': API_DOMAIN,
        'User-Agent': USER_AGENT,
      },
    });
    const json = await parseJsonSafe(res, 'auth/token');
    if (json?.code === 0 && json?.data?.accessToken && json?.data?.refreshToken) {
      return {
        accessToken: String(json.data.accessToken).trim(),
        refreshToken: String(json.data.refreshToken).trim(),
        expiresIn: json.data.expiresIn,
        refreshExpiresIn: json.data.refreshExpiresIn,
        domain: json.data.domain || API_DOMAIN,
      };
    }
    if (json?.code !== CODE_TOKEN_PENDING) {
      throw new Error(`auth/token 异常: code=${json?.code ?? 'unknown'} msg=${String(json?.msg ?? '').slice(0, 120)}`);
    }
    await sleepFn(pollIntervalMs);
  }
  throw new Error('等待浏览器登录超时（5 分钟）');
}

export async function pollAccount(
  state,
  accessToken,
  { fetchFn = fetch, timeoutMs = ACCOUNT_TIMEOUT_MS, pollIntervalMs = ACCOUNT_POLL_INTERVAL_MS, sleepFn = sleep } = {}
) {
  const deadline = Date.now() + timeoutMs;
  const encodedState = encodeURIComponent(state);
  while (Date.now() < deadline) {
    const res = await fetchFn(`${API_HOST}/v2/plugin/login/account?state=${encodedState}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'X-Domain': API_DOMAIN,
        'User-Agent': USER_AGENT,
      },
    });
    const json = await parseJsonSafe(res, 'login/account');
    if (json?.code === 0 && json?.data?.uid) {
      return {
        uid: String(json.data.uid).trim(),
      };
    }
    if (json?.code !== CODE_ACCOUNT_PENDING) {
      throw new Error(`login/account 异常: code=${json?.code ?? 'unknown'} msg=${String(json?.msg ?? '').slice(0, 120)}`);
    }
    await sleepFn(pollIntervalMs);
  }
  throw new Error('获取账号 uid 超时（60 秒）');
}

export async function runOAuthLogin(options = {}) {
  const {
    configDir,
    noOpen = false,
    openBrowserFn = openBrowser,
    fetchFn = fetch,
    logFn = console.log,
    sleepFn = sleep,
    tokenTimeoutMs = TOKEN_TIMEOUT_MS,
    accountTimeoutMs = ACCOUNT_TIMEOUT_MS,
    pollIntervalMs = POLL_INTERVAL_MS,
    accountPollIntervalMs = ACCOUNT_POLL_INTERVAL_MS,
  } = options;

  const targetConfigDir = resolveConfigDir(configDir);
  const { state, authUrl } = await createAuthState({ fetchFn });

  logFn('==> 正在打开浏览器官方登录页，请使用 WorkBuddy 账号扫码或确认登录...');
  logFn(`==> 如未自动弹出，请手动打开: ${authUrl}`);
  if (!noOpen) {
    openBrowserFn(authUrl);
  }

  const tokenData = await pollToken(state, {
    fetchFn,
    timeoutMs: tokenTimeoutMs,
    pollIntervalMs,
    sleepFn,
  });
  const accountData = await pollAccount(state, tokenData.accessToken, {
    fetchFn,
    timeoutMs: accountTimeoutMs,
    pollIntervalMs: accountPollIntervalMs,
    sleepFn,
  });

  const summary = writeCreds(targetConfigDir, {
    token: tokenData.accessToken,
    refresh_token: tokenData.refreshToken,
    user_id: accountData.uid,
  });

  logFn(
    `OK: 登录成功并已写入凭证 (uid=${summary.uidMasked}, token_len=${summary.tokenLen}, expires=${summary.expiresAt}, days_left=${summary.daysLeft})`
  );
  return summary;
}

function parseCliArgs(argv) {
  const opts = { noOpen: false, configDir: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') {
      opts.noOpen = true;
    } else if (arg === '--config-dir') {
      if (!argv[i + 1]) throw new Error('参数 --config-dir 缺少目录路径');
      opts.configDir = argv[++i];
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    }
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERR: ${err?.message || '参数解析失败'}`);
    process.exit(1);
  }
  if (opts.help) {
    console.log('用法: node scripts/oauth_login.mjs [--no-open] [--config-dir <dir>]');
    process.exit(0);
  }
  runOAuthLogin(opts).catch((err) => {
    console.error(`ERR: ${err?.message || 'OAuth 登录失败'}`);
    process.exit(1);
  });
}
