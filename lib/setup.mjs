import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT_CODES, TOOL_ROOT, validateAliasName } from './config.mjs';

const cli = path.join(TOOL_ROOT, 'uact.mjs');
const extensionPath = path.join(TOOL_ROOT, 'ext');
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{4,32}$/.test(id);
const extensionHelp = '在目标 Chrome 配置文件打开 chrome://extensions，核对来源和权限后手动加载已解压的扩展，选择 extensionPath 指向的 ext 目录。已安装时先核对连接，勿重复安装。';
const mcpHelp = '需要 MCP 时，用 doctor --instance <别名或ID> --workspace <本地可信配方目录> 获取 stdio 参数。仅手动注册到可信客户端。';

async function probe(apiCall) {
  try {
    const res = await apiCall('GET', '/health', null, { timeoutMs: 4000 });
    if (res?.ok && res.data?.ok === true) return { state: 'online', data: res.data };
    const error = res?.data?.error;
    // In 2.9 both missing metadata and a failed connection use "unreachable".
    // Accept only the local readGatewayInfo missing-file result. Never echo its message.
    if (res?.ok === false && res.status === 0 && error?.code === 'unreachable' &&
        error.retry === undefined && typeof error.message === 'string' &&
        /^Gateway not running \(.+ not found\)\. Run: node uact\.mjs daemon start$/.test(error.message)) {
      return { state: 'missing' };
    }
  } catch { /* Do not expose downstream errors or infer that a launch is safe. */ }
  return { state: 'unknown' };
}

function requestStart(desktop) {
  const args = [cli, 'daemon', 'start'];
  if (!desktop) args.push('--browser-only');
  // Only the short-lived CLI is awaited. The CLI owns the detached daemon.
  return new Promise(resolve => {
    childProcess.execFile(process.execPath, args, {
      windowsHide: true, shell: false, timeout: 25000, maxBuffer: 256 * 1024,
    }, error => resolve(!error));
  }).catch(() => false);
}

function workspacePath(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value) ||
      /^[\\/]{2}/.test(value)) return null;
  try {
    const dir = fs.realpathSync(path.resolve(value));
    if (/^[\\/]{2}/.test(dir) || !fs.statSync(dir).isDirectory()) return null;
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return dir;
  } catch { return null; }
}

function connected(ext) {
  if (ext?.connected !== true || !Array.isArray(ext.instances)) return [];
  return ext.instances.filter(x => validId(x?.instanceId)).map(x => ({
    id: x.instanceId,
    browser: typeof x.browser === 'string' && /^(Chrome|Edge|Edg)\/\d{1,4}$/.test(x.browser) ? x.browser : 'unknown',
    version: typeof x.version === 'string' && /^\d{1,4}(\.\d{1,4}){1,3}$/.test(x.version) ? x.version : 'unknown',
  }));
}

function format(result) {
  const lines = [
    'uact ' + result.command + ' · ' + result.reason + ' · exit ' + result.exitCode,
    '网关 ' + result.gateway + '，桌面 ' + result.desktop + '，启动请求 ' + result.start,
    '扩展连接 ' + result.instances.length,
    ...result.instances.map(x => '  ' + x.id + '  ' + x.browser + '  v' + x.version),
    ...result.guidance,
    '扩展目录 extensionPath ' + result.extensionPath,
  ];
  if (result.mcp) lines.push('MCP stdio 手工注册参数', JSON.stringify(result.mcp, null, 2));
  return lines.join('\n');
}

export async function runSetup(cmd, flags, apiCall) {
  const result = {
    command: cmd === 'setup' || cmd === 'doctor' ? cmd : 'invalid',
    gateway: 'unchecked', start: 'none', desktop: 'unknown',
    extensionPath, instances: [], mcp: null, guidance: [],
  };
  function finish(code, reason, hint) {
    if (hint) result.guidance.push(hint);
    if (reason === 'extension_disconnected') result.guidance.push(extensionHelp);
    if (reason === 'gateway_missing') result.guidance.push('首次使用请先运行 setup，再按提示到 chrome://extensions 加载扩展。');
    if (result.instances.length && !result.mcp) result.guidance.push(mcpHelp);
    Object.assign(result, { ok: code === 0, exitCode: code, reason });
    process.stdout.write((flags?.json === true ? JSON.stringify(result) : format(result)) + '\n');
    return code;
  }

  const allowed = ['json', 'instance', 'workspace', 'browser', 'upload-dir'];
  if (cmd === 'setup') allowed.push('desktop');
  if (result.command === 'invalid' || !flags || Object.keys(flags).some(k => !allowed.includes(k)) ||
      ['json', 'desktop', 'browser'].some(k => flags[k] !== undefined && typeof flags[k] !== 'boolean') ||
      (flags.browser && !flags.workspace) || ('upload-dir' in flags && !flags.browser) ||
      (flags.instance !== undefined && (!validateAliasName(flags.instance) ||
        flags.instance !== flags.instance.trim() || flags.instance.startsWith('--')))) {
    return finish(EXIT_CODES.BAD_ARGS, 'invalid_args', '请核对选项。只有 setup 支持 --desktop。');
  }
  const workspace = flags.workspace === undefined ? undefined : workspacePath(flags.workspace);
  if (workspace === null) {
    return finish(EXIT_CODES.ENV_BLOCKED, 'workspace_unavailable', '请指定已有、可读写的本地可信目录，工具不会创建目录。');
  }
  const uploads = flags['upload-dir'] === undefined ? undefined : workspacePath(flags['upload-dir']);
  if (uploads === null || (uploads && (uploads === workspace || uploads === path.parse(uploads).root))) {
    return finish(EXIT_CODES.ENV_BLOCKED, 'upload_dir_unavailable', '请单独指定已有的本地上传目录，不能指向根目录或配方目录。');
  }
  if (!fs.existsSync(path.join(extensionPath, 'manifest.json'))) {
    return finish(EXIT_CODES.ENV_BLOCKED, 'extension_missing', '请先核对本地 uact 包是否完整。');
  }

  let health = await probe(apiCall);
  if (cmd === 'setup' && health.state === 'missing') {
    health = await probe(apiCall);
    if (health.state === 'missing') {
      result.start = await requestStart(flags.desktop === true) ? 'cli_ok' : 'cli_failed';
      health = await probe(apiCall);
    }
  }
  result.gateway = health.state;
  if (result.start === 'cli_failed') {
    return finish(EXIT_CODES.ENV_BLOCKED, 'start_failed', '启动命令未正常完成。先运行 doctor 确认现状，不自动重试。');
  }
  if (health.state !== 'online') {
    if (health.state === 'missing' && result.start === 'none') {
      return finish(EXIT_CODES.UNREACHABLE, 'gateway_missing', '未找到本地网关记录。确认没有其他网关在启动后，按需运行 setup。');
    }
    return finish(EXIT_CODES.OUTCOME_UNKNOWN, 'gateway_unconfirmed', '网关状态无法确认。先查 daemon status，勿重复启动。');
  }

  const { ext, desktop, cua } = health.data;
  const dt = desktop ?? cua;
  result.desktop = dt?.enabled === false || dt?.status === 'disabled' ? 'disabled'
    : dt?.status === 'ready' ? 'ready' : 'unknown';
  result.instances = connected(ext);
  if (flags.desktop && result.desktop !== 'ready') {
    return finish(EXIT_CODES.ENV_BLOCKED, 'desktop_unavailable', '桌面通道未就绪，保留现有网关模式。只用浏览器可省略 --desktop。');
  }
  if (!result.instances.length) {
    return finish(EXIT_CODES.ENV_BLOCKED, 'extension_disconnected', '网关已响应，未确认扩展连接。加载后运行 doctor。');
  }

  const requested = flags.instance;
  if (!requested && result.instances.length !== 1) {
    return finish(EXIT_CODES.ENV_BLOCKED, 'instance_required', '多个实例在线，请明确指定 --instance，不自动选择。');
  }
  // Same alias precedence as resolveInstanceAlias, using only this health response.
  const aliases = ext.aliases ?? {};
  const id = requested && Object.hasOwn(aliases, requested)
    ? aliases[requested] : requested || result.instances[0].id;
  const selected = result.instances.find(x => x.id === id);
  if (!selected || (requested !== id && result.instances.some(x => x.id === requested)) ||
      (Object.hasOwn(aliases, id) && aliases[id] !== id) || id.startsWith('--')) {
    return finish(EXIT_CODES.ENV_BLOCKED, 'instance_unavailable', '目标未连接或别名与实例 ID 冲突，请核对目标，不自动切换。');
  }
  result.instanceId = selected.id;
  if (workspace) {
    result.mcp = {
      command: process.execPath,
      args: [cli, 'mcp', '--instance', selected.id, '--pin-instance', '--workspace', workspace],
    };
    if (flags.browser) {
      result.mcp.args.push('--browser');
      if (uploads) result.mcp.args.push('--upload-dir', uploads);
      result.guidance.push('浏览器模式只接受 pages/ 内登记的页面。写入、点击和文件选择可能触发站点外发，操作前须核实授权。');
    }
    result.guidance.push('已按当前实例 ID 生成参数。请核对实例和配方目录后手动注册。未写客户端配置，未执行配方。');
  }
  return finish(EXIT_CODES.OK, 'connected', '仅确认本地连接，不验证页面权限、登录状态或配方执行结果。');
}
