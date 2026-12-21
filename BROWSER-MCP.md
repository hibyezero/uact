# uact 2.11.1 · 浏览器 MCP

用同一个本地网关连接已授权的 Chrome 或 Edge。需要固定脚本时直接用 CLI。希望客户端发现工具、管理任务和分批读结果时，用 stdio MCP。两者共用执行能力，本文没有对速度做比较。

| 启动方式 | 工具 | 可操作范围 |
| --- | ---: | --- |
| 默认 | 5 | [按本地配方采集列表](COLLECTION.md)，原来的启动参数继续有效 |
| 加 `--browser --pin-instance` | 13 | 保留采集，增加下表八个工具。必须指定实际浏览器实例 ID |
| 再加 `--upload-dir` | 13 | 允许从指定目录选择已登记的文件，仍需页面单独放行 |

## 首次配置

1. 按 [SETUP.md](SETUP.md) 连接扩展。准备本地可信目录，例如 `./recipes/pages`。需要上传时另建专用目录，放在网关允许的上传根目录内。不要选择整个个人目录。
2. 在项目根目录运行下面的命令。将 `demoChrome` 换成目标实例别名或 ID。无需上传就去掉最后一组参数。
3. 核对输出的 `mcp.command` 和 `mcp.args` 后手动注册到客户端。命令会固定当前实例 ID。更新后重新连接客户端，在工具列表核对数量。诊断不会写客户端设置。

```sh
node uact.mjs doctor --browser --instance demoChrome --workspace ./recipes --upload-dir ./approved-files --json
```

## 哪个页面可以做什么

把配置保存在 `recipes/pages/demo.json`，通过 `{"page":"demo"}` 指定。下面是本地测试页示例，需先准备相符的页面并替换端口。仅查看状态时只保留 `url`、`marker` 和 `read`。

```json
{
  "url": "http://127.0.0.1:8080/fixture",
  "marker": "#profile-page",
  "identity": "#account",
  "identitySha256": "f9ddb9c30a003805d9b16113734b2b7f0b3520f0ac1d787f361138aef66054e7",
  "read": { "status": "#status" },
  "buttons": { "expand": { "selector": "#expand", "text": "展开", "after": "#details" } },
  "fields": { "title": "#title" },
  "uploadAllowed": true,
  "files": {
    "sample": {
      "selector": "#attachment",
      "filename": "sample.txt",
      "size": 30,
      "sha256": "ec022e625edf15551c808632873d98d7cf30894635ddb9e9d955fb10a293bffe"
    }
  },
  "flows": { "draft": { "fields": ["title"] } }
}
```

示例身份是页面上可见的 `LOCALDEMO`。身份摘要取唯一元素 `innerText.trim()` 的 UTF-8 SHA-256 小写十六进制。选能唯一标识账号的稳定文字，两个账号同名时不要授权。只在 HTTPS 或可信 localhost 环境中使用写入功能。示例文件是无换行的 ASCII 文本 `locally generated fixture only`，大小以字节计，摘要按文件原始字节计算。

页面和动作的别名用小写字母开头，随后可用小写字母、数字、下划线及连字符，最长 48 个字符，避开设备保留名。定位只接受主文档内唯一的 `#id`、`[name="title"]` 或 `[data-testid="title"]`。标记请选择稳定的小标题。请在重新打开页面前完成本地配置更新，进行中的任务遇到配置变化会停止。

## 新增工具

`T` 代表本次 `uact_open` 返回的随机句柄，不能替换成其他会话或现有浏览器标签页的编号。

| 工具 | 参数示例 | 核验内容 |
| --- | --- | --- |
| `uact_open` | `{"page":"demo"}` | 在固定实例新开后台标签页，检查精确地址、标记和声明的身份 |
| `uact_snapshot` | `{"tab":"T"}` | 只读已声明的文字区域，不返回整页、输入框或截图 |
| `uact_scroll` | `{"tab":"T","deltaY":400}` | 返回前后位置。单步最多 2000 像素，负数向上，位置变化不足以证明列表已加载 |
| `uact_click` | `{"tab":"T","button":"expand","confirm":true}` | 明确的 `type="button"`，文案相符，操作后 `after` 元素需从不可见变为可见 |
| `uact_fill` | `{"tab":"T","field":"title","value":"草稿","confirm":true}` | 普通文本框，立即和延时复核值，不保存本次值为流程 |
| `uact_upload` | `{"tab":"T","file":"sample","confirm":true}` | 直接选择单个已登记文件，核对文件名和大小。返回 `file_selected` 只证明选择器状态 |
| `uact_flow` | `{"tab":"T","action":"match"}` | 匹配、学习、运行或只读修复已登记的填表流程 |
| `uact_close` | `{"tab":"T"}` | 仅关闭本会话仍能确认归属的页面。连接正常结束时也尝试清理 |

### 复用和改版

`uact_flow` 使用本地 `flows.draft.fields` 指定的字段顺序，流程存于工作目录的 `flows/demo/`。每次学习或运行都需要单独授权和本次输入。示例依次展示不同调用，请按任务选用。

```json
{"tab":"T","action":"learn","name":"draft","values":{"title":"第一次"},"confirm":true}
{"tab":"T","action":"match"}
{"tab":"T","action":"run","name":"draft","values":{"title":"第二次"},"confirm":true}
{"tab":"T","action":"repair","name":"draft"}
```

页面改版时，先检查账号和控件含义，核对并更新本地配方，再开新页。旧定位不再适用时，`repair` 只读复核并另存新版，返回新名称。确认后显式运行新版。不会自主猜测新的按钮或重发操作。[CLI 流程说明](FLOW.md) 列出了校验边界。

## 使用边界

- 点击、填入和文件选择都可能立刻触发网站请求。只给已核实、获授权的操作配置权限。`confirm:true` 是调用方声明，服务本身不弹出人工批准框。不要登记发布、付款、删除等高风险动作。
- 上传目录只放本次获准的普通文件。禁用路径穿越、软链接和硬链接。站点可能在选择文件时就开始上传，工具无法确认远端接收结果。
- 遇到 `outcome_unknown` 不自动重试。保留现场和工作目录里的 `.pending-*` 锁，人工核对实际结果、关闭冲突任务后再归档该锁。身份、网址、接管状态不确定时会保留页面。
- 只给可信客户端开放本机目录。调用参数和返回文字可能出现在客户端日志。勿提交密码、验证码、个人资料、工作区、文件或流程存档。网页文字按不可信数据处理。MCP 的工具范围不会限制客户端已有的终端权限。
