# AutoDL 算力面板 (`agy-autodl-panel`)

> 一套共享核心与通用前端，无缝运行在 **Antigravity Sidecar**、**独立本地 Web 面板** 以及 **VS Code / Cursor / Windsurf 侧边栏** —— **零外部依赖、纯本地运行、0 模型 Token 消耗**。

### 🖼️ 界面预览

| 侧边栏模式（Antigravity / VS Code / Cursor） | 独立本地 Web 看板模式（`npm run web`） |
| :---: | :---: |
| <img src="assets/preview.png" alt="AutoDL 算力面板侧边栏预览" width="260" /> | <img src="assets/preview-web.png" alt="AutoDL 算力面板独立 Web 看板预览" width="620" /> |

---

## 🏗️ 架构总览：共享核心 + 多端适配

v1.1.0 起项目采用「**共享核心 (`core/`) + 通用前端 (`ui/`) + 多端薄适配层 (`sidecars/`、`adapters/`)**」架构，业务逻辑与界面零重复，全仓库零外部 `npm` 依赖：

```text
agy-autodl-panel/
├── core/                         # 共享业务逻辑（纯 Node.js ESM，零外部依赖）
│   ├── config.mjs                # Token 加载/掩码/保存/清除、DoH 开关持久化
│   ├── autodl-api.mjs            # AutoDL API 请求、实例快照、可租显卡市场缓存
│   ├── ssh-metrics.mjs           # 跨平台 SSH 实时采集（GPU/显存/温度/RAM/磁盘）
│   ├── queue.mjs                 # 缺货自动排队抢卡与指数退避循环
│   └── handlers.mjs              # 统一导出 createApiHandlers() 路由映射
├── ui/
│   └── index.html                # 三端通用前端（自动适配 Sidecar / Web / VS Code）
├── sidecars/autodl/
│   └── main.mjs                  # Antigravity 2.0 Sidecar 适配层
└── adapters/
    ├── web/                      # 独立本地 Web 面板（内置 http 服务 + CLI）
    │   ├── server.mjs
    │   └── cli.mjs
    └── vscode/                   # VS Code / Cursor / Windsurf 侧边栏扩展
        ├── package.json
        └── extension.mjs
```

```mermaid
flowchart TB
  UI["ui/index.html (三端通用前端)"]
  AGY["sidecars/autodl/main.mjs\nAntigravity Sidecar"]
  WEB["adapters/web/server.mjs\n独立本地 Web 面板 (HTTP)"]
  VSC["adapters/vscode/extension.mjs\nVS Code / Cursor Webview"]
  CORE["core/handlers.mjs\ncreateApiHandlers()"]

  UI -->|window.sidecar.fetch| AGY
  UI -->|fetch POST /api/*| WEB
  UI -->|acquireVsCodeApi postMessage| VSC
  AGY --> CORE
  WEB --> CORE
  VSC --> CORE
```

---

## ✨ 为什么选择它？

- **多端原生体验**：既可作为 **Antigravity 2.0 Sidecar** 嵌入右侧边栏，也可通过 `npm run web` 一键拉起 **独立本地 Web 看板**，或直接作为 **VS Code / Cursor / Windsurf** 侧边栏扩展使用。
- **零依赖开箱即用**：仅使用 Node.js 内置模块（Node.js >= 18）与系统自带 `ssh`，**无需 `npm install`**，**无需 Python 环境**，解压或克隆即可使用。
- **0 模型 Token 消耗**：所有轮询、SSH 采集、开关机与抢卡逻辑均在本地进程中完成，完全不经过大模型对话，省钱且低延迟。
- **跨平台支持**：完整支持 **macOS / Windows / Linux**。

---

## 🚀 核心功能

- **实例状态与硬件规格监控**：集中展示所有 AutoDL 容器实例的运行状态、GPU 型号与卡数、CPU、内存、系统盘/数据盘、地域及计费信息。
- **SSH 实时资源监控与免密引导**：通过本地 SSH 采集运行中实例的 **显存占用、GPU 利用率、GPU 温度、RAM 使用率与磁盘占用**，以直观进度条实时呈现；当检测到本机尚未生成 SSH 密钥时，自动提示并提供一键复制 `ssh-keygen -t ed25519` 生成密钥引导。
- **一键系统终端直连 SSH**：运行中实例支持一键唤起本机系统终端（macOS Terminal.app / Windows PowerShell / Linux 主流终端）直接建立 SSH 连接，内置严格参数校验防注入。
- **一键电源管理**：
  - 一键 **GPU 开机**
  - 一键 **无卡模式开机**（适合传数据、配环境、低成本调试）
  - **页内两步确认关机**，防止误触中断训练任务
- **缺货自动排队抢卡**：遇到 GPU 缺货（如无空闲机器/无可用 GPU）时可一键开启后台自动排队，采用 **指数退避重试** 避免高频请求，抢卡成功后自动播放 **提示音** 提醒。
- **当前可租显卡精准库存筛选**：按真实可下单数量（`gpu_order_num`）精准筛选当前可租显卡与区域，避免被无效/不可下单库存误导。
- **防风控与节能设计**：内置低频轮询策略，且当面板处于**隐藏/不可见状态时自动暂停刷新**，最大限度降低风控风险与本机资源占用。
- **自动绕过代理 Fake-IP**：针对开启了 Clash / Surge 等 TUN/Fake-IP 代理的环境，内置自动绕过 Fake-IP 机制（支持在面板内自由开关），避免 SSH 连接被代理劫持导致超时或断连。
- **VS Code / Cursor Remote-SSH 一键直连**：在 VS Code / Cursor 侧边栏中运行时，运行中实例额外提供「Remote-SSH 打开」按钮，自动唤起远程窗口或复制 SSH 命令。

---

## 📦 使用与安装方式

### 方式一：Antigravity 2.0 Sidecar 插件

请先确认已安装 **Antigravity 2.0+**，然后任选以下方式之一安装到 Antigravity 插件目录：

1. **下载 Release 压缩包（推荐）**：前往 [Releases](https://github.com/HUAN2022A/agy-autodl-panel/releases) 下载压缩包，解压至对应平台插件目录（确保 `plugin.json` 直接位于 `agy-autodl-panel` 目录下）：
   - **macOS / Linux**：`~/.gemini/config/plugins/agy-autodl-panel`
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\agy-autodl-panel`
2. **Git 克隆**：
   ```bash
   # macOS / Linux
   mkdir -p ~/.gemini/config/plugins
   git clone https://github.com/HUAN2022A/agy-autodl-panel.git ~/.gemini/config/plugins/agy-autodl-panel
   ```
   ```powershell
   # Windows (PowerShell)
   New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
   git clone https://github.com/HUAN2022A/agy-autodl-panel.git "$env:USERPROFILE\.gemini\config\plugins\agy-autodl-panel"
   ```

完成后重启 Antigravity 或在 Plugins Manager 中刷新/启用 **AutoDL 算力面板** 即可在右侧边栏打开。

---

### 方式二：独立本地 Web 面板（任意浏览器）

无需安装 Antigravity 或任何 IDE，克隆仓库后直接用 Node.js（>= 18）启动本地 Web 服务即可（**无需 `npm install`**）：

```bash
# 方式 A：通过 npm script 启动（默认监听 http://127.0.0.1:17890 并自动打开浏览器）
npm run web

# 方式 B：直接运行 CLI
node adapters/web/cli.mjs

# 常用参数示例
node adapters/web/cli.mjs --port 8080 --no-open
node adapters/web/cli.mjs --host 0.0.0.0 --port 17890
node adapters/web/cli.mjs --help
```

支持的 CLI 参数：
- `--port, -p <port>`：指定监听端口（默认 `17890`，传 `0` 自动分配随机端口）
- `--host, -H <host>`：指定监听地址（默认 `127.0.0.1`）
- `--no-open`：启动后不自动打开系统浏览器
- `--help, -h`：查看帮助信息

---

### 方式三：VS Code / Cursor / Windsurf 侧边栏扩展

扩展适配层位于 `adapters/vscode/` 目录（遵循标准 VS Code Extension 清单，要求 `vscode ^1.85.0`）：

- **清单文件**：`adapters/vscode/package.json`（在 Activity Bar 注册侧边栏视图 `agy-autodl-panel.view`）
- **入口文件**：`adapters/vscode/extension.mjs`（实现 `WebviewViewProvider`，加载共享 `ui/index.html`，通过 `postMessage` 转发 API 请求至 `core/handlers.mjs`，并支持 `open_remote_ssh` 一键唤起 Remote-SSH）

本地开发/调试加载方式：

```bash
# 在 VS Code 中直接加载本地扩展目录
code --extensionDevelopmentPath=/path/to/agy-autodl-panel/adapters/vscode

# 在 Cursor 中直接加载本地扩展目录
cursor --extensionDevelopmentPath=/path/to/agy-autodl-panel/adapters/vscode
```

> 提示：由于 `adapters/vscode/extension.mjs` 直接引用上级目录的 `../../core/handlers.mjs` 与 `../../ui/index.html`，请保持整个仓库目录结构完整。

---

## ⚙️ 配置指南

### 1. 获取并配置 AutoDL `Authorization` Token

1. 在浏览器中登录 [AutoDL 控制台](https://www.autodl.com/console/instance/list)。
2. 按 `F12`（macOS 为 `Cmd + Option + I`）打开开发者工具（DevTools），切换到 **Network（网络）** 面板，勾选 **Fetch/XHR** 过滤。
3. 刷新页面，点击任意一条发往 `www.autodl.com/api/...` 的请求（例如 `instance` 列表接口）。
4. 在右侧 **Headers（标头）** -> **Request Headers（请求标头）** 中找到 `Authorization` 字段，复制其完整值（是否包含 `Bearer ` 前缀均可，面板会自动清理）。
5. 打开 **AutoDL 算力面板**，点击设置按钮，粘贴 Token 并保存即可。

> **安全说明**：Token 仅以 `0600` 权限保存在本机 `~/.gemini/antigravity/plugin_data/agy-autodl-panel/config.json`（不写入插件代码目录，也不会上传至任何第三方服务器）。此外，面板也支持自动读取环境变量 `AUTODL_TOKEN`，或自动复用全局 `~/.gemini/config/mcp_config.json` 中已配置的 AutoDL MCP Token。

### 2. 配置 SSH 免密登录（用于实时显存/GPU/温度/内存/磁盘监控）

实例处于运行状态时，面板会调用本机 `ssh` 采集 `nvidia-smi`、内存与磁盘信息。为避免交互式密码输入，请先为你的 AutoDL 账号配置 SSH 公钥：

#### macOS / Linux

1. 如本机尚未生成 SSH 密钥，执行以下命令生成（一路回车即可）：
   ```bash
   ssh-keygen -t ed25519 -C "autodl"
   ```
2. 复制公钥内容：
   ```bash
   cat ~/.ssh/id_ed25519.pub
   ```
3. 登录 AutoDL 控制台 -> 右上角头像 -> **设置** -> **SSH 公钥**，将复制的公钥粘贴并保存。
4. （可选）新开或重启实例后生效；你也可以在终端测试 `ssh -p <端口> root@<主机>` 确认无需密码即可登录。

#### Windows (PowerShell)

1. 确认系统已启用内置 OpenSSH 客户端（Windows 10/11 默认自带），若未生成过密钥则运行：
   ```powershell
   ssh-keygen -t ed25519 -C "autodl"
   ```
2. 复制公钥到剪贴板：
   ```powershell
   Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub" | Set-Clipboard
   ```
3. 登录 AutoDL 控制台 -> **设置** -> **SSH 公钥**，粘贴并保存即可。

> 如未配置免密登录，实例开关机、排队抢卡和库存筛选等 API 功能仍可正常使用，仅 SSH 硬件监控进度条不会显示实时数值。

---

## ❓ 常见问题（FAQ）

### 1. 为什么只支持普通容器实例，不支持 AutoDL Pro（专业版）？
AutoDL 普通容器实例与 AutoDL Pro 专业版使用不同的后端域名、鉴权体系和接口协议。本插件目前仅对接普通容器实例（`www.autodl.com`），不支持 AutoDL Pro 实例。

### 2. 自动刷新和排队抢卡会触发 AutoDL 风控吗？
插件专门做了防风控设计：
- 默认采用低频轮询，避免短时间密集请求；
- 面板被隐藏或折叠时，自动暂停后台轮询；
- 缺货排队抢卡采用**指数退避**机制逐步拉长重试间隔，而非暴力死循环刷接口。

正常个人使用不会触发风控。若浏览器端退出登录或 Token 过期，接口返回鉴权失败时面板也会立即停止重试并提示重新更新 Token。

### 3. SSH 监控连接慢、超时或被代理软件拦截怎么办？
如果你开启了 Clash、Surge、Stash 等带 **TUN 模式 / Fake-IP** 的代理工具，AutoDL 的直连 SSH 域名可能会被解析为 `198.18.x.x` 虚拟 IP 或被转发至海外代理节点，导致连接极慢或直接失败。
- 请在面板设置中保持 **「自动绕过 Fake-IP」开关为开启状态**；
- 如仍有问题，建议在代理规则中将 `*.autodl.com`、`*.seetacloud.com` 加入 `DIRECT` 直连列表；
- 同时确认已按照上方指南配置好本机 SSH 免密公钥。

---

## ⚠️ 免责声明

- 本项目为社区开源插件，**非 AutoDL 官方产品**，与 AutoDL 及其所属公司无任何官方关联或背书。
- 请妥善保管个人 `Authorization` Token 与 SSH 私钥，切勿将包含凭证的配置文件提交到公共仓库。
- 使用本插件进行实例开关机、自动抢卡等操作产生的算力计费及账户行为由使用者自行承担。

---

## 🙏 致谢与参考（Acknowledgements）

本项目的设计与实现参考并受益于以下优秀的 MIT 开源项目，特此致谢：

- [cyscjl/agy-colab-panel](https://github.com/cyscjl/agy-colab-panel)（MIT License）：参考了其 Antigravity 2.0 原生 Sidecar 侧边栏插件结构、明暗主题样式与排队抢卡的交互设计思路。
- [Long-Holiday/autodl-mcp](https://github.com/Long-Holiday/autodl-mcp)（MIT License）：参考了其面向 AutoDL 普通容器实例的控制台接口规范、缺货错误识别与退避思路；本面板同时支持与其共享/同步 `AUTODL_TOKEN`。

---

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
