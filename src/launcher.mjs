import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  assetsDir,
  binDir,
  homeDir,
  managedBin,
  piAgentDir,
  codexHome,
  claudeHome,
  opencodeConfigDir,
} from './paths.mjs';
import { readKey, NoSecureStoreError } from './creds.mjs';
import { toolByName, appBinPath } from './tools.mjs';

function warn(message) {
  process.stderr.write(`[agents] ${message}\n`);
}

function hasFlag(args, names) {
  for (const arg of args) {
    for (const name of names) {
      if (arg === name || arg.startsWith(`${name}=`)) return true;
    }
  }
  return false;
}

function firstNonFlag(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a) continue;
    if (a === '--') return null;
    if (a.startsWith('-')) continue;
    return a;
  }
  return null;
}

function getConfigArgValue(args, keyPrefix) {
  let found = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let value = null;
    if (a === '-c' || a === '--config') {
      value = args[i + 1] || '';
    } else if (a.startsWith('--config=')) {
      value = a.slice('--config='.length);
    } else if (a.startsWith('-c=')) {
      value = a.slice(3);
    }
    if (value == null) continue;
    const eq = value.indexOf('=');
    if (eq < 0) continue;
    const k = value.slice(0, eq).trim();
    let v = value.slice(eq + 1).trim();
    if (k === keyPrefix || k.startsWith(`${keyPrefix}.`)) {
      v = v.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
      found = { key: k, value: v };
    }
  }
  return found;
}

function anyConfigArg(args, predicate) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let value = null;
    if (a === '-c' || a === '--config') {
      value = args[i + 1] || '';
    } else if (a.startsWith('--config=')) {
      value = a.slice('--config='.length);
    } else if (a.startsWith('-c=')) {
      value = a.slice(3);
    }
    if (value == null) continue;
    const eq = value.indexOf('=');
    if (eq < 0) continue;
    const k = value.slice(0, eq).trim();
    let v = value.slice(eq + 1).trim();
    v = v.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    if (predicate(k, v)) return { key: k, value: v };
  }
  return null;
}

function stripJsonComments(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === '/' && n === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsonLoose(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(stripJsonComments(raw));
  } catch {
    return null;
  }
}

function isOfficialDeepSeekUrl(raw, { claude = false } = {}) {
  if (!raw) return true;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.hostname.toLowerCase() !== 'api.deepseek.com') return false;
    if (u.port && u.port !== '443') return false;
    if (claude) {
      return u.pathname === '/anthropic' || u.pathname === '/anthropic/' || u.pathname === '/anthropic/v1';
    }
    return true;
  } catch {
    return false;
  }
}

function envUnsafeBase(env) {
  for (const name of ['DEEPSEEK_BASE_URL', 'DEEPSEEK_API_BASE', 'DEEPSEEK_API_URL']) {
    if (env[name] && !isOfficialDeepSeekUrl(env[name])) {
      return `${name} 指向非 DeepSeek 官方地址`;
    }
  }
  return null;
}

function checkOpenCodeConfigForUnsafeBase(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const ds = obj.providers && obj.providers.deepseek;
  if (!ds || typeof ds !== 'object') return null;
  const base =
    (ds.settings && (ds.settings.baseURL || ds.settings.baseUrl)) ||
    ds.baseURL ||
    ds.baseUrl ||
    null;
  if (base && !isOfficialDeepSeekUrl(base)) return 'OpenCode 配置中 DeepSeek baseURL 指向非官方地址';
  if (ds.models && typeof ds.models === 'object') {
    for (const model of Object.values(ds.models)) {
      const b =
        model && model.settings && (model.settings.baseURL || model.settings.baseUrl);
      if (b && !isOfficialDeepSeekUrl(b)) return 'OpenCode 模型配置中 baseURL 指向非官方地址';
    }
  }
  return null;
}

function listOpenCodeConfigFiles(cwd) {
  const files = [];
  const globalDir = opencodeConfigDir();
  files.push(path.join(globalDir, 'opencode.json'), path.join(globalDir, 'opencode.jsonc'));
  let dir = path.resolve(cwd || process.cwd());
  const dirs = [];
  while (true) {
    dirs.unshift(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const d of dirs) {
    files.push(path.join(d, 'opencode.json'), path.join(d, 'opencode.jsonc'));
    files.push(path.join(d, '.opencode', 'opencode.json'), path.join(d, '.opencode', 'opencode.jsonc'));
  }
  return files;
}

function detectUnsafeOverride(toolName, args, env, cwd) {
  const envBase = envUnsafeBase(env);
  if (envBase) return envBase;
  if (toolName === 'claude') {
    const base = env.ANTHROPIC_BASE_URL;
    if (base && !isOfficialDeepSeekUrl(base, { claude: true })) {
      return 'ANTHROPIC_BASE_URL 指向非 DeepSeek 官方地址';
    }
    const files = [
      path.join(claudeHome(), 'settings.json'),
      path.join(claudeHome(), 'settings.local.json'),
      path.join(cwd || process.cwd(), '.claude', 'settings.json'),
      path.join(cwd || process.cwd(), '.claude', 'settings.local.json'),
    ];
    for (const file of files) {
      const obj = readJsonLoose(file);
      const b = obj && obj.env && obj.env.ANTHROPIC_BASE_URL;
      if (b && !isOfficialDeepSeekUrl(b, { claude: true })) {
        return `Claude 配置 ${file} 中 ANTHROPIC_BASE_URL 指向非 DeepSeek 官方地址`;
      }
    }
  }
  if (toolName === 'pi') {
    const files = [
      path.join(piAgentDir(), 'models.json'),
      path.join(cwd || process.cwd(), '.pi', 'models.json'),
    ];
    for (const file of files) {
      const obj = readJsonLoose(file);
      if (!obj) continue;
      const provider = obj.providers && obj.providers.deepseek;
      if (provider) {
        const b = provider.baseUrl || provider.baseURL;
        if (b && !isOfficialDeepSeekUrl(b)) {
          return `Pi 配置 ${file} 中 DeepSeek baseUrl 指向非官方地址`;
        }
        if (Array.isArray(provider.models)) {
          for (const m of provider.models) {
            const mb = m && (m.baseUrl || m.baseURL);
            if (mb && !isOfficialDeepSeekUrl(mb)) {
              return `Pi 模型配置 ${file} 中 baseUrl 指向非官方地址`;
            }
          }
        }
      }
    }
  }
  if (toolName === 'opencode') {
    if (env.OPENCODE_CONFIG_CONTENT) {
      const obj = readJsonLooseText(env.OPENCODE_CONFIG_CONTENT);
      const issue = checkOpenCodeConfigForUnsafeBase(obj);
      if (issue) return issue;
    }
    if (env.OPENCODE_CONFIG) {
      const obj = readJsonLoose(env.OPENCODE_CONFIG);
      const issue = checkOpenCodeConfigForUnsafeBase(obj);
      if (issue) return issue;
    }
    for (const file of listOpenCodeConfigFiles(cwd)) {
      if (!fs.existsSync(file)) continue;
      const obj = readJsonLoose(file);
      const issue = checkOpenCodeConfigForUnsafeBase(obj);
      if (issue) return `${issue}（${file}）`;
    }
  }
  if (toolName === 'codex') {
    const provider = anyConfigArg(args, (k) => k === 'model_provider');
    if (provider && provider.value && provider.value !== 'deepseek') {
      return `Codex 显式指定了其他 model_provider（${provider.value}）`;
    }
    const baseOverride = anyConfigArg(
      args,
      (k, v) => k.endsWith('base_url') && v && !isOfficialDeepSeekUrl(v),
    );
    if (baseOverride) return 'Codex 显式指定的 base_url 指向非 DeepSeek 官方地址';
  }
  return null;
}

function readJsonLooseText(text) {
  try {
    return JSON.parse(stripJsonComments(String(text || '')));
  } catch {
    return null;
  }
}

function isInfoOnlyArgs(args) {
  return hasFlag(args, ['--help', '-h', '--version', '-v', '-V']);
}

function piManagement(args) {
  const cmd = firstNonFlag(args);
  return Boolean(cmd && ['install', 'remove', 'uninstall', 'update', 'list', 'config', 'auth', 'mcp'].includes(cmd));
}

function opencodeManagement(args) {
  const cmd = firstNonFlag(args);
  if (!cmd) return false;
  return ['upgrade', 'update', 'uninstall', 'service', 'auth', 'debug', 'completion'].includes(cmd);
}

function codexManagement(args) {
  const cmd = firstNonFlag(args);
  if (!cmd) return false;
  return [
    'login',
    'logout',
    'update',
    'app',
    'completion',
    'mcp',
    'plugin',
    'debug',
    'doctor',
    'sandbox',
  ].includes(cmd);
}

function claudeManagement(args) {
  const cmd = firstNonFlag(args);
  if (!cmd) return false;
  return [
    'auth',
    'update',
    'mcp',
    'plugin',
    'setup-token',
    'doctor',
    'install',
    'migrate-installer',
    'config',
    'logout',
    'login',
  ].includes(cmd);
}

function tomlValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  return JSON.stringify(String(value));
}

function buildCodexArgs(args) {
  const explicitModel = hasFlag(args, ['-m', '--model']) || Boolean(anyConfigArg(args, (k) => k === 'model'));
  const explicitEffort = Boolean(anyConfigArg(args, (k) => k === 'model_reasoning_effort'));
  const explicitProvider = Boolean(anyConfigArg(args, (k) => k === 'model_provider'));
  const explicitCatalog = Boolean(anyConfigArg(args, (k) => k === 'model_catalog_json'));
  const cfg = [];
  const add = (k, v) => cfg.push('-c', `${k}=${tomlValue(v)}`);
  if (!explicitProvider) add('model_provider', 'deepseek');
  if (!explicitModel) add('model', 'deepseek-flash');
  if (!explicitEffort) add('model_reasoning_effort', 'high');
  if (!explicitCatalog) {
    const catalog = path.join(assetsDir(), 'codex-deepseek-models.json');
    if (fs.existsSync(catalog)) add('model_catalog_json', catalog);
  }
  add('model_providers.deepseek.name', 'deepseek');
  add('model_providers.deepseek.base_url', 'https://api.deepseek.com/');
  add('model_providers.deepseek.wire_api', 'responses');
  add('model_providers.deepseek.env_key', 'DEEPSEEK_API_KEY');
  return [...cfg, ...args];
}

function buildOpenCodeConfig(env) {
  if (env.OPENCODE_CONFIG_CONTENT || env.OPENCODE_CONFIG) return null;
  let obj = readJsonLoose(path.join(assetsDir(), 'opencode-defaults.json'));
  if (!obj) return null;
  if (env.AGENTS_VERIFY_NO_TOOLS === '1') {
    obj = JSON.parse(JSON.stringify(obj));
    obj.agents = obj.agents || {};
    obj.agents.build = obj.agents.build || {};
    obj.agents.build.permissions = [{ action: '*', resource: '*', effect: 'deny' }];
  }
  return JSON.stringify(obj);
}

function buildPiArgs(args) {
  const explicitModelOrProvider = hasFlag(args, ['--model', '--provider']);
  const explicitThinking = hasFlag(args, ['--thinking']);
  const out = [];
  if (!explicitModelOrProvider) {
    out.push('--provider', 'deepseek', '--model', 'deepseek-flash');
  }
  if (!explicitThinking) {
    out.push('--thinking', 'high');
  }
  return [...out, ...args];
}

function buildOpenCodeArgs(args) {
  const out = [...args];
  if (!hasFlag(args, ['--standalone', '--server'])) {
    out.unshift('--standalone');
  }
  return out;
}

async function resolveKey(env) {
  if (process.platform !== 'linux') return { key: null, source: null, error: null };
  try {
    const res = readKey();
    if (res && res.key) return { key: res.key, source: res.backend, error: null };
    return { key: null, source: null, error: null };
  } catch (err) {
    return { key: null, source: null, error: err.message };
  }
}

function spawnAndWait(binPath, args, env) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binPath, args, {
        stdio: 'inherit',
        env,
      });
    } catch (err) {
      warn(`无法启动 ${binPath}: ${err.message}`);
      resolve(127);
      return;
    }
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const handlers = {};
    for (const sig of signals) {
      handlers[sig] = () => {
        try {
          child.kill(sig);
        } catch {
          /* ignore */
        }
      };
      try {
        process.on(sig, handlers[sig]);
      } catch {
        /* ignore */
      }
    }
    child.on('error', (err) => {
      warn(`无法启动 ${binPath}: ${err.message}`);
      done(127);
    });
    child.on('exit', (code, signal) => {
      for (const sig of signals) {
        try {
          process.removeListener(sig, handlers[sig]);
        } catch {
          /* ignore */
        }
      }
      if (typeof code === 'number') done(code);
      else if (signal) done(128 + (osSignalNumber(signal) || 0));
      else done(1);
    });
  });
}

function osSignalNumber(signal) {
  const map = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return map[signal] || 0;
}

export async function main(toolName) {
  const tool = toolByName(toolName);
  if (!tool) {
    warn(`未知工具：${toolName}`);
    process.exit(2);
  }
  const userArgs = process.argv.slice(3);
  const env = { ...process.env };
  const binPath = appBinPath(tool);
  if (!binPath || !fs.existsSync(binPath)) {
    warn(`${tool.title} 尚未安装或程序入口缺失，请运行：agents install ${tool.name}`);
    process.exit(127);
  }
  if (tool.kind === 'native') {
    // Native tools use the vendor entry directly; no key is passed to agy.
    const code = await spawnAndWait(binPath, userArgs, env);
    process.exit(code);
  }

  const infoOnly = isInfoOnlyArgs(userArgs);
  if (toolName === 'claude' && !infoOnly) {
    const firstCmd = firstNonFlag(userArgs);
    if ((firstCmd === 'update' || firstCmd === 'upgrade') && !hasFlag(userArgs, ['--help', '-h'])) {
      const code = await spawnAndWait(managedBin('agents'), ['update', 'claude'], env);
      process.exit(code);
    }
  }
  const management =
    toolName === 'pi'
      ? piManagement(userArgs)
      : toolName === 'opencode'
        ? opencodeManagement(userArgs)
        : toolName === 'codex'
          ? codexManagement(userArgs)
          : claudeManagement(userArgs);

  if (infoOnly || management) {
    const code = await spawnAndWait(binPath, userArgs, env);
    process.exit(code);
  }

  // Prevent vendor self-updaters from fighting the managed updater.
  if (toolName === 'pi' && !env.PI_SKIP_VERSION_CHECK) env.PI_SKIP_VERSION_CHECK = '1';
  if (toolName === 'opencode' && !env.OPENCODE_DISABLE_AUTOUPDATE) env.OPENCODE_DISABLE_AUTOUPDATE = '1';
  if (toolName === 'claude' && !env.DISABLE_AUTOUPDATER) env.DISABLE_AUTOUPDATER = '1';

  const unsafe = detectUnsafeOverride(toolName, userArgs, env, process.cwd());
  let key = null;
  let keySource = null;
  if (unsafe) {
    warn(`已停用 DeepSeek Key 注入与受管默认模型：${unsafe}`);
  } else {
    const explicitKey =
      toolName === 'claude'
        ? env.ANTHROPIC_AUTH_TOKEN || null
        : env.DEEPSEEK_API_KEY || null;
    if (explicitKey) {
      key = explicitKey;
      keySource = 'env';
    } else {
      const res = await resolveKey(env);
      if (res.error) warn(`读取安全凭据失败：${res.error}`);
      if (res.key) {
        key = res.key;
        keySource = res.source;
      }
    }
  }

  if (!key) {
    warn(
      `未配置 DeepSeek 安全凭据，未应用受管默认模型；已按现有配置启动 ${tool.title}。请在你的终端运行 agents init。`,
    );
    const code = await spawnAndWait(binPath, userArgs, env);
    process.exit(code);
  }

  let launchArgs = userArgs;
  if (toolName === 'pi') {
    if (!env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = key;
    if (!env.PI_SELF_UPDATE_COMMAND) {
      env.PI_SELF_UPDATE_COMMAND = `${managedBin('agents')} update pi`;
    }
    launchArgs = buildPiArgs(userArgs);
  } else if (toolName === 'opencode') {
    if (!env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = key;
    const content = buildOpenCodeConfig(env);
    if (content) env.OPENCODE_CONFIG_CONTENT = content;
    launchArgs = buildOpenCodeArgs(userArgs);
  } else if (toolName === 'codex') {
    if (!env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = key;
    launchArgs = buildCodexArgs(userArgs);
  } else if (toolName === 'claude') {
    if (!env.ANTHROPIC_BASE_URL) env.ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic';
    if (!env.ANTHROPIC_AUTH_TOKEN) env.ANTHROPIC_AUTH_TOKEN = key;
    if (!env.ANTHROPIC_MODEL) env.ANTHROPIC_MODEL = 'deepseek-flash[1m]';
    if (!env.ANTHROPIC_DEFAULT_OPUS_MODEL) env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'deepseek-flash[1m]';
    if (!env.ANTHROPIC_DEFAULT_SONNET_MODEL) env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'deepseek-flash[1m]';
    if (!env.ANTHROPIC_DEFAULT_HAIKU_MODEL) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'deepseek-flash';
    if (!env.CLAUDE_CODE_SUBAGENT_MODEL) env.CLAUDE_CODE_SUBAGENT_MODEL = 'deepseek-flash';
    if (!env.CLAUDE_CODE_EFFORT_LEVEL) env.CLAUDE_CODE_EFFORT_LEVEL = 'high';
    if (!env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '786432';
  }

  const code = await spawnAndWait(binPath, launchArgs, env);
  process.exit(code);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const toolName = process.argv[2];
  if (!toolName) {
    warn('用法：launcher.mjs <tool> [args...]');
    process.exit(2);
  }
  main(toolName).catch((err) => {
    warn(err && err.message ? err.message : String(err));
    process.exit(1);
  });
}
