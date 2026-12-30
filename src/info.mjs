import fs from 'node:fs';
import path from 'node:path';
import {
  homeDir,
  piAgentDir,
  opencodeConfigDir,
  opencodeDataDir,
  opencodeCacheDir,
  opencodeStateDir,
  codexHome,
  claudeHome,
  agyHome,
  geminiHome,
  appDir,
  managedBin,
  vendorAgyCandidates,
  claudeVendorEntry,
  claudeVersionsDir,
  claudeCacheDir,
  claudeStateDir,
} from './paths.mjs';
import {
  TOOLS,
  toolByName,
  getInstalledStatus,
  findConflictEntries,
  findVendorAgy,
  isManagedBound,
} from './tools.mjs';

const STATUS_LABEL = {
  true: '存在',
  false: '未生成',
};

function statPath(p) {
  if (!p) return { exists: false, symlink: null, type: null, broken: false };
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      let target = null;
      try {
        target = fs.readlinkSync(p);
      } catch {
        /* ignore */
      }
      let broken = false;
      try {
        fs.statSync(p);
      } catch {
        broken = true;
      }
      return { exists: true, symlink: target, type: '链接', broken };
    }
    return {
      exists: true,
      symlink: null,
      type: st.isDirectory() ? '目录' : st.isFile() ? '文件' : '其他',
      broken: false,
    };
  } catch {
    return { exists: false, symlink: null, type: null, broken: false };
  }
}

function entry(category, label, p, opts = {}) {
  const st = statPath(p);
  return {
    category,
    label,
    path: p || null,
    source: opts.source || '默认位置',
    note: opts.note || '',
    exists: st.exists,
    symlink: st.symlink,
    broken: st.broken,
    type: st.type,
    unknown: Boolean(opts.unknown),
  };
}

function statusText(e) {
  if (e.unknown) return '未知';
  if (!e.path) return '未知';
  if (!e.exists) return '未生成';
  if (e.symlink) return e.broken ? `链接（失效） -> ${e.symlink}` : `链接 -> ${e.symlink}`;
  return '存在';
}

function sourceEnvOr(envName, fallbackLabel = '默认位置') {
  return process.env[envName] ? `环境变量 ${envName}` : fallbackLabel;
}

function findDbFiles(root, { maxDepth = 3 } = {}) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === 'sessions' || ent.name === 'node_modules' || ent.name === 'releases') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (/\.(sqlite|db)$/i.test(ent.name)) {
        out.push(full);
      }
    }
  };
  walk(root, 0);
  return out.sort();
}

function projectDirs(cwd) {
  const cwdPath = path.resolve(cwd || process.cwd());
  return cwdPath;
}

function piPaths(cwd) {
  const dir = piAgentDir();
  const src = sourceEnvOr('PI_CODING_AGENT_DIR');
  const cwdPath = projectDirs(cwd);
  const list = [];
  list.push(entry('用户配置', '主配置', path.join(dir, 'settings.json'), { source: src }));
  list.push(entry('用户配置', '模型覆盖配置', path.join(dir, 'models.json'), { source: src }));
  list.push(entry('用户配置', 'MCP 配置', path.join(dir, 'mcp.json'), { source: src }));
  list.push(entry('用户配置', '键位配置', path.join(dir, 'keybindings.json'), { source: src }));
  list.push(entry('数据与会话', '数据目录', dir, { source: src }));
  list.push(entry('数据与会话', '会话目录', path.join(dir, 'sessions'), { source: src }));
  list.push(entry('数据与会话', '认证文件', path.join(dir, 'auth.json'), { source: src, note: '仅列路径，不读取内容' }));
  list.push(entry('数据与会话', '模型目录缓存', path.join(dir, 'models-store.json'), { source: src }));
  list.push(entry('技能与扩展', '扩展目录', path.join(dir, 'extensions'), { source: src }));
  list.push(entry('技能与扩展', '技能目录', path.join(dir, 'skills'), { source: src }));
  list.push(entry('技能与扩展', '提示模板', path.join(dir, 'prompts'), { source: src }));
  list.push(entry('技能与扩展', '主题目录', path.join(dir, 'themes'), { source: src }));
  list.push(entry('项目配置', '项目配置', path.join(cwdPath, '.pi', 'settings.json'), { source: '项目目录' }));
  list.push(entry('项目配置', '项目 MCP', path.join(cwdPath, '.pi', 'mcp.json'), { source: '项目目录' }));
  list.push(entry('项目配置', '项目配置目录', path.join(cwdPath, '.pi'), { source: '项目目录' }));
  list.push(entry('日志与缓存', '日志目录', null, { source: '未知', unknown: true }));
  return list;
}

function opencodePaths(cwd) {
  const cfgDir = opencodeConfigDir();
  const dataDir = opencodeDataDir();
  const cacheDir = opencodeCacheDir();
  const stateDir = opencodeStateDir();
  const cwdPath = projectDirs(cwd);
  const xdgCfgSrc = sourceEnvOr('XDG_CONFIG_HOME');
  const xdgDataSrc = sourceEnvOr('XDG_DATA_HOME');
  const xdgCacheSrc = sourceEnvOr('XDG_CACHE_HOME');
  const xdgStateSrc = sourceEnvOr('XDG_STATE_HOME');
  const list = [];
  const envConfig = process.env.OPENCODE_CONFIG;
  if (envConfig) {
    list.push(entry('用户配置', '主配置（环境变量）', envConfig, { source: '环境变量 OPENCODE_CONFIG' }));
  }
  list.push(entry('用户配置', '主配置（JSON）', path.join(cfgDir, 'opencode.json'), { source: xdgCfgSrc }));
  list.push(entry('用户配置', '主配置（JSONC）', path.join(cfgDir, 'opencode.jsonc'), { source: xdgCfgSrc }));
  list.push(entry('用户配置', '配置目录', cfgDir, { source: xdgCfgSrc }));
  list.push(entry('数据与会话', '数据目录', dataDir, { source: xdgDataSrc }));
  list.push(entry('数据与会话', '数据库', path.join(dataDir, 'opencode.db'), { source: xdgDataSrc, note: '仅列路径，不读取内容' }));
  list.push(entry('数据与会话', '日志目录', path.join(dataDir, 'log'), { source: xdgDataSrc }));
  list.push(entry('数据与会话', '仓库数据', path.join(dataDir, 'repos'), { source: xdgDataSrc }));
  list.push(entry('日志与缓存', '缓存目录', cacheDir, { source: xdgCacheSrc }));
  list.push(entry('日志与缓存', '状态目录', stateDir, { source: xdgStateSrc }));
  list.push(entry('技能与扩展', '技能目录', path.join(cfgDir, 'skills'), { source: xdgCfgSrc }));
  list.push(entry('技能与扩展', '插件目录', path.join(cfgDir, 'plugins'), { source: xdgCfgSrc }));
  list.push(entry('技能与扩展', '代理目录', path.join(cfgDir, 'agents'), { source: xdgCfgSrc }));
  list.push(entry('技能与扩展', '命令目录', path.join(cfgDir, 'commands'), { source: xdgCfgSrc }));
  list.push(entry('项目配置', '项目配置（JSON）', path.join(cwdPath, 'opencode.json'), { source: '项目目录' }));
  list.push(entry('项目配置', '项目配置（JSONC）', path.join(cwdPath, 'opencode.jsonc'), { source: '项目目录' }));
  list.push(entry('项目配置', '项目配置目录', path.join(cwdPath, '.opencode'), { source: '项目目录' }));
  list.push(entry('MCP', 'MCP 配置', path.join(cfgDir, 'opencode.json'), { source: xdgCfgSrc, note: 'MCP 配置位于主配置中' }));
  return list;
}

function codexPaths(cwd) {
  const dir = codexHome();
  const src = sourceEnvOr('CODEX_HOME');
  const cwdPath = projectDirs(cwd);
  const list = [];
  list.push(entry('用户配置', '主配置', path.join(dir, 'config.toml'), { source: src }));
  list.push(entry('用户配置', '模型目录', path.join(dir, 'models.json'), { source: src }));
  list.push(entry('用户配置', '配置目录', dir, { source: src }));
  list.push(entry('数据与会话', '会话目录', path.join(dir, 'sessions'), { source: src }));
  list.push(entry('数据与会话', '输入历史', path.join(dir, 'history.jsonl'), { source: src }));
  list.push(entry('数据与会话', '认证文件', path.join(dir, 'auth.json'), { source: src, note: '仅列路径，不读取内容' }));
  list.push(entry('日志与缓存', '日志目录', path.join(dir, 'log'), { source: src }));
  list.push(entry('技能与扩展', '技能目录', path.join(dir, 'skills'), { source: src }));
  list.push(entry('技能与扩展', '插件目录', path.join(dir, 'plugins'), { source: src }));
  list.push(entry('技能与扩展', '提示模板', path.join(dir, 'prompts'), { source: src }));
  list.push(entry('MCP', 'MCP 配置', path.join(dir, 'config.toml'), { source: src, note: 'MCP 配置位于 config.toml' }));
  list.push(entry('项目配置', '项目配置目录', path.join(cwdPath, '.codex'), { source: '项目目录' }));
  for (const db of findDbFiles(dir, { maxDepth: 3 })) {
    list.push(entry('数据与会话', 'SQLite（发现）', db, { source: src, note: '仅列路径，不读取内容' }));
  }
  return list;
}

function claudePaths(cwd) {
  const dir = claudeHome();
  const src = sourceEnvOr('CLAUDE_CONFIG_DIR');
  const cwdPath = projectDirs(cwd);
  const home = homeDir();
  const list = [];
  list.push(entry('用户配置', '主配置', path.join(dir, 'settings.json'), { source: src }));
  list.push(entry('用户配置', '本地配置', path.join(dir, 'settings.local.json'), { source: src }));
  list.push(entry('用户配置', '全局配置文件', path.join(home, '.claude.json'), { source: '默认位置', note: '包含全局状态与 MCP 配置' }));
  list.push(entry('用户配置', '配置目录', dir, { source: src }));
  list.push(entry('程序与入口', '官方程序入口', claudeVendorEntry(), { source: '官方原生默认位置' }));
  list.push(entry('程序与入口', '官方版本目录', claudeVersionsDir(), { source: '官方原生默认位置' }));
  list.push(entry('日志与缓存', '官方缓存目录', claudeCacheDir(), { source: '官方原生默认位置' }));
  list.push(entry('日志与缓存', '官方状态目录', claudeStateDir(), { source: '官方原生默认位置' }));
  list.push(entry('数据与会话', '项目会话目录', path.join(dir, 'projects'), { source: src }));
  list.push(entry('数据与会话', '会话目录', path.join(dir, 'sessions'), { source: src }));
  list.push(entry('数据与会话', '历史文件', path.join(dir, 'history.jsonl'), { source: src }));
  list.push(entry('数据与会话', '遥测目录', path.join(dir, 'telemetry'), { source: src }));
  list.push(entry('技能与扩展', '技能目录', path.join(dir, 'skills'), { source: src }));
  list.push(entry('技能与扩展', '插件目录', path.join(dir, 'plugins'), { source: src }));
  list.push(entry('技能与扩展', '代理目录', path.join(dir, 'agents'), { source: src }));
  list.push(entry('技能与扩展', '命令目录', path.join(dir, 'commands'), { source: src }));
  list.push(entry('MCP', '全局 MCP', path.join(home, '.claude.json'), { source: '默认位置', note: 'MCP 配置位于全局配置或项目 .mcp.json' }));
  list.push(entry('MCP', '项目 MCP', path.join(cwdPath, '.mcp.json'), { source: '项目目录' }));
  list.push(entry('项目配置', '项目配置目录', path.join(cwdPath, '.claude'), { source: '项目目录' }));
  list.push(entry('日志与缓存', '日志目录', null, { source: '未知', unknown: true }));
  return list;
}

function agyPaths(cwd) {
  const dir = agyHome();
  const shared = path.join(geminiHome(), 'config');
  const cwdPath = projectDirs(cwd);
  const list = [];
  list.push(entry('用户配置', '主配置', path.join(dir, 'settings.json'), { source: '默认位置' }));
  list.push(entry('数据与会话', '数据目录', dir, { source: '默认位置' }));
  list.push(entry('数据与会话', '会话目录', path.join(dir, 'conversations'), { source: '默认位置' }));
  list.push(entry('数据与会话', '输入历史', path.join(dir, 'history.jsonl'), { source: '默认位置' }));
  list.push(entry('数据与会话', 'brain 目录', path.join(dir, 'brain'), { source: '默认位置' }));
  list.push(entry('日志与缓存', '日志目录', path.join(dir, 'log'), { source: '默认位置' }));
  list.push(entry('日志与缓存', '缓存目录', path.join(dir, 'cache'), { source: '默认位置' }));
  list.push(entry('日志与缓存', '更新目录', path.join(dir, 'updater'), { source: '默认位置' }));
  list.push(entry('共享配置', 'Gemini 共享配置', shared, { source: '默认位置' }));
  list.push(entry('认证', '认证存储', null, { source: '系统 keyring', unknown: true, note: '保留厂商官方认证，不传入 DeepSeek Key；登录状态请运行 agy login --status' }));
  list.push(entry('项目配置', '项目配置目录', path.join(cwdPath, '.gemini'), { source: '项目目录' }));
  const dbDirs = [path.join(dir, 'conversations'), dir];
  const found = new Set();
  for (const d of dbDirs) {
    for (const db of findDbFiles(d, { maxDepth: d === dir ? 0 : 1 })) found.add(db);
  }
  for (const db of [...found].sort()) {
    list.push(entry('数据与会话', '会话数据库', db, { source: '默认位置', note: '仅列路径，不读取内容' }));
  }
  return list;
}

function pathsFor(toolName, cwd) {
  switch (toolName) {
    case 'pi':
      return piPaths(cwd);
    case 'opencode':
      return opencodePaths(cwd);
    case 'codex':
      return codexPaths(cwd);
    case 'claude':
      return claudePaths(cwd);
    case 'agy':
      return agyPaths(cwd);
    default:
      return [];
  }
}

function updaterDescription(tool, state) {
  if (tool.kind === 'native') return '厂商自更新（agy update / 后台自更新；管理器只报告状态）';
  const unit = state && state.updateTask && state.updateTask.unit ? state.updateTask.unit : 'agents-cli-update.timer';
  return `受管（agents update；登录后检查，每 24 小时；${unit}）`;
}

export function buildInfo(toolName, opts = {}) {
  const tool = toolByName(toolName);
  if (!tool) return null;
  const status = getInstalledStatus(tool, { fallbackVersion: opts.state && opts.state.tools && opts.state.tools[tool.name] && opts.state.tools[tool.name].version });
  const cwd = opts.cwd || process.cwd();
  const entries = pathsFor(toolName, cwd);
  const conflicts = findConflictEntries(tool);
  const managedEntry = managedBin(tool.name);
  const managedStat = statPath(managedEntry);
  let program = status.program;
  if (tool.kind === 'npm' && !program) {
    program = path.join(appDir(tool.name), 'node_modules', '.bin', tool.binName);
  }
  if (tool.kind === 'native' && !program) {
    for (const c of vendorAgyCandidates()) {
      if (fs.existsSync(c)) {
        program = c;
        break;
      }
    }
  }
  const loginNote =
    toolName === 'agy'
      ? '保留官方认证，未配置 DeepSeek 直连；如未登录请在终端运行：agy login'
      : null;
  const notes = [];
  if (toolName === 'claude') {
    notes.push('已按官方渠道改用原生下载（downloads.claude.ai/claude-code-releases，SHA256 校验），不再通过 npm 安装/升级');
  }
  if (toolName === 'pi' && fs.existsSync(path.join(piAgentDir(), 'auth.json'))) {
    notes.push('Pi 的 auth.json 存储凭据优先于 DEEPSEEK_API_KEY；管理器未改动现有 auth.json');
  }
  return {
    tool: tool.name,
    name: tool.title,
    version: status.version,
    installed: status.installed,
    healthy: status.healthy,
    bound: status.bound,
    source: status.source,
    updater: updaterDescription(tool, opts.state),
    managedEntry,
    managedEntryStatus: managedStat.exists
      ? managedStat.symlink
        ? `链接 -> ${managedStat.symlink}`
        : '文件'
      : '未生成',
    program,
    installDir:
      tool.kind === 'npm'
        ? appDir(tool.name)
        : tool.name === 'claude'
          ? claudeVersionsDir()
          : null,
    configSummary: toolName === 'agy'
      ? `~/.gemini/antigravity-cli/settings.json`
      : null,
    paths: entries,
    conflicts: conflicts.map((c) => ({ path: c.path, realPath: c.realPath, isSymlink: c.isSymlink })),
    login: loginNote,
    notes,
  };
}

function annotate(entryItem) {
  const parts = [];
  if (entryItem.unknown) return '未知';
  const src = entryItem.source ? `来源: ${entryItem.source}` : null;
  const st = statusText(entryItem);
  if (src) parts.push(src);
  if (entryItem.note) parts.push(entryItem.note);
  return `[${[st, ...parts].join('; ')}]`;
}

export function renderInfo(info) {
  const lines = [];
  lines.push(info.name);
  lines.push(`  版本        ${info.version || '未知'}`);
  lines.push(`  安装状态    ${info.installed ? (info.healthy ? '已安装' : '已安装（入口异常）') : '未安装'}${info.bound === false && info.installed ? '（未绑定受管入口）' : ''}`);
  lines.push(`  来源        ${info.source}`);
  lines.push(`  更新方式    ${info.updater}`);
  lines.push(`  受管入口    ${info.managedEntry} ${info.managedEntryStatus === '未生成' ? '(未生成)' : `(${info.managedEntryStatus})`}`);
  lines.push(`  实际程序入口 ${info.program || '未知'}`);
  if (info.installDir) lines.push(`  安装目录    ${info.installDir}`);
  if (info.login) lines.push(`  登录提示    ${info.login}`);
  for (const n of info.notes || []) lines.push(`  说明        ${n}`);
  if (info.conflicts && info.conflicts.length) {
    lines.push(`  同名入口冲突 ${info.conflicts.map((c) => c.path).join(', ')}`);
  }
  const categories = [];
  for (const e of info.paths) {
    if (!categories.includes(e.category)) categories.push(e.category);
  }
  for (const cat of categories) {
    lines.push(`  ${cat}`);
    for (const e of info.paths.filter((x) => x.category === cat)) {
      const label = e.label.padEnd(10, ' ');
      const p = e.path || '未知';
      lines.push(`    ${label} ${p}  ${annotate(e)}`);
    }
  }
  return lines.join('\n');
}

export function buildList(opts = {}) {
  const state = opts.state || { tools: {} };
  const out = [];
  for (const tool of TOOLS) {
    const st = getInstalledStatus(tool, {
      fallbackVersion: state.tools && state.tools[tool.name] && state.tools[tool.name].version,
    });
    const conflicts = findConflictEntries(tool);
    const toolState = (state.tools && state.tools[tool.name]) || {};
    let statusTextValue;
    if (tool.kind === 'native') {
      if (!st.installed) statusTextValue = '未安装';
      else if (!isManagedBound(tool)) statusTextValue = '已安装（未绑定）';
      else statusTextValue = st.healthy ? '已安装' : '已安装（异常）';
    } else {
      if (!st.installed) statusTextValue = '未安装';
      else if (!st.healthy) statusTextValue = '已安装（异常）';
      else statusTextValue = '已安装';
    }
    if (conflicts.length) statusTextValue += '（入口冲突）';
    let lastResult = toolState.lastResult || '尚未更新';
    if (tool.kind === 'native') {
      lastResult = '厂商自更新';
    } else if (toolState.lastUpdateAt && toolState.lastResult) {
      lastResult = `${toolState.lastResult}（${toolState.lastUpdateAt}）`;
    }
    out.push({
      tool: tool.name,
      name: tool.title,
      version: st.version || toolState.version || null,
      status: statusTextValue,
      installed: st.installed,
      healthy: st.healthy,
      lastResult,
      conflicts: conflicts.map((c) => c.path),
      paths: opts.paths ? pathsFor(tool.name, opts.cwd || process.cwd()).map((e) => ({
        category: e.category,
        label: e.label,
        path: e.path,
        source: e.source,
        exists: e.exists,
        symlink: e.symlink,
        broken: e.broken,
        unknown: e.unknown,
        note: e.note,
        status: statusText(e),
      })) : undefined,
    });
  }
  return out;
}

export function renderList(items, { paths = false } = {}) {
  const lines = [];
  for (const item of items) {
    const version = (item.version || '未知').padEnd(8, ' ');
    const status = item.status.padEnd(14, ' ');
    lines.push(`${item.tool.padEnd(9, ' ')} ${version} ${status} ${item.lastResult}`);
    if (paths && item.paths) {
      for (const p of item.paths) {
        const repo = p.unknown ? '未知' : p.path || '未知';
        const st = p.unknown ? '未知' : p.status || (p.exists ? '存在' : '未生成');
        const link = p.symlink ? ` -> ${p.symlink}` : '';
        lines.push(`    ${p.category} / ${p.label}: ${repo} [${st}; 来源: ${p.source}]${link}`);
      }
    }
  }
  return lines.join('\n');
}

export function pathSummaryForList(tool, cwd) {
  return pathsFor(tool.name || tool, cwd);
}
