#!/usr/bin/env node
// Trae Token Meter CLI：给 Trae 渲染包打/还原流事件 hook 补丁（v3：页面内自渲染浮层，无端口）。

import {
  patchTrae,
  unpatchTrae,
  getHookStatus,
  VERIFIED_TRAE_VERSION
} from './lib/trae-hook.mjs';

/** Node 引擎版本检查（低于要求时给出明确提示而非让用户面对莫名的语法报错） */
function checkNodeEngine() {
  const required = 22;
  const major = Number(process.versions.node.split('.')[0]);
  if (major < required) {
    console.error(`当前 Node.js 版本为 ${process.versions.node}，本项目要求 Node ${required}+。`);
    console.error('请升级 Node.js 后重试：https://nodejs.org/');
    process.exit(1);
  }
}

function printVersionWarning(warning) {
  if (warning) console.warn(`⚠ ${warning}`);
}

function readFlag(args, name) {
  const idx = args.indexOf(name);
  if (idx < 0) return '';
  const next = args[idx + 1];
  return next && !next.startsWith('--') ? next : '';
}

function parseOptions(args) {
  return {
    traeDir: readFlag(args, '--trae-dir') || undefined,
    force: args.includes('--force')
  };
}

function printPatchResult(result) {
  if (result.alreadyPatched) {
    console.log('TraeMeter 插件已安装，无需重复安装。如需重装，可加 --force。');
    printVersionWarning(result.versionWarning);
    return;
  }
  if (!result.changed) {
    console.log('未做任何改动。');
    return;
  }
  console.log('TraeMeter 插件已安装。');
  printVersionWarning(result.versionWarning);
  console.log('请完全退出并重新启动 Trae CN 使插件生效。');
}

function cmdHookStatus(args) {
  const hook = getHookStatus({ traeDir: readFlag(args, '--trae-dir') || undefined });
  const payload = {
    traeDir: hook.traeDir,
    bundlePath: hook.bundlePath,
    patched: hook.patched,
    version: hook.version,
    backupPath: hook.backupPath,
    locateError: hook.locateError || '',
    traeVersion: hook.traeVersion || '',
    traeVersionVerified: hook.traeVersionVerified !== false
  };
  if (args.includes('--json')) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(`Trae 安装目录: ${hook.traeDir || `未定位（${hook.locateError || '未知'}）`}`);
  if (hook.traeVersion) {
    console.log(`Trae 版本: ${hook.traeVersion}${hook.traeVersionVerified ? '' : `（已验证版本: ${VERIFIED_TRAE_VERSION}）`}`);
    printVersionWarning(hook.traeVersionWarning);
  }
  console.log(`插件状态: ${hook.patched ? '已安装' : '未安装'}`);
}

function printHelp() {
  console.log(`TraeMeter —— Trae CN 上下文使用率与输出速度

在 Trae 内注入 TraeMeter 插件：
每个 Trae 窗口各自计算指标，并在页面右下角渲染可拖动的悬浮胶囊/详情面板。
多窗口互不影响，所有数据仅在本机处理。
仓库：https://github.com/sallaixu/TraeMeter.git

用法:
  trae-meter setup [--trae-dir <目录>]            首次安装
  trae-meter patch [--trae-dir <目录>] [--force]  安装/重装插件
  trae-meter unpatch [--trae-dir <目录>]          卸载插件
  trae-meter hook-status [--json] [--trae-dir <目录>]  查看插件状态
  （未全局安装时，把 trae-meter 换成 node scripts/token-meter.mjs 即可）

说明:
  - 安装或卸载后需「完全退出并重新启动 Trae CN」生效。
  - Trae 自动更新会使插件失效，重新执行 patch 并重启即可。`);
}

function main() {
  checkNodeEngine();
  const argv = process.argv.slice(2);
  const first = argv[0];
  const cmd = !first || first.startsWith('-') ? 'help' : first;
  const args = !first || first.startsWith('-') ? argv : argv.slice(1);

  switch (cmd) {
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      return;

    case 'setup':
    case 'patch': {
      const result = patchTrae(parseOptions(args));
      printPatchResult(result);
      return;
    }

    case 'unpatch': {
      const result = unpatchTrae(parseOptions(args));
      if (result.changed) {
        console.log('TraeMeter 插件已卸载。');
        console.log('请完全退出并重新启动 Trae CN 使卸载生效。');
      } else {
        console.log('未发现已安装的插件，无需卸载。');
      }
      return;
    }

    case 'hook-status': {
      cmdHookStatus(args);
      return;
    }

    default:
      printHelp();
      process.exitCode = 1;
  }
}

try {
  main();
} catch (err) {
  console.error(`trae-token-meter 出错: ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
}
