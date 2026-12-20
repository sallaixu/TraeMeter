// 给 Trae CN 渲染包 @byted-icube/ai-modules-chat 打最小的流事件 hook：
// - 新版 StreamDomainService：在 handlerRegistry 分发事件前转发（真实对话主路径）；
// - 旧版 EventHandlerFactory.handle：兼容旧路径 / 其他窗口。
// v3 起不再使用端口 / WebSocket / VS Code 扩展：
// 注入的页面内运行时（page-runtime.js）在各自 Trae 窗口里直接计算指标并渲染悬浮胶囊与面板。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOOK_META_PATH } from './paths.mjs';

export const PATCH_VERSION = 3;
/** 已实测验证可正常打补丁的 Trae CN 版本 */
export const VERIFIED_TRAE_VERSION = '1.107.1';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_FILE = path.join(MODULE_DIR, 'page-runtime.js');

const RELATIVE_BUNDLE = path.join(
  'resources', 'app', 'node_modules', '@byted-icube',
  'ai-modules-chat', 'dist', 'index.mjs'
);
const MARK_START = `/* __TRAE_TOKEN_METER_HOOK_V${PATCH_VERSION}_START__ */`;
const MARK_END = `/* __TRAE_TOKEN_METER_HOOK_V${PATCH_VERSION}_END__ */`;
const HOOK_FN_NAME = '__TRAE_TOKEN_METER_HOOK__';
const HANDLE_RE = /handle\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=this\.resolveHandler\(\1\);/;
const REGISTRY_RE = /let ([A-Za-z_$][\w$]*)=this\.handlerRegistry\.getHandler\(([A-Za-z_$][\w$]*)\.event\);\1\?\1\.handle\(\2\.data,([A-Za-z_$][\w$]*)\)/;
const MARK_START_ANY_RE = /\/\* __TRAE_TOKEN_METER_HOOK_V\d+_START__ \*\//;
const MARK_END_ANY_RE = /\/\* __TRAE_TOKEN_METER_HOOK_V\d+_END__ \*\//;
const HOOK_BLOCK_RE = /\n?\/\* __TRAE_TOKEN_METER_HOOK_V\d+_START__ \*\/[\s\S]*?\/\* __TRAE_TOKEN_METER_HOOK_V\d+_END__ \*\/\n?/g;
const INSERTED_CALL_RE = /try\{globalThis\.__TRAE_TOKEN_METER_HOOK__&&globalThis\.__TRAE_TOKEN_METER_HOOK__\([^)]*\)\}catch\(_\)\{\}/g;

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function bundlePathOf(traeDir) {
  return path.join(traeDir, RELATIVE_BUNDLE);
}

function isValidTraeDir(dir) {
  if (!dir || typeof dir !== 'string') return false;
  try {
    return fs.statSync(bundlePathOf(dir)).isFile();
  } catch {
    return false;
  }
}

/** 通过运行中的 Trae 进程定位安装目录（仅 Windows） */
function detectTraeDirFromProcess() {
  if (process.platform !== 'win32') return '';
  const script = "(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'Trae*' } | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path)";
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 5000,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (res.status !== 0 || !res.stdout) return '';
  const exe = res.stdout.trim().split(/\r?\n/)[0].trim();
  if (!exe) return '';
  return path.dirname(exe);
}

/**
 * 定位 Trae CN 安装根目录（包含 resources/app/... 的目录）。
 * 优先级：显式参数 > 环境变量 TRAE_INSTALL_DIR > 运行中进程 > 常见安装路径。
 */
export function findTraeDir(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.TRAE_INSTALL_DIR) candidates.push(process.env.TRAE_INSTALL_DIR);
  const fromProcess = detectTraeDirFromProcess();
  if (fromProcess) candidates.push(fromProcess);
  const localPrograms = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Trae CN') : '';
  if (localPrograms) candidates.push(localPrograms);
  if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'Trae CN'));
  if (process.env['ProgramFiles(x86)']) candidates.push(path.join(process.env['ProgramFiles(x86)'], 'Trae CN'));

  for (const dir of candidates) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    if (isValidTraeDir(resolved)) {
      return { traeDir: resolved, bundlePath: bundlePathOf(resolved) };
    }
  }
  throw new Error(
    '未找到 Trae CN 安装目录（需包含 resources/app/node_modules/@byted-icube/ai-modules-chat/dist/index.mjs）。' +
    ' 注意：本项目仅支持 Trae CN，不支持国际版 Trae（安装目录结构与渲染包不同）。' +
    ' 可用 --trae-dir "<安装目录>" 或环境变量 TRAE_INSTALL_DIR 指定。'
  );
}

/**
 * 读取 Trae 版本号（resources/app/package.json 的 version 字段），读不到返回 ''。
 */
function readTraeVersion(traeDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(traeDir, 'resources', 'app', 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

/**
 * 版本检测结果：{ version, verified, warning }
 * version 为空视为无法读取，不告警；与已验证版本不一致时给出提示但不阻断补丁。
 */
export function checkTraeVersion(traeDir) {
  const version = readTraeVersion(traeDir);
  if (!version) return { version: '', verified: true, warning: '' };
  if (version === VERIFIED_TRAE_VERSION) {
    return { version, verified: true, warning: '' };
  }
  return {
    version,
    verified: false,
    warning: `当前 Trae 版本为 ${version}，本项目仅在 ${VERIFIED_TRAE_VERSION} 上验证过。` +
      '若渲染包结构已变化，补丁会因锚点找不到而安全中止；胶囊消失时重新执行 patch 即可。'
  };
}

function buildInsertedCall(varEvent, varPayload, varCtx) {
  return `try{globalThis.${HOOK_FN_NAME}&&globalThis.${HOOK_FN_NAME}(${varEvent},${varPayload},${varCtx})}catch(_){}`;
}

function readRuntimeSource() {
  try {
    const text = fs.readFileSync(RUNTIME_FILE, 'utf8');
    if (!text.trim()) throw new Error('page-runtime.js 为空');
    if (MARK_START_ANY_RE.test(text) || MARK_END_ANY_RE.test(text)) {
      throw new Error('page-runtime.js 不应包含补丁标记');
    }
    return text;
  } catch (err) {
    throw new Error(`读取页面运行时失败（${RUNTIME_FILE}）：${errorMessage(err)}`);
  }
}

function buildSnippet() {
  const runtime = readRuntimeSource();
  return `${MARK_START}\n${runtime}${runtime.endsWith('\n') ? '' : '\n'}${MARK_END}\n`;
}

function generatePatchedSource(source) {
  const handleMatches = source.match(new RegExp(HANDLE_RE.source, 'g')) || [];
  const registryMatches = source.match(new RegExp(REGISTRY_RE.source, 'g')) || [];
  if (handleMatches.length > 1) {
    throw new Error(`找到 ${handleMatches.length} 个 EventHandlerFactory.handle 片段（预期 1 个），已中止补丁`);
  }
  if (registryMatches.length > 1) {
    throw new Error(`找到 ${registryMatches.length} 个 StreamHandlerRegistry 分发片段（预期 1 个），已中止补丁`);
  }
  if (!handleMatches.length && !registryMatches.length) {
    throw new Error('未在 index.mjs 中找到可用的流事件分发入口（StreamHandlerRegistry / EventHandlerFactory），可能 Trae 版本已变化，已中止补丁');
  }
  let patched = source;

  if (handleMatches.length === 1) {
    const match = HANDLE_RE.exec(patched);
    const head = match[0].slice(0, match[0].indexOf('{') + 1);
    const tail = `let ${match[4]}=this.resolveHandler(${match[1]});`;
    const inserted = buildInsertedCall(match[1], match[2], match[3]);
    patched = patched.replace(HANDLE_RE, `${head}${inserted}${tail}`);
  }

  if (registryMatches.length === 1) {
    const match = REGISTRY_RE.exec(patched);
    const eventVar = match[2];
    const sessionVar = match[3];
    const inserted = `try{globalThis.${HOOK_FN_NAME}&&globalThis.${HOOK_FN_NAME}(${eventVar}.event,${eventVar}.data,{sessionId:${sessionVar}})}catch(_){}`;
    patched = patched.replace(REGISTRY_RE, `${inserted}${match[0]}`);
  }

  return `${patched}\n${buildSnippet()}`;
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function writeAtomic(file, text) {
  const tmp = `${file}.token-meter.tmp-${process.pid}-${Date.now()}.mjs`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    // 部分 Windows 场景下目标被占用时 rename 会失败，退化为直接覆盖
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    fs.writeFileSync(file, text, 'utf8');
  }
}

function checkSyntax(filePath) {
  const res = spawnSync(process.execPath, ['--check', filePath], {
    timeout: 30000,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(0, 4).join(' ');
    throw new Error(`补丁语法校验失败：${detail || 'node --check 未通过'}`);
  }
}

function backupPathOf(bundlePath) {
  return `${bundlePath}.token-meter.bak`;
}

function writeMeta(meta) {
  try {
    fs.mkdirSync(path.dirname(HOOK_META_PATH), { recursive: true });
    const tmp = `${HOOK_META_PATH}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, HOOK_META_PATH);
  } catch {
    // 元数据仅用于展示状态
  }
}

export function readMeta() {
  try {
    const parsed = JSON.parse(fs.readFileSync(HOOK_META_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 检测文件是否包含补丁标记（任意历史版本）。
 */
export function isPatchedText(text) {
  return typeof text === 'string' && MARK_START_ANY_RE.test(text) && MARK_END_ANY_RE.test(text);
}

/**
 * 移除补丁（优先用原始备份还原，失败时做精准文本回退）。
 */
export function unpatchTrae(options = {}) {
  const { traeDir, bundlePath } = findTraeDir(options.traeDir);
  const backupPath = backupPathOf(bundlePath);
  const current = readText(bundlePath);
  const patched = isPatchedText(current);
  if (!patched) {
    return { changed: false, patched: false, bundlePath, traeDir };
  }
  let restoredFrom = '';
  if (fs.existsSync(backupPath)) {
    const backup = readText(backupPath);
    if (!isPatchedText(backup)) {
      writeAtomic(bundlePath, backup);
      restoredFrom = backupPath;
      try { fs.unlinkSync(backupPath); } catch { /* ignore */ }
    }
  }
  if (!restoredFrom) {
    let text = current.replace(HOOK_BLOCK_RE, '\n');
    text = text.replace(INSERTED_CALL_RE, '');
    if (isPatchedText(text) || text.includes(HOOK_FN_NAME)) {
      throw new Error('未能安全移除补丁片段，请手动还原备份文件：' + backupPath);
    }
    const tmp = `${bundlePath}.token-meter.restore-${process.pid}-${Date.now()}.mjs`;
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      checkSyntax(tmp);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    writeAtomic(bundlePath, text);
  }
  writeMeta({ patched: false, traeDir, bundlePath, unpatchedAt: Date.now() });
  return { changed: true, patched: false, bundlePath, traeDir, restoredFrom: restoredFrom || 'surgical' };
}

/**
 * 给 Trae 渲染包打补丁（v3：页面内运行时，无端口）。
 * options: { traeDir?: string, force?: boolean }
 */
export function patchTrae(options = {}) {
  const { traeDir, bundlePath } = findTraeDir(options.traeDir);
  const backupPath = backupPathOf(bundlePath);
  const versionCheck = checkTraeVersion(traeDir);
  const current = readText(bundlePath);
  const meta = readMeta();

  if (isPatchedText(current)) {
    const samePatch = Boolean(meta) && meta.traeDir === traeDir && Number(meta.version) === PATCH_VERSION;
    if (samePatch && !options.force) {
      return {
        changed: false,
        alreadyPatched: true,
        traeDir,
        bundlePath,
        backupPath: fs.existsSync(backupPath) ? backupPath : null,
        version: PATCH_VERSION
      };
    }
    // 旧版补丁（如 v1/v2）/ --force：先还原再重打
    unpatchTrae({ traeDir });
  }

  const pristine = readText(bundlePath);
  if (isPatchedText(pristine)) {
    throw new Error('补丁移除失败，源文件仍包含补丁标记');
  }
  const patchedSource = generatePatchedSource(pristine);

  // 先写临时文件并做语法校验，确认无误再备份与覆盖
  const tmp = `${bundlePath}.token-meter.check-${process.pid}-${Date.now()}.mjs`;
  fs.writeFileSync(tmp, patchedSource, 'utf8');
  try {
    checkSyntax(tmp);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }

  const backup = fs.existsSync(backupPath) && !isPatchedText(readText(backupPath))
    ? readText(backupPath)
    : null;
  if (backup === null || backup !== pristine) {
    fs.writeFileSync(backupPath, pristine, 'utf8');
  }
  writeAtomic(bundlePath, patchedSource);

  const written = readText(bundlePath);
  const metaNext = {
    patched: true,
    version: PATCH_VERSION,
    traeDir,
    bundlePath,
    backupPath,
    backupSha256: sha256(pristine),
    patchedSha256: sha256(written),
    appliedAt: Date.now()
  };
  writeMeta(metaNext);
  return {
    changed: true,
    alreadyPatched: false,
    traeDir,
    bundlePath,
    backupPath,
    version: PATCH_VERSION,
    traeVersion: versionCheck.version,
    versionWarning: versionCheck.warning
  };
}

export function getHookStatus(options = {}) {
  let located = null;
  let locateError = '';
  try {
    located = findTraeDir(options.traeDir);
  } catch (err) {
    locateError = errorMessage(err);
  }
  const meta = readMeta();
  if (!located) {
    return { traeDir: null, bundlePath: null, patched: false, locateError, meta };
  }
  const { traeDir, bundlePath } = located;
  const backupPath = backupPathOf(bundlePath);
  let patched = false;
  let readError = '';
  try {
    patched = isPatchedText(readText(bundlePath));
  } catch (err) {
    readError = errorMessage(err);
  }
  const metaMatches = Boolean(meta && meta.traeDir === traeDir);
  const versionCheck = checkTraeVersion(traeDir);
  return {
    traeDir,
    bundlePath,
    patched,
    readError,
    backupPath: fs.existsSync(backupPath) ? backupPath : null,
    meta: metaMatches ? meta : null,
    version: metaMatches && meta ? meta.version || null : null,
    traeVersion: versionCheck.version,
    traeVersionVerified: versionCheck.verified,
    traeVersionWarning: versionCheck.warning
  };
}

export function describeHookError(err) {
  return errorMessage(err);
}
