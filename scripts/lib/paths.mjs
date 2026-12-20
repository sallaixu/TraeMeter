// 共享本机路径常量（Trae CN 用户数据目录）。
import os from 'node:os';
import path from 'node:path';

export const TRAE_DIR = path.join(os.homedir(), '.trae-cn');
export const EXTENSIONS_DIR = path.join(TRAE_DIR, 'extensions');
export const HOOK_META_PATH = path.join(TRAE_DIR, 'token-meter-hook.json');
