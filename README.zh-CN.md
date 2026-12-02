<p align="center">
  <img src="./assets/logo.png" alt="ShipFirst Logo" width="96" />
</p>

<h1 align="center">uact</h1>

<p align="center">
  <strong>给 AI Agent 用的零调试端口 Chrome/Edge 扩展桥 + 自研原生 Windows 桌面 UIA 统一控制 CLI</strong><br />
  <sub>出品：<strong>跑通再说 / ShipFirst</strong> — <em>Ship first, talk later.</em></sub>
</p>

<p align="center">
  <a href="./README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/hibyezero/uact/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/external%20binaries-0-brightgreen.svg" alt="Zero External Binaries" />
  <img src="https://img.shields.io/badge/manifest-MV3-4285F4.svg" alt="Chrome MV3" />
</p>

---

**uact** 是一个 **100% 纯自研、零第三方依赖、零外部二进制** 的 Node.js（>=20）命令行工具，让 Claude Code、Cursor、Codex、Antigravity、OpenClaw 等 AI Agent 既能直接操控你**日常在用的 Chrome / Edge 标签页**（不用重启浏览器、不用开 `--remote-debugging-port`），又能通过内置原生 Windows UIA 引擎操控**本地桌面窗口**——省下 80%+ 上下文 Token，全链路开箱即用。

---

## 为什么要做零调试端口扩展桥？

传统浏览器自动化工具（Playwright / Puppeteer / 直连 CDP）给本地 AI Agent 用时，往往有两个痛点：
- **新开独立 Profile**：丢掉所有日常登录态和配置，每次都要重新登录。
- **给日常浏览器开 `--remote-debugging-port=9222`**：等于把你浏览器里的**所有标签页**（网银、邮箱、后台）全部暴露给本机任意进程。

**uact 换了条更干净的路：**
1. 一个轻量 MV3 扩展（`ext/`）主动通过本机 WebSocket 连接守护进程 `uactd`，握手采用**双向 HMAC-SHA256 认证**。
2. 扩展权限被**硬锁死在 `"UACT"` 标签组内**。只有你亲手点工具栏图标加进组的标签页（或 `open-tab` 新建的托管页）才对 Agent 可见，其余日常页面完全隔离。
3. 页面感知直接走无障碍树（AX Tree），自动剔除 `InlineTextBox` 噪声，配合 `--forms` / `--frame` 精准过滤和 `--since latest` 增量 Diff，不靠整页 HTML 或轮轮截屏硬灌上下文。

---

## 实测亮点

真实复杂网页工作流实测数据：

| 对比维度 | uact v2（`--forms` + 批量 `act --human`） | 传统逐步浏览器代理 |
|---|---|---|
| **27 字段 PlatoForms 复杂长表单**（含 iframe / 单选 / 多选 / 隐藏上传 / 日期与区号框） | 纯拟人填表 **27–29 秒**（含传图、提交与 5 张截图端到端 **37 秒**） | 约 3–4 分钟（跳过传图） |
| **单次流程 Token 消耗** | **节省 80%+**（`--forms` + `--frame` + `--since latest` + `--observe`） | 每一步吐整页 DOM 或全屏截图 |
| **浏览器启动与登录成本** | **零成本**，直接复用当前 Chrome/Edge 会话 | 重启 Profile 或暴露全局调试端口 |
| **第三方运行时依赖与外部二进制** | **0 个**（100% 纯自研 Node.js >= 20 + MV3 JS + Windows 原生 .NET UIA/Win32） | 数百 MB 依赖、外部驱动与独立浏览器二进制 |

---

## 8 大真实网页难关全打通

1. **主流前端框架表单**：React / Vue / 原生 `<input>`、`<textarea>`、`<select>`，可信输入事件配合隔离世界写后校验。
2. **多行富文本（`contenteditable`）**：真清空旧草稿 + 多行中英文输入，AX 快照自动折叠子孙冗余节点。
3. **Closed Shadow DOM**：基于 CDP 无障碍树与 `backendDOMNodeId` 直接穿透 `attachShadow({ mode: 'closed' })`。
4. **同源 iframe、跨源 OOPIF 与嵌套孙帧**：按帧隔离 epoch（快照头部自带 `frame_list`，支持 `--frame iframe|main|1|<关键词>` 锁定目标帧），自动沿 iframe 链换算顶层坐标。
5. **隐藏 `display:none` 文件上传**：`--trigger-ref` 自动拦截 `Page.fileChooserOpened`（兼容 `<label>` 降级），直接喂入本地文件路径，不弹系统文件选择框。
6. **JS 弹窗（`alert` / `confirm` / `beforeunload`）**：不卡死、不破坏会话，遇到弹窗立刻返回 `pendingDialog`，紧接一条 `{"op":"dialog","accept":true}` 即可放行。
7. **伪元素 `::before`/`::after`、`pointer-events: none` 与遮挡保护**：装饰层点击正常放行，真正被弹窗/遮罩挡住时立刻返回 `hit_mismatch`（退出码 `5`）防误点。
8. **长表单动态联动、校验熔断与坐标兜底**：
   - `--observe`：动作执行完自动继承上次 `--forms`/`--frame` 过滤条件，只吐出 `+` 新长出来的控件和 `ref`（无变化仅回 `no change`）。
   - `wait_text` + `failText`：提交后碰到红字表单校验报错 **200ms 熔断叫停**，不用傻等超时。
   - 纯坐标点击 `{"op":"click","x":120,"y":80}`：无名图标或 `<canvas>` 先 `shot` 看图再点，同样支持 `--human` 贝塞尔轨迹。

---

## 3 步快速上手

### 第 1 步：克隆并启动本地网关

只需 **Node.js >= 20**，不需要 `npm install`，也无需下载任何外部二进制：

```bash
git clone https://github.com/hibyezero/uact.git
cd uact

# 启动守护进程：
# - Windows：零参数开箱同时启用「零端口浏览器扩展桥 + 自研原生桌面 UIA」双通道
# - macOS / Linux：自动优雅跳过桌面驱动，仅启用浏览器扩展桥，零报错
node uact.mjs daemon start
```

> - 也支持显式传 `--browser-only`（如仅需浏览器自动化，或在 Windows 隔离会话遇到 `0xC0000142` 时）。
> - 可选：执行 `npm link` 后，可在任意目录直接输入 `uact ...`。

`uactd` 启动时会自动生成每次轮换的 256-bit 随机 `extToken` 并原子写入 `ext/config.local.json`（停止守护进程时自动删除）。[`ext/config.local.example.json`](./ext/config.local.example.json) 仅作结构示例，**不需要手动填写**。

### 第 2 步：在 Chrome / Edge 加载本地扩展（`ext/`）

1. 打开 `chrome://extensions`（Edge 打开 `edge://extensions`）。
2. 打开右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选中本仓库里的 `ext/` 目录。
4. *（如需本地文件上传）* 进入扩展 **详情**，打开 **允许访问文件网址（Allow access to file URLs）**。

> **关于 `PINNED_EXT_ID`**：[`ext/manifest.json`](./ext/manifest.json) 已内置公开固定 `"key"`，所有机器加载解压后都会确定生成相同的扩展 ID `ahohppnjecoeflellnkbbbhkpfmpcgdd`，开箱自动匹配网关的 Origin 白名单校验。若你自行更换签名公钥，启动 `uactd` 前设置环境变量 `UACT_EXT_ID=<你的32位扩展ID>` 即可。

### 第 3 步：把目标标签页加入 `"UACT"` 组并开跑

在要操作的网页上点一下浏览器右上角 **UACT** 图标，它会变成蓝色 **`UACT`** 标签组（也可以用 `uact open-tab <url>` 直接新开托管页）：

```bash
# 体检：确认网关在线且扩展已握手连通
node uact.mjs health

# 查看已授权的目标标签页
node uact.mjs targets

# 只抓表单交互控件（省 80%+ Token）
node uact.mjs snap ext:<instId>:<tabId> --forms --max 120

# 批量拟人填表 + 观察新展开控件 + 校验报错 200ms 熔断
node uact.mjs act ext:<instId>:<tabId> --human --observe --steps '[
  {"op":"fill","ref":"b..._1:12","value":"张三"},
  {"op":"click","ref":"b..._1:24"},
  {"op":"wait_text","text":"已成功提交|Thank you","failText":"必填|Field is Required","timeoutMs":10000}
]'

# （Windows）原生 UIA 桌面窗口操控——零外部二进制，UIA Pattern 优先后台零抢焦点
node uact.mjs launch notepad
node uact.mjs snap win:<pid>:<hwnd>
node uact.mjs fill win:<pid>:<hwnd> w1:3 "来自原生 UIA 的后台写入"
node uact.mjs snap win:<pid>:<hwnd> --since latest
```

---

## 作为 AI Agent Skill 直接挂载

把仓库里的 [`SKILL.md`](./SKILL.md) 放到你的 AI Agent 技能目录（支持 Claude Code / Cursor / Codex / Antigravity / OpenClaw 等），把其中的 `<path-to-uact>` 换成你的本机路径（或 `npm link` 后直接用 `uact`）即可。

这份 Skill 已经把实战经验沉淀成可执行规范：
- 优先 `snap --forms --frame <idx>` 和 `--since latest`，绝不滥用整页快照或轮询 `eval`
- 独立字段走 `act --steps-file` 批量执行，在条件展开开关处配合 `--observe` 切批
- 用 `wait_gone` / `wait_text` + `failText` 替代 shell 轮询循环
- 任务结束按标签归属调用 `close-tab` 或 `detach` 清理现场

---

## 安全模型

uact 采用多层纵深防御，确保本地自动化最小授权、可审计：

| 防护层 | 机制说明 |
|---|---|
| **本机回环与防 CSRF** | 仅监听 `127.0.0.1`；HTTP 接口拒绝所有带 `Origin` / `Sec-Fetch-Site` 的浏览器跨站请求，并严格校验 `Host` 防 DNS 重绑定。 |
| **双向认证** | CLI 使用每次启动随机生成的 256-bit Bearer Token（`.runtime/gateway.json`）；扩展与网关在 RFC 6455 WebSocket 上完成**双向 HMAC-SHA256** 挑战应答，且严格校验 `chrome-extension://<PINNED_EXT_ID>`。 |
| **TabGroup 最小作用域** | 扩展仅可见 `"UACT"` 标签组内的页面；标签一旦移出组或跳转至禁止域名，立刻自动解绑 `chrome.debugger`。 |
| **CDP 白名单与隔离世界** | 扩展与网关双层限制 CDP 方法白名单（默认禁用 `Runtime.enable`、`Network.*`、`Storage.*`、`Browser.*`）；`uact eval` 在 `ext:` 目标上默认走隔离世界（Isolated World）。 |
| **文件路径与域名/端口护栏** | 上传与截图路径一律经 `fs.realpathSync` 规范化并锁定白名单目录（`UACT_UPLOAD_ROOTS`、系统临时目录、当前目录、`~/.uact`）；支持通过 `UACT_FORBIDDEN_URL_HOSTS`、`UACT_FORBIDDEN_CDP_PORTS` 自定义禁止访问的域名与端口。 |

---

## 环境变量配置

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `UACT_PORT` | `19470` | `uactd` 监听的 `127.0.0.1` 端口 |
| `UACT_RUNTIME_DIR` | `<仓库目录>/.runtime` | 存放 `gateway.json`、`audit.jsonl`、`daemon.log` |
| `UACT_EXT_ID` | `ahohppnjecoeflellnkbbbhkpfmpcgdd` | 自定义扩展 ID（32 位 `[a-p]`） |
| `UACT_EXT_CONFIG_FILE` | `<仓库目录>/ext/config.local.json` | 自定义扩展自动配对文件路径 |
| `UACT_UPLOAD_ROOTS` | 系统临时目录、`~/.uact/uploads`、当前目录 | 允许上传/截图的根目录白名单（Windows 用 `;` 分隔，POSIX 用 `:`） |
| `UACT_FORBIDDEN_URL_HOSTS` | `gemini.google.com,bard.google.com` | 额外禁止访问的域名（逗号分隔，与默认值合并） |
| `UACT_ALLOWED_CDP_PORTS` | `9222,9332,9444,9445,9446` | 允许直连的原始 CDP 端口白名单 |
| `UACT_FORBIDDEN_CDP_PORTS` | `9223` | 额外永久禁止的 CDP 端口（逗号分隔） |
| `UACT_ALLOWED_APPS` | `notepad`（`C:\Windows\System32\notepad.exe`） | Windows `uact launch` 白名单（分号分隔 `别名=C:\绝对路径.exe`） |

---

## 运行测试

```bash
npm test
# 或
node --test test/unit.test.mjs
```

22 项离线单元测试约 1.5 秒跑完，零外部依赖（覆盖 RFC 6455 协议帧防护、双向 HMAC 握手、多帧 AX Diff、原生桌面 UIA 快照与增量 Diff、`--forms`/`--frame`/`--tail`、路径边界校验、扩展 VM 安全逻辑和 CLI 参数校验）。

仓库同时附带 6 难关本地浏览器实测靶场 [`test/bench6.html`](./test/bench6.html) 与端到端脚本 [`test/e2e-bench.mjs`](./test/e2e-bench.mjs)。

---

## 致谢与设计借鉴

uact 的架构设计汲取了以下优秀项目与技术方案的启发，在此致谢：

- **[Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp)**：借鉴了语义无障碍树（Accessibility Tree）快照与稳定元素引用设计思路，让大模型以极低 Token 成本精准感知页面。
- **[Google Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)**：借鉴了基于 CDP 的页面深度交互、多帧追踪与诊断实践思路。
- **`cua-driver` & Windows UI Automation (UIA)**：借鉴了后台无障碍桌面窗口控制架构与安全隔离思路。*（说明：本仓库的 Windows 桌面控制引擎已基于 Windows 原生 .NET `UIAutomationClient` 与 Win32 API 在 `lib/win-uia.ps1` 与 `lib/win-bridge.mjs` 中从零独立实现，不依赖任何外部二进制。）*

---

## 开源协议

MIT © 2026 **跑通再说 / ShipFirst** — 详见 [LICENSE](./LICENSE)。
