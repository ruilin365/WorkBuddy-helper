// Unified local setup entry for WorkBuddy-helper (v1.9.0, pure Node.js ESM, zero deps).
// Flow:
//   1. Reuse existing valid credentials in config/ (unless --force)
//   2. Primary: official browser OAuth polling login (no F12, no client restart)
//   3. Fallback: local JSON file / clipboard / stdin import (no Git Bash)
//   4. Read-only probe: GET /activity/growth/streak (never redeems)
//   5. Generate sandbox-creds-WB2.txt (byte-compatible with make_cred_file.sh)
// Security invariant: never output accessToken, refreshToken, WB1 strings, or raw JSON.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CREDS_FILE_NAME,
  extractCredsFromPayload,
  inspectLocalCreds,
  readCreds,
  resolveConfigDir,
  writeCredFile,
  writeCreds,
} from './lib/cred_store.mjs';
import { API_DOMAIN, API_HOST, runOAuthLogin } from './oauth_login.mjs';

const TIERS = ['7d', '14d', '28d'];

function readClipboardText() {
  try {
    if (process.platform === 'win32') {
      return execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw'],
        { encoding: 'utf8', windowsHide: true, timeout: 10000 }
      ).trim();
    }
    if (process.platform === 'darwin') {
      return execFileSync('pbpaste', [], { encoding: 'utf8', timeout: 5000 }).trim();
    }
    return '';
  } catch {
    return '';
  }
}

function readStdinText() {
  try {
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

export async function probeCheckinRewards(creds, { fetchFn = fetch } = {}) {
  const token = String(creds?.token ?? '').trim();
  const uid = String(creds?.user_id ?? '').trim();
  if (!token || !uid) {
    return { ok: false, error: '凭证不完整，无法探活' };
  }
  const res = await fetchFn(`${API_HOST}/activity/growth/streak`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-User-Id': uid,
      'X-Domain': API_DOMAIN,
      Accept: 'application/json',
    },
  });
  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, error: `鉴权失败（HTTP ${res.status}）` };
  }
  if (!res.ok) {
    return { ok: false, status: res.status, error: `接口返回 HTTP ${res.status}` };
  }
  let json;
  try {
    json = await res.json();
  } catch {
    return { ok: false, status: res.status, error: '探活接口返回非 JSON 响应（可能遇到网关拦截）' };
  }
  if (json?.code !== 0) {
    return { ok: false, status: res.status, code: json?.code, error: `业务错误: ${json?.msg || 'unknown'}` };
  }
  const redemption = json?.data?.redemption_status || {};
  const tierStates = {};
  const available = [];
  for (const tier of TIERS) {
    const status = redemption[`tier_${tier}_status`] || 'unknown';
    tierStates[tier] = status;
    if (status === 'available') available.push(tier);
  }
  return {
    ok: true,
    status: res.status,
    tierStates,
    available,
  };
}

function importFromRawText(configDir, rawText, sourceLabel) {
  if (!rawText || !rawText.trim()) {
    return { ok: false, error: `${sourceLabel} 内容为空` };
  }
  const extracted = extractCredsFromPayload(rawText);
  if (!extracted.ok) {
    return { ok: false, error: `${sourceLabel} 解析失败: ${extracted.error}` };
  }
  const summary = writeCreds(configDir, extracted.creds);
  return { ok: true, summary, uidDerived: extracted.uidDerived };
}

export async function runSetup(options = {}) {
  const {
    configDir,
    outPath,
    force = false,
    noOpen = false,
    skipOAuth = false,
    skipProbe = false,
    importFile,
    importClipboard = false,
    importStdin = false,
    oauthFn = runOAuthLogin,
    probeFn = probeCheckinRewards,
    readClipboardFn = readClipboardText,
    readStdinFn = readStdinText,
    fetchFn = fetch,
    logFn = console.log,
  } = options;

  const targetConfigDir = resolveConfigDir(configDir);
  let credSource = 'existing';

  // Step 1: Check reusable local creds unless forced or explicit import requested
  const explicitImport = Boolean(importFile || importClipboard || importStdin);
  if (!force && !explicitImport) {
    const local = inspectLocalCreds(targetConfigDir);
    if (local.ok) {
      logFn(
        `==> 复用本地有效凭证 (uid=${local.summary.uidMasked}, token_len=${local.summary.tokenLen}, expires=${local.summary.expiresAt}, days_left=${local.summary.daysLeft})`
      );
      credSource = 'reused';
    } else {
      logFn(`==> 本地凭证不可复用（${local.reason}），进入取证流程...`);
      credSource = 'needed';
    }
  } else {
    credSource = 'needed';
  }

  // Step 2: Acquire credentials (OAuth primary -> local import fallback)
  if (credSource === 'needed') {
    let acquired = false;
    let lastErr = '';

    if (explicitImport) {
      const label = importFile ? '本地文件' : importClipboard ? '剪贴板' : '标准输入';
      let rawText;
      if (importFile) {
        const resolvedImport = path.resolve(importFile);
        if (!fs.existsSync(resolvedImport)) {
          throw new Error(`未找到导入文件: ${resolvedImport}`);
        }
        rawText = fs.readFileSync(resolvedImport, 'utf8');
      } else {
        rawText = importClipboard ? readClipboardFn() : readStdinFn();
      }
      const imported = importFromRawText(targetConfigDir, rawText, label);
      if (!imported.ok) {
        throw new Error(imported.error);
      }
      logFn(
        `OK: 已从${label}导入凭证 (uid=${imported.summary.uidMasked}, token_len=${imported.summary.tokenLen}, expires=${imported.summary.expiresAt}, days_left=${imported.summary.daysLeft})`
      );
      credSource = 'import';
      acquired = true;
    }

    if (!acquired && !skipOAuth) {
      try {
        logFn('==> [主力通道] 启动官方浏览器 OAuth 授权登录（免 F12、免重启客户端）...');
        await oauthFn({ configDir: targetConfigDir, noOpen, fetchFn, logFn });
        credSource = 'oauth';
        acquired = true;
      } catch (err) {
        lastErr = err?.message || 'OAuth 登录失败';
        logFn(`==> OAuth 登录未完成: ${lastErr}`);
      }
    }

    if (!acquired) {
      throw new Error(
        `${lastErr || '未获取有效凭证'}。可使用兜底导入：\n` +
          `  node scripts/wb_setup.mjs --import-file <json路径>\n` +
          `  node scripts/wb_setup.mjs --import-clipboard`
      );
    }
  }

  // Step 3: Read-only probe against /activity/growth/streak
  const loaded = readCreds(targetConfigDir);
  if (!loaded.ok) {
    throw new Error(`读取凭证失败: ${loaded.error}`);
  }
  let probeResult = { ok: true, skipped: true };
  if (!skipProbe) {
    logFn('==> 正在只读探活 checkin_rewards（GET /activity/growth/streak，不兑换）...');
    probeResult = await probeFn(loaded.creds, { fetchFn });
    if (!probeResult.ok) {
      throw new Error(`凭证只读探活失败: ${probeResult.error}`);
    }
    const tierDesc = TIERS.map((t) => `${t}:${probeResult.tierStates[t] || 'unknown'}`).join(' ');
    logFn(`OK: 接口探活正常 (${tierDesc})`);
    if (probeResult.available?.length > 0) {
      logFn(`==> 提示：以下梯队可兑换（脚本不会自动兑换，请手动到成长中心领取）: ${probeResult.available.join(', ')}`);
    }
  }

  // Step 4: Write sandbox-creds-WB2.txt
  const credFile = writeCredFile(targetConfigDir, outPath);
  logFn(`OK: 凭证文件已生成: ${credFile.outPath}`);
  logFn(`==> 脱敏摘要: source=${credSource} uid=${credFile.uidMasked} token_len=${credFile.tokenLen} expires=${credFile.expiresAt} days_left=${credFile.daysLeft}`);
  logFn(`==> 请将上述 .txt 文件原样上传到资料库「我的资料」根目录，文件名保持: ${CREDS_FILE_NAME}`);

  return {
    ok: true,
    credSource,
    probeResult,
    credFile,
  };
}

function parseCliArgs(argv) {
  const opts = {
    force: false,
    noOpen: false,
    skipOAuth: false,
    skipProbe: false,
    importClipboard: false,
    importStdin: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') opts.force = true;
    else if (arg === '--no-open') opts.noOpen = true;
    else if (arg === '--skip-oauth') opts.skipOAuth = true;
    else if (arg === '--skip-probe') opts.skipProbe = true;
    else if (arg === '--import-clipboard') opts.importClipboard = true;
    else if (arg === '--import-stdin') opts.importStdin = true;
    else if (arg === '--import-file') {
      if (!argv[i + 1]) throw new Error('参数 --import-file 缺少文件路径');
      opts.importFile = argv[++i];
    } else if (arg === '--config-dir') {
      if (!argv[i + 1]) throw new Error('参数 --config-dir 缺少目录路径');
      opts.configDir = argv[++i];
    } else if (arg === '--out') {
      if (!argv[i + 1]) throw new Error('参数 --out 缺少输出路径');
      opts.outPath = argv[++i];
    } else if (arg === '-h' || arg === '--help') opts.help = true;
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
    console.log(
      [
        '用法: node scripts/wb_setup.mjs [选项]',
        '  --force             强制重新取证（忽略本地已有凭证）',
        '  --no-open           不自动弹出浏览器，仅打印登录链接',
        '  --skip-oauth        跳过浏览器 OAuth',
        '  --skip-probe        跳过只读探活',
        '  --import-file <p>   兜底：从本地 JSON 文件导入凭证',
        '  --import-clipboard  兜底：从系统剪贴板导入凭证 JSON',
        '  --import-stdin      兜底：从 stdin 导入凭证 JSON',
        '  --config-dir <dir>  自定义凭证目录（默认 $WB_CONFIG_DIR 或 <skill>/config）',
        '  --out <path>        自定义输出凭证文件路径',
      ].join('\n')
    );
    process.exit(0);
  }
  runSetup(opts).catch((err) => {
    console.error(`ERR: ${err?.message || '初始化失败'}`);
    process.exit(1);
  });
}
