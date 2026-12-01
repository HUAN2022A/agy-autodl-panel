# AutoDL 算力面板 (`agy-autodl-panel`)

> 在 Antigravity 右侧边栏原生管理你的 AutoDL 容器实例 —— **零依赖、纯本地运行、0 模型 Token 消耗**。

<!-- 截图完成后，将图片放置于 assets/preview.png 并取消下方注释即可展示预览图 -->
<!-- ![AutoDL 算力面板预览](assets/preview.png) -->

---

## ✨ 为什么选择它？

- **Antigravity 2.0 原生 UI Extension（Sidecar）**：基于 Antigravity 原生 Sidecar 规范构建，直接嵌入右侧边栏，无需切换浏览器即可掌控算力。
- **零依赖开箱即用**：仅使用 Node.js 内置模块与系统自带 `ssh`，**无需 `npm install`**，**无需 Python 环境**，解压或克隆即可使用。
- **0 模型 Token 消耗**：所有轮询、SSH 采集、开关机与抢卡逻辑均在本地 Sidecar 进程中完成，完全不经过大模型对话，省钱且低延迟。
- **跨平台支持**：完整支持 **macOS / Windows / Linux**。

---

## 🚀 核心功能

- **实例状态与硬件规格监控**：集中展示所有 AutoDL 容器实例的运行状态、GPU 型号与卡数、CPU、内存、系统盘/数据盘、地域及计费信息。
- **SSH 实时资源监控**：通过本地 SSH 采集运行中实例的 **显存占用、GPU 利用率、GPU 温度、RAM 使用率与磁盘占用**，以直观进度条实时呈现。
- **一键电源管理**：
  - 一键 **GPU 开机**
  - 一键 **无卡模式开机**（适合传数据、配环境、低成本调试）
  - **页内两步确认关机**，防止误触中断训练任务
- **缺货自动排队抢卡**：遇到 GPU 缺货（如无空闲机器/无可用 GPU）时可一键开启后台自动排队，采用 **指数退避重试** 避免高频请求，抢卡成功后自动播放 **提示音** 提醒。
- **当前可租显卡精准库存筛选**：按真实可下单数量（`gpu_order_num`）精准筛选当前可租显卡与区域，避免被无效/不可下单库存误导。
- **防风控与节能设计**：内置低频轮询策略，且当侧边栏面板处于**隐藏/不可见状态时自动暂停刷新**，最大限度降低风控风险与本机资源占用。
- **自动绕过代理 Fake-IP**：针对开启了 Clash / Surge 等 TUN/Fake-IP 代理的环境，内置自动绕过 Fake-IP 机制（支持在面板内自由开关），避免 SSH 连接被代理劫持导致超时或断连。

---

## 📦 安装方式

请先确认已安装 **Antigravity 2.0+**，然后任选以下两种方式之一安装到 Antigravity 插件目录。

### 方式一：下载 Release 压缩包（推荐）

1. 前往本仓库的 [Releases](https://github.com/HUAN2022A/agy-autodl-panel/releases) 页面下载最新版压缩包（如 `agy-autodl-panel.zip`）。
2. 将压缩包解压到对应平台的插件目录（确保解压后 `plugin.json` 直接位于 `agy-autodl-panel` 目录下）：
   - **macOS / Linux**：`~/.gemini/config/plugins/agy-autodl-panel`
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\agy-autodl-panel`
3. 重启 Antigravity 或在 Plugins Manager 中刷新/启用 **AutoDL 算力面板**。

### 方式二：Git 克隆

**macOS / Linux：**

```bash
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/HUAN2022A/agy-autodl-panel.git ~/.gemini/config/plugins/agy-autodl-panel
```

**Windows (PowerShell)：**

```powershell
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
git clone https://github.com/HUAN2022A/agy-autodl-panel.git "$env:USERPROFILE\.gemini\config\plugins\agy-autodl-panel"
```

克隆完成后，重启 Antigravity 即可在右侧边栏打开 **AutoDL 算力面板**。

---

## ⚙️ 配置指南

### 1. 获取并配置 AutoDL `Authorization` Token

1. 在浏览器中登录 [AutoDL 控制台](https://www.autodl.com/console/instance/list)。
2. 按 `F12`（macOS 为 `Cmd + Option + I`）打开开发者工具（DevTools），切换到 **Network（网络）** 面板，勾选 **Fetch/XHR** 过滤。
3. 刷新页面，点击任意一条发往 `www.autodl.com/api/...` 的请求（例如 `instance` 列表接口）。
4. 在右侧 **Headers（标头）** -> **Request Headers（请求标头）** 中找到 `Authorization` 字段，复制其完整值（是否包含 `Bearer ` 前缀均可，面板会自动清理）。
5. 打开 Antigravity 右侧边栏的 **AutoDL 算力面板**，点击设置按钮，粘贴 Token 并保存即可。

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
- 侧边栏面板被隐藏或折叠时，自动暂停后台轮询；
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

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
