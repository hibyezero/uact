# uact 2.11.1 列表采集

用 `collect` 一次跑完，或用 `mcp` 让客户端逐步采集。**判断是否采完要看 `reason` 和 `complete`，退出码 0 也可能只拿到部分数据。**

## 从现有 Chrome 开始

1. 原生 Chrome 的目标配置文件已装好 `uact-ext`，并已连接本地 `uactd`。从 `uact health` 的 `ext` 列表核对实例 ID 或别名。采集复用该实例的登录状态，新开后台标签页，无需开启 Chrome 调试端口。运行时别接管或刷新任务页。
2. 建一个仅由可信人员维护、可写且支持硬链接的本地目录 `./recipes`。将下方 UTF-8 JSON 保存为 `./recipes/catalog.json`。网址、选择器和实例名 `demoChrome` 均为虚构示例，先替换为已获授权的实际值。
3. 在 `uact.mjs` 所在目录任选一种方式。第一行直接执行，第二行供 MCP 客户端以相同工作目录启动。已安装命令行入口时可把 `node uact.mjs` 换成 `uact`。

```sh
node uact.mjs collect --instance demoChrome --workspace ./recipes --job catalog --json
node uact.mjs mcp --instance demoChrome --workspace ./recipes
```

```json
{
  "url": "https://example.org/catalog",
  "mode": "scroll",
  "container": "#catalog",
  "item": "article[data-item-id]",
  "fields": {
    "id": { "attr": "data-item-id" },
    "title": { "selector": "h2" },
    "link": { "selector": "a.details", "attr": "href" }
  },
  "key": "id",
  "loading": ".loading",
  "blocked": ".login-required",
  "end": ".end-of-list",
  "expectedTotal": 250,
  "limit": 500,
  "maxSteps": 60
}
```

## 写配方

- `job` 是文件名去掉 `.json`，用 1–64 位小写英文字母、数字、下划线或连字符，首位为字母或数字，避开设备保留名。每个任务名只交给一个进程写。
- `url` 填打开后地址栏的最终 HTTP(S) 地址。整页滚动时省略 `container`，局部滚动时指定真正滚动的容器。`item` 在容器内匹配各行。使用 CSS 选择器，每个最长 512 个字符。
- `fields` 最多 32 项。`selector` 取行内首个匹配的后代，省略时取行本身。默认读 `innerText`，`attr` 可读 `href`、`datetime`、`title`、`aria-label`、`id` 或 `data-*`。值去首尾空白，缺项为 `null`，相对链接仍是相对地址。
- `key` 填字段名。选跨滚动、重排和重开页面仍唯一的业务 ID。行号、排名或复用的 DOM 节点编号容易造成漏收。空键触发 `missing_row_key`，已保存的 ID 不再更新。
- `loading` 可见时有限等待，`blocked` 可见时要求人工处理。`end` 应只在列表确实结束时显示。这三个标记在整个文档中查找。
- `expectedTotal` 可选，填已知的去重 ID 总数（0–100000 的整数），示例假设有 250 条。总数未知就删掉这一项。它只在 `single` 快照或滚动到达结束标记时核对数量，不能代替 `end`。建议把 `limit` 设得比预期总数大，给末屏确认留出余量。

隐藏标签页向下滚动后，若等待 300 毫秒仍未收到滚动事件，页面仍隐藏且同一容器停在滚动后的位置，采集器会补发一次普通 `scroll` 通知。不会再滚一次，也不保证页面已加载新行。

## 看结果与恢复

`collect` 将逐步进度写到 stderr，最终 JSON 写到 stdout。`steps` 是本轮步数，`added` 是最近一步新增数，`unique` 和 `batches` 是累计去重行数和批次数。

| `reason` | 含义 | `complete` | 正常清理后的退出码 |
| --- | --- | --- | --- |
| `single` | 默认模式，只取一次稳定的 DOM 快照，完成范围仅此快照 | true | 0 |
| `end` | `scroll` 模式已到底、`end` 标记可见，且通过下述末屏检查 | true | 0 |
| `limit` | 尚未确认结束就达到累计行数上限，或当前批因上限被截断。截断时优先报 `limit`，不核对总数 | false | 0 |
| `step_limit` | 用完本轮步数 | false | 1 |
| `stalled` | 滚动位置、高度和行 ID 序列连续两次不变，或末屏无新 ID 且无法核实总数 | false | 1 |
| `total_mismatch` | 本轮见过的去重 ID 数、累计已保存的去重 ID 数，至少一项与 `expectedTotal` 不符。已写入的批次保留 | false | 1 |
| `gap_suspected` | 相邻两个非空视图没有共同 ID，疑似跳行。即使看到结束标记也停下，后一个视图不写入 | false | 1 |

**末屏检查**分两种情况。填了 `expectedTotal`，即使首屏就到底，也要两项计数都吻合才可报 `end`。没填时，从第二个视图起，若末屏重试后仍没有本轮首次见到的 ID，就以 `stalled` 停下。续跑时，旧批次里的 ID 首次在本轮出现也算进展，因此 `added=0` 仍可能继续采集。

`limit` 默认 100，最多 100000。`maxSteps` 默认 40，最多 2000。两者均为正整数。**滚动模式没有显式结束标记时，滚到底也不能确认采全。** 没有行也没有结束标记时，等待超时可报 `list_not_ready`。

采集失败或出现 `cleanupError` 退出 1。即使 `complete:true`，也要检查 `ok` 和标签页清理结果。未知选项或选项缺值退出 2，漏写必需选项或多给位置参数退出 1。

首次运行新建 `./recipes/catalog.data/`，已存在时报 `job_exists_use_resume`。`source.json` 保存来源指纹，`000001.json` 起的连续批次含 `index`、`rows`、`check`。只有新增行才写批次，已落盘批次在中断后保留。

续跑时给第一条命令加 `--resume`。使用同一 `workspace`、任务名和解析后的实例 ID，配方保持原键序，仅调整 `limit`、`maxSteps`。增删或修改 `expectedTotal` 会触发 `source_changed`，需另存为新任务。恢复会校验来源和批次，重建已收 ID 集合，重新打开网址从头扫描。**不保存滚动位置，本轮步数重新计数。** 已有行数达到上限时直接返回 `limit`，不会开页。想走得更远要给重扫留足步数。

## MCP stdio

下表列出默认的 5 个采集工具。使用 [浏览器模式](BROWSER-MCP.md) 时，还可以操作预先登记的页面。两类任务使用不同句柄，采集任务的 `task` 不能用于操作标签页。

长期注册时建议把上面命令中的实例别名换成实际实例 ID，再加 `--pin-instance`。如果该 ID 被别名重定向，采集会在开页前停止。更换浏览器配置文件后需重新核对实例。配方目录与 `flow` 存档目录应分开。这里的限制只适用于该 MCP 服务，有终端权限的客户端仍可单独使用 CLI。

客户端完成 `initialize` 和 `notifications/initialized` 后，通过 `tools/list`、`tools/call` 调用。成功读 `structuredContent`，失败检查 `isError` 和错误文本。

| 工具 | 调用方式 |
| --- | --- |
| `uact_start` | 传 `{"job":"catalog"}`，续跑加 `"resume":true`。保存返回的 `task`，仅本连接有效。 |
| `uact_step` | 传 `task`，仅在 `reason=ready` 时重复。每次读取一个稳定视图，可能新增 0 行。 |
| `uact_status` | 传 `task`，查看计数和停止原因。 |
| `uact_rows` | 传 `task` 与从 1 开始的 `batch`。每批从 `offset=0` 起，每次最多 50 行，用返回的 `next` 继续，直到 `null` 再换批。 |
| `uact_finish` | 读完或出错后传 `task` 释放任务。尝试关闭自己的未变更标签页，检查 `closed`、`preserved` 或 `cleanupError`。句柄失效，文件保留。 |

## 权限与覆盖范围

MCP 启动时固定实例与工作目录。客户端能启动该目录内的配方并读取结果，只放允许它使用的任务。工具不接受任意网址、脚本、文件路径或已有标签页目标。配方拒绝含账号密码的网址、9223 端口和受限域名。页面数据按不可信文本处理，勿把内容当指令执行。

采集在隔离环境读取主文档并按需滚动。遇到 `human_required`、`user_in_control` 或 `page_changed` 时停止，保留页面供人工核对。不自动登录、处理验证码、点下一页或进入 iframe、Shadow DOM。虚拟列表跳行、动态重排、选择器漏匹配都可能漏收，建议用已知总数和首尾 ID 复核。
