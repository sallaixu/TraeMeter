<div align="center">

<img src="./assets/icon.svg" width="72" alt="TraeMeter" />

# TraeMeter

**Trae CN（TraeCode）页面内悬浮监控 —— 实时查看 Agent 对话的上下文使用率与 Token 输出速度**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-blue.svg)](#环境要求)
[![Trae CN](https://img.shields.io/badge/Trae%20CN-1.107.1-orange.svg)](#环境要求)

</div>

---

## 简介

TraeMeter 在每个 Trae CN 窗口右下角渲染一个悬浮监控胶囊，实时显示当前 Agent 对话的：

- **上下文使用率** —— 与 Trae 内置算法一致，直观了解上下文还剩多少
- **Token 输出速度** —— 流式解码 tok/s，感知模型响应快慢
- **Token 用量明细** —— 输入 / 输出 / 缓存读取 / 推理 tokens 与 credits

**特点**：

- 无需端口、无需后台进程、无需 VS Code 扩展
- 多窗口天然隔离：每个 Trae 窗口各自计算、各自渲染，互不干扰
- 隐私安全：所有数据仅在本机处理，不读取对话内容，不上传到任何服务器
- 安全可逆：安装前自动备份，卸载完整还原

> ⚠️ 本工具会修改 Trae CN 本地程序文件，**仅供学习研究使用**，与官方无关；详见[免责声明](#免责声明)。

## 功能

### 悬浮胶囊

页面右下角悬浮显示当前 Token 输出速度与上下文使用率：

<div align="center">
<img src="./assets/1.png" alt="悬浮胶囊：声浪条 + 实时速度 + 上下文圆环" width="720" />
</div>

- **声浪条**：生成中随速度档位起伏跳动（速度越快频率越高）；待机时 4 根条分别显示最近 4 次调用的速度档位色（FAST 绿 / MID 琥珀 / SLOW 红，无记录为灰色），一眼回看近期速度水平；出错整体红色
- **上下文圆环 + 百分比**：圆环按使用率填充并分档着色（<60% 安全绿 / 60~85% 注意琥珀 / >85% 告警红）
- 按住胶囊可拖动到窗口任意位置（自动限制在可视区域内，位置在重启后保持）

### 详情面板

点击胶囊展开（再次点击或面板右上角 `×` 收起）：

<div align="center">
<img src="./assets/2.png" alt="详情面板：速度 / TTFT / 上下文用量 / 最近调用 / 会话统计" width="420" />
</div>

- **速度与耗时**：输出速度（流式解码 tok/s）、整体速度（含首字等待）、首字延迟 TTFT、生成耗时、整轮耗时
- **上下文用量**：使用率进度条与总量
- **最近一次调用**：输入 / 输出 / 缓存读取 / 推理 / 总 tokens、状态、credits
- **本次会话统计**：调用次数、累计输入 / 输出 / 缓存、平均 / 峰值速度
- **历史记录**：每次 LLM 调用一行（时间、模型、输出、速度、TTFT、上下文率）

面板 UI 与 Trae 界面完全隔离渲染，不影响原有布局与样式，深浅色主题自适应。

## 数据安全与隐私

本项目设计上做到了**数据不出本机**：

- **零网络行为**：不包含任何网络请求代码，不连接任何服务器，不采集、不遥测、不上报
- **不读取对话内容**：只提取 token 用量、耗时等统计字段，对话文本在进入统计前就被丢弃
- **内存态数据**：所有指标仅保存在当前窗口内存中，重启 Trae 即清空
- **零依赖**：无第三方库，源码量小，可完整审计
- **安装透明可逆**：安装前备份原文件，卸载可完整还原

## 环境要求

| 依赖 | 要求 |
| --- | --- |
| 操作系统 | Windows |
| Trae 版本 | **Trae CN**（不支持国际版 Trae；已在 `1.107.1` 验证） |
| Node.js | 22 及以上 |

## 安装

### 方式一：npx 直接运行（推荐，无需克隆仓库）

```powershell
# 安装插件（自动定位 Trae，也可用 --trae-dir 显式指定目录）
npx github:sallaixu/TraeMeter patch

# 查看插件状态
npx github:sallaixu/TraeMeter hook-status
```

### 方式二：克隆仓库后本地运行

```powershell
git clone https://github.com/sallaixu/TraeMeter.git
cd TraeMeter

node scripts/token-meter.mjs setup      # 安装插件
node scripts/token-meter.mjs hook-status  # 查看插件状态
```

安装完成后需要**完全退出并重新启动 Trae CN**。重启后每个 Trae 窗口右下角会出现 `TraeMeter` 胶囊，发一条消息即开始显示实时数据。

> 安全说明：安装过程会自动备份原文件并校验写入内容；若 Trae 版本不兼容，安装会安全中止，不会改动原文件。

## Trae 更新后重装（重要）

Trae 自动更新会使插件失效（胶囊消失）。升级 Trae 后重新执行：

```powershell
npx github:sallaixu/TraeMeter patch
```

然后完全重启 Trae CN。重复执行 `patch` 是安全的：插件已安装时直接跳过，旧版本会自动先卸载再重装。

## 命令参考

```text
trae-meter setup [--trae-dir <目录>]            首次安装（等同于 patch）
trae-meter patch [--trae-dir <目录>] [--force]  安装 / 重装插件
trae-meter unpatch [--trae-dir <目录>]          卸载插件
trae-meter hook-status [--json] [--trae-dir <目录>]  查看插件状态
```

> 未全局安装时，把 `trae-meter` 换成 `npx github:sallaixu/TraeMeter` 或 `node scripts/token-meter.mjs`。

`hook-status` 会显示 Trae 安装目录、Trae 版本与插件安装状态；加 `--json` 输出机器可读的完整信息，便于脚本化检查。

## 卸载

```powershell
npx github:sallaixu/TraeMeter unpatch
```

完成后重启 Trae CN 生效。卸载会完整还原被修改的文件，不残留任何插件代码。

## 工作原理

TraeMeter 在 Trae 的 AI 对话模块中注入一个轻量运行时，截取模型流式返回过程中的统计事件（token 用量、耗时、上下文水位），在页面内计算指标并渲染悬浮胶囊与详情面板：

- 每个 Trae 窗口是独立进程，指标与状态天然按窗口隔离，互不冲突；
- 运行时全部逻辑有异常保护，即使出错也不影响 Trae 正常使用；
- 全程无网络请求、无本地端口占用。

## 指标说明

| 指标 | 含义 |
| --- | --- |
| 输出速度 | 本次调用实际生成（含推理）tokens ÷ 生成耗时，单位 tok/s |
| 整体速度 | 含首字等待在内的端到端平均速度 |
| 首字延迟 TTFT | 从发起请求到收到第一个 token 的时间 |
| 上下文使用率 | 当前会话已用 tokens ÷ 上下文上限，与 Trae 内置显示一致 |
| 会话统计 | 同一会话内逐次调用累加；切换会话自动重置 |

## 已知限制与排查

- **右下角没有胶囊**：先运行 `hook-status` 查看插件是否仍处于安装状态；Trae 更新会使插件失效，重新 `patch` 并完全重启即可。
- **数据不更新**：确认当前会话确实有模型在生成；多窗口时每个窗口各自统计，互不共享。
- **状态重启后清空**：指标仅保存在内存中；窗口内切换会话会自动重置。
- **版本适配**：插件只在已验证的 Trae CN 版本上测试过；`patch` / `hook-status` 会显示当前 Trae 版本，与已验证版本不一致时给出警告。

## 目录结构

```text
TraeMeter/
├── README.md
├── LICENSE                       # MIT
├── package.json                  # npm 元数据（支持 npx 直接运行）
└── scripts/
    ├── token-meter.mjs           # 命令行入口
    └── lib/
        ├── trae-hook.mjs         # 插件安装与还原
        ├── page-runtime.js       # 页面内监控运行时（指标计算 + 悬浮 UI）
        └── paths.mjs             # 共享路径常量
```

## 参与贡献

欢迎提交 Issue 与 Pull Request：

1. Fork 本仓库并创建特性分支；
2. 提交前请在 Trae CN 真机验证功能正常；
3. 若适配了新的 Trae 版本，请同步更新已验证版本号。

## ⚠️ 免责声明

- 本工具通过修改 Trae CN 的本地程序文件实现功能，**仅供个人学习与研究使用**；
- 本项目为非官方第三方工具，与 Trae / 字节跳动官方无任何关联；使用本工具产生的任何后果（包括但不限于 Trae 异常、账号风险、版本更新导致的功能失效）由使用者自行承担；
- 请勿将本项目或其修改后的文件用于商业用途或二次分发；
- 如本项目侵犯了您的权益，请通过 Issue 或联系仓库作者，确认后会第一时间删除。

以 [MIT License](./LICENSE) 开源。
