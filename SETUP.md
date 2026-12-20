# uact 2.11.1 首次使用

在 `uact.mjs` 所在目录打开终端。准备好 Node.js、原生 Chrome 和可信的 uact 本地副本。以下命令都用同一个入口。已安装 `uact` 命令时，可将 `node uact.mjs` 换成 `uact`。

## 先接通 Chrome

```sh
node uact.mjs setup
```

1. 首次使用时，`setup` 检查本地网关。连续两次收到 CLI 明确的网关记录缺失结果，才会静默调用一次 `daemon start --browser-only`，随后复查健康状态。启动时网关按原有机制维护自己的运行文件。若发现已有网关，保留现有模式。不要并行启动多份。
2. 如果提示 `extension_disconnected`，先确认要使用的 Chrome 个人资料。在该窗口打开 `chrome://extensions`，检查扩展是否已加载。首次安装请核对本地包来源及权限，在获得授权后打开开发者模式，选择“加载已解压的扩展程序”，选输出中 `extensionPath` 指向的整个 `ext` 目录。已安装时先检查是否启用、版本和连接状态。企业策略不允许时请停下。无需开放 Chrome 调试端口。
3. 运行 `node uact.mjs doctor`。它只检查本地文件条件与网关健康状态，不启动服务、打开标签页或执行配方。看到 `connected` 后核对浏览器、扩展版本和实例 ID。多个实例在线时，用 `--instance` 明确选择，无法确认时不会自动换一个。

只有确实需要桌面通道，且准备在交互桌面首次启动时，才用 `node uact.mjs setup --desktop`。若已有网关未启用桌面通道，命令报告 `desktop_unavailable`，不会停服或切换模式。两条命令都不会自动安装扩展、修改客户端配置或提升权限。

## 直接用 CLI，或按需注册 MCP

日常命令或固定脚本直接调用 CLI。需要让 Agent 分步采集、读取批次时，可让 MCP 客户端通过 stdio 启动同一个入口。两种用法共用本地网关和选定的 Chrome 实例。默认 MCP 只提供 5 个配方采集工具。要启用浏览器操作、填表、文件选择和流程复用，请按 [浏览器 MCP](BROWSER-MCP.md) 配置 `--browser` 模式。该模式共 13 个工具，仍不接受任意网址、脚本或桌面指令。

先准备一个专用的、可信人员维护的本地配方目录。采集会创建检查点，目录需可读写且支持硬链接。不要选整个用户目录、下载目录或可由陌生人改写的目录。配方格式与续采规则见 [COLLECTION.md](COLLECTION.md)。

以下示例中的 `demoChrome` 和 `./recipes` 都要换成自己的值。两条命令任选其一，已有网关优先用第一条。

```sh
node uact.mjs doctor --instance demoChrome --workspace ./recipes --json
node uact.mjs setup --instance demoChrome --workspace ./recipes --json
```

- 在输出中确认 `ok: true`、`instanceId` 和配方目录。复制 `mcp` 对象里的 `command` 与 `args` 到可信客户端的 **stdio** 服务设置中，服务名可填 `uact`。保留数组中每个参数的边界，路径含空格也无需手工拼接命令。客户端外层配置格式由客户端决定。
- 参数使用当前 Node 和 CLI 的绝对路径、真实实例 ID、`--pin-instance` 与工作区绝对路径。即使用别名查询，生成的参数也固定到当次核对的 ID。更换浏览器实例后重新核对再生成。省略工作区时 `mcp` 为 `null`。只有一个实例在线时可省略 `--instance`，仍需核对生成的 ID。
- 不要把 `setup` 或 `doctor` 本身注册成 MCP 服务。参数生成后尚未注册，也未验证握手。按需启用后检查客户端能否列出 `uact_start`、`uact_step`、`uact_status`、`uact_rows`、`uact_finish`。先用无敏感数据的已授权测试页验收，结束任务时调用 `uact_finish`，检查 `closed`。
- 扩展会沿用该 Chrome 实例的登录状态。只运行已审阅的配方，页面返回的内容按不可信数据处理。复用自动化前先检查页面和目标，页面变化或结果不明时停止并复核。修复后先做只读验证，避免重复提交、发送或支付。诊断不会自动学习、修复或重放脚本。

## 读懂结果

| 退出码 | 含义与下一步 |
| --- | --- |
| 0 | 本地网关和选定扩展已连接。页面权限、采集完整性、硬链接能力及客户端注册仍需分别验证。 |
| 2 | 参数无效。检查缺值、未知选项及 `--desktop` 的使用范围。 |
| 3 | 只读检查未找到网关记录。确认没有其他启动任务后运行 `setup`。 |
| 6 | 网关状态不确定，包括超时、认证失败、已有记录但连接失败。先查 `node uact.mjs daemon status`，不要反复启动。 |
| 7 | 本地条件未满足。按 `reason` 和 `guidance` 核对工作区、扩展、实例、桌面通道或启动结果。 |

`--json` 向标准输出写一个对象。诊断不回显网关原文、凭据、私有页名或标签列表。注册参数包含本机路径和实例 ID，分享前请脱敏。
