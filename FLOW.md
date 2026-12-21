# uact flow · 保存和复用已核验的页面操作

本页介绍 CLI。使用 MCP 时，请按 [浏览器模式](BROWSER-MCP.md) 预先登记页面和允许填写的字段。MCP 的 `uact_flow` 接受流程名称和参数，不接受任意步骤。CLI 的独立工作目录不共享 MCP 的操作锁，不要跨入口重试结果不明的任务。

适用于已授权的 Chrome 扩展标签页。先看页面，选定要保存的操作，再用 `learn` 执行并验收。之后用 `match` 查询建议，人工选定名称后才能 `run`。工具不会打开、切换或激活标签页。

## 最小示例

以下是 PowerShell 示例。先在已授权的 HTTPS 测试页或本机 localhost 页面准备对应元素，再把示例目标替换为实际的 `ext:<instanceId>:<tabId>`。使用已安装的 `uact` 命令，源码目录中也可将它替换成 `node ./uact.mjs`。演示页面结构如下。

```html
<main>
  <h1 id="profile-page">编辑个人资料</h1>
  <span id="account">示例账号甲</span>
  <h2 id="editor">基本信息</h2>
  <label for="title">标题</label>
  <input id="title" type="text">
</main>
```

先查当前页。工作目录须已存在，建议用专用本地目录。`marker` 和 `assert` 要选文字稳定的小标题或标签。若选中包含字数、实时预览或保存提示的整块容器，输入后文本会变，复核可能返回 `outcome_unknown` 并锁定任务。

Windows PowerShell 5.1 默认向外部命令传递管道文本时可能把中文替换成问号。请在同一终端先运行下面的编码设置，或使用能发送 UTF-8 的调用程序。

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$tab = 'ext:offline:23'
$dir = './flows'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
uact snap $tab --flows $dir --json
uact flow match $tab --workspace $dir --json
```

`snap --flows <flowDir> --json` 在快照内附加 `flowMatch`，内容与独立的 `flow match` 一致。快照有 `challengeHint` 时直接跳过匹配，返回 `flowMatch.ok=false` 和 `reason=human_required`。查看快照时请留意页面本身可能含有隐私信息。

`matches` 列出匹配的名称。恰好一条时 `suggestion` 给出名称，零条或多条时为 `null`。始终 `autoRun=false`。匹配只读，`locked=true` 表示有待核实的填入操作。

### 首次学习和再次运行

`learn` 会实际执行填入。确认目标、账号和字段后，才把本次授权写成 `confirm:true`。只在已确认不会因输入而外发或提交的普通测试表单上使用下例。

```powershell
'{"marker":"#profile-page","identity":"#account","steps":[{"op":"assert","selector":"#editor"},{"op":"fill","selector":"#title","param":"title"}],"values":{"title":"Draft A"},"confirm":true}' |
  uact flow learn $tab --workspace $dir --name draft --stdin --json

uact flow match $tab --workspace $dir --json

'{"values":{"title":"Draft B"},"confirm":true}' |
  uact flow run $tab --workspace $dir --name draft --stdin --json
```

每次填入都要单独确认并传入全部参数。不要将用户原文、密钥或个人信息直接写到命令行、脚本或历史记录中。实际使用时由调用程序通过 UTF-8 stdin 提供本次 JSON。

只读流程可以省去 `values` 和 `confirm`，运行时无需 stdin。

```powershell
'{"marker":"#profile-page","identity":"#account","steps":[{"op":"assert","selector":"#editor"}]}' |
  uact flow learn $tab --workspace $dir --name inspect --stdin --json
uact flow run $tab --workspace $dir --name inspect --json
```

### 页面改版和回退

如果标题框从 `#title` 改成了 `#new-title`，先检查页面，确认用途、网址和身份一致，再提交完整的新定位方案。修复必须保留步骤类型、顺序、参数名和身份绑定方式，不接受参数值或确认开关。

```powershell
'{"marker":"#profile-page","identity":"#account","steps":[{"op":"assert","selector":"#editor"},{"op":"fill","selector":"#new-title","param":"title"}]}' |
  uact flow repair $tab --workspace $dir --name draft --stdin --json
```

修复执行两次只读检查，返回 `verified=preflight` 和新版名称，例如 `draft-v2`。原档 `draft` 保留。要实际复验新版，用上面的 `run` 示例改成 `--name draft-v2` 并重新确认。页面回退后可显式选择 `--name draft`，仍须通过全部检查。网址或账号变更需要重新授权并另起名称学习。

## 验收和边界

- 每条流程支持 1 至 16 步。仅接受 `assert` 和 `fill`。所有断言都是前置条件，执行后会复核。页面标记和每个目标必须唯一且可见。选择器仅接受 `#id`、`[name="slug"]`、`[data-testid="slug"]`，限当前主文档，标识须以英文字母开头，后接字母、数字、下划线或短横线。名称及参数名用非敏感英文小写短名，以字母开头，最长 48 字符。参数不可重复。
- 存档绑定扩展实例、完整地址（含查询串和片段）的摘要、页面结构及可见标记。填入必需 `identity`，应指向当前账号唯一、稳定、可见的文本。两个账号若显示相同文本，工具无法区分。只读流程省略身份时无法检测同页切号。元素顺序、文案或标签改变可能需要重新复核。
- 仅支持浏览器隔离世界可用 Web Crypto 的页面。固定程序通过 `/eval` 运行，拒绝自定义代码、临时引用、上传、点击、按键和提交。文字输入仅允许可编辑的普通文本框或多行文本框。验证码、敏感字段和疑似登录表单应交给人处理。检测依赖可见页面信号，不能代替人工核对。
- 填入通过 DOM 赋值并派发普通 `input` 事件，不移动焦点。页面自己的监听器可能自动保存、联网或提交，存在这些行为时请勿使用。立即回读后等待 500 毫秒再次检查页面、身份和字段值。只有两次都通过才报告 `verified=field_values`。该结果仅覆盖检查窗口内的字段状态，无法证明后续异步回写、刷新后持久化、受控表单的业务状态或提交成功。工具不主动刷新页面。
- 存档 `<name>.flow.json` 只写入版本、定位属性类型和位置、操作结构及摘要，不写入字段值、原始身份文本、原始选择器、URL、截图或临时 ref。摘要用来比对，不提供保密或来源认证。只使用自己管理的可信目录，勿将存档公开。
- 返回单行 JSON。退出码 0 表示本次命令成功，1 表示失败。遇到 `identity_changed`、`page_changed`、`ui_changed`、`ambiguous_element` 等错误应停下核对。输入前会在工作目录建立实例级 `.pending-*` 锁。断连、回写不一致、部分执行或进程中断可能留下锁。遇到 `outcome_unknown` 时禁止自动重试或换目录绕过。先由人核实页面与业务记录并确认没有运行中的任务，确认结果后再由目录管理者归档对应锁文件。修复不会解锁。
