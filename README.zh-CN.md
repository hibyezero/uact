<p align="center">
  <img src="./assets/logo.png" alt="ShipFirst Logo" width="96" />
</p>

<h1 align="center">uact</h1>

<p align="center">
  <strong>让 AI 在你授权的 Chrome / Edge 标签页里工作，支持列表采集和流程复用。</strong><br />
  <sub>出品：<strong>跑通再说 / ShipFirst</strong> — <em>Ship first, talk later.</em></sub>
</p>

<p align="center">
  <a href="./README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/hibyezero/uact/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/version-2.11.0-0ea5e9.svg" alt="v2.11.0" />
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/external%20binaries-0-brightgreen.svg" alt="Zero External Binaries" />
  <img src="https://img.shields.io/badge/manifest-MV3-4285F4.svg" alt="Chrome MV3" />
</p>

---

uact 通过扩展连接你正在使用的浏览器。用 CLI 运行脚本，或在 MCP 客户端按需开启浏览器工具。先查看页面，确认目标后再填表、上传文件或复用已验证的流程。

## 首次使用

准备 Node.js 20+ 和 Chrome 125+ 或兼容的 Edge。在解压后的项目根目录运行以下命令，无需安装 npm 依赖。

```sh
node uact.mjs setup
```

[首次设置](./SETUP.md) · [列表采集](./COLLECTION.md) · [浏览器 MCP](./BROWSER-MCP.md) · [流程复用](./FLOW.md)

首次启动默认只启用浏览器通道，已有网关保持原状。若扩展未连接，在目标浏览器打开 `chrome://extensions` 或 `edge://extensions`，核对权限后加载 `ext/` 目录。扩展沿用当前登录状态，无需开启浏览器远程调试端口。

```sh
node uact.mjs doctor
node uact.mjs --help
```

### CLI 和 MCP 怎么选

CLI 提供完整命令集，适合直接操作和编写脚本。MCP 通过 stdio 按需启动，工具范围由启动参数决定。

| 模式 | 可用工具 |
| --- | --- |
| 默认采集（5 个） | `uact_start`、`uact_step`、`uact_status`、`uact_rows`、`uact_finish` |
| `--browser --pin-instance`（共 13 个） | 保留上述 5 个，增加 `uact_open`、`uact_snapshot`、`uact_scroll`、`uact_click`、`uact_close`、`uact_fill`、`uact_upload`、`uact_flow` |

**只采列表**时使用默认模式。创建可信本地目录 `./recipes`，按[配方说明](./COLLECTION.md) 保存 `catalog.json`，将 `demoChrome` 换成已核实的实例 ID 或别名。第一条命令直接采集，第二条生成默认 MCP 注册参数。

```sh
node uact.mjs collect --instance demoChrome --workspace ./recipes --job catalog --json
node uact.mjs doctor --instance demoChrome --workspace ./recipes --json
```

`collect` 新开后台标签页，结果保存在配方旁。达到行数上限也可能退出 0，请检查 `complete` 和 `reason`。

**需要浏览器操作**时，先按[浏览器 MCP 指南](./BROWSER-MCP.md)在工作区的 `pages/` 目录配置允许访问的页面，再生成浏览器模式参数。

```sh
node uact.mjs doctor --instance demoChrome --workspace ./recipes --browser --json
```

`doctor` 不会写客户端配置。核对实例和工作区后，手动将返回的 `mcp.command` 与 `mcp.args` 注册到可信客户端。直接启动 `uact mcp` 浏览器模式时，必须指定真实实例 ID 并同时传入 `--browser --pin-instance`。`--upload-dir` 可选。省略后仍能看到上传工具，但不能选文件。启用后还要满足页面配置和网关上传目录限制。

先读快照并核对账号和目标。点击、填入、选文件、学习或运行填表流程前，逐次确认操作和数据，再传 `confirm: true`。网页可能在输入或选文件时立即发送数据。界面变化或结果不明时停下核实。

### 保存和复用页面操作

在已授权的扩展标签页上先检查页面和账号，再选择要保存的步骤。`flow learn` 会实际执行所选步骤，在验证成功后保存。每次填入都需要授权。`snap --flows` 和 `flow match` 只给匹配建议，`flow run` 才会执行指定流程。页面变化时停下，核对后用 `flow repair` 做只读验证并另存新版本。结果不确定时先核实原操作，禁止自动重试。详见 [FLOW.md](./FLOW.md)。

## 可选能力

需要桌面操作时，可在首次启动时用 `node uact.mjs setup --desktop` 启用 Windows 或 Linux 桌面通道。CLI 也支持 Android ADB、本地 OCR 和 `render-video`。Windows 渲染默认限制 C 盘，请将 `UACT_RENDER_TMP_DIR` 和视频输出设在其他可写盘。


- [`docs/LINUX.md`](./docs/LINUX.md) — Linux 安装（`npm link`）、POSIX 权限、X11/Wayland/AT-SPI2 与无头降级说明
- [`docs/ANDROID.md`](./docs/ANDROID.md) — Android USB/无线 ADB 接入、`adb:<serial>` 全命令与安全边界
- [`docs/OCR.md`](./docs/OCR.md) — 三引擎本地 OCR（RapidOCR / WinRT / Tesseract）、`uact ocr` 与 `click_ocr` 用法与隐私保护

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
| **凭证脱敏与 POSIX 加固** | `fill --from-env` / `fromEnv` 本机直读环境变量注入（回执 `redacted: true`、Linux 仅走 stdin、ADB 报错零明文/Base64 回显）；`snap` 自动将浏览器 / AT-SPI2 / Android `password="true"` 脱敏为 `[REDACTED]`；POSIX 运行时与凭证权限锁定 `0700`/`0600`。 |
| **文件和端口** | 上传使用 `UACT_UPLOAD_ROOTS`。截图另允许系统临时目录、当前目录和 `~/.uact`，私有运行目录受保护。禁止连接 CDP 端口 9223。 |

---

## 环境变量配置

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `UACT_PORT` | `19470` | `uactd` 监听的 `127.0.0.1` 端口 |
| `UACT_RUNTIME_DIR` | `<仓库目录>/.runtime` | 存放 `gateway.json`、`audit.jsonl`、`daemon.log` |
| `UACT_EXT_CONFIG_FILE` | `<仓库目录>/ext/config.local.json` | 自定义扩展自动配对文件路径 |
| `UACT_UPLOAD_ROOTS` | 系统临时目录、`~/.uact/uploads` | 允许上传/截图的根目录白名单（Windows 用 `;` 分隔，POSIX 用 `:`） |
| `UACT_FORBIDDEN_URL_HOSTS` | `gemini.google.com,bard.google.com` | 额外禁止访问的域名（逗号分隔，与默认值合并） |
| `UACT_ALLOWED_CDP_PORTS` | `9222,9332,9444,9445,9446` | 允许直连的原始 CDP 端口白名单 |
| `UACT_ALLOWED_APPS` | `notepad`（Win）/ 内置应用清单（Linux） | 桌面 `uact launch` 白名单（`别名=绝对路径`，Win 用 `;` / POSIX 用 `:`） |
| `UACT_ADB_PATH` / `UACT_ADB_ALLOWED_PACKAGES` | 自动发现 `adb` / 不限包名 | 指定 `adb` 绝对路径或限制可启动 Android 包名（详见 [`docs/ANDROID.md`](./docs/ANDROID.md)） |
| `UACT_OCR_ENGINE` / `UACT_OCR_LANG` | `auto` / 引擎默认 | 指定 OCR 引擎（`auto\|rapidocr\|winrt\|tesseract`）与语言提示（详见 [`docs/OCR.md`](./docs/OCR.md)） |

---

## 运行测试

AT-SPI 测试需要 PATH 中有 `python` 命令（Python 3）。RapidOCR 实测取决于本地安装情况。

```bash
npm test
# 或
node --test --test-concurrency=1 test/adb.test.mjs test/browser-actions.test.mjs test/browser-mcp.test.mjs test/collection.test.mjs test/flow.test.mjs test/linux.test.mjs test/observe-opts.test.mjs test/ocr.test.mjs test/setup.test.mjs test/unit.test.mjs test/v25.test.mjs test/v28-micro.test.mjs
```

可选的 `test/e2e-collection.mjs` 只适用于已安装 Chrome 且 临时目录可写的 Windows，使用隔离的浏览器配置和本地模拟网关。

仓库同时附带两套本地真浏览器实测靶场：
- [`test/bench6.html`](./test/bench6.html) + [`test/e2e-bench.mjs`](./test/e2e-bench.mjs)：6 难关复杂表单/弹窗/上传靶场；
- [`test/stealth-bench.html`](./test/stealth-bench.html)：行为生物特征（鼠标弧度、按键驻留、连点分布、拖拽、滚轮）、`Runtime.enable` 陷阱与密码脱敏靶场。

---

## 设计参考

- 设计标签页的会话归属与清理、工具发现和 `setup` 入口时，我们参考了 [jackwener/BrowserMCP](https://github.com/jackwener/BrowserMCP)。
- 按网站保存和复用操作经验的思路来自 [jackwener/Kaze](https://github.com/jackwener/Kaze)。

在 uact 中，你明确选择要保存的操作。匹配只给建议，页面改版后先验证修复方案，再另存为新版本。uact 没有嵌入这两个项目。

---

## 开源协议

MIT © 2026 **跑通再说 / ShipFirst** — 详见 [LICENSE](./LICENSE)。
