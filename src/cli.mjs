#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  DEFAULT_MODEL,
  DEFAULT_EFFORT,
  UPDATE_INTERVAL_HOURS,
} from './paths.mjs';
import {
  TOOLS,
  toolByName,
  findConflictEntries,
  findVendorAgy,
} from './tools.mjs';
import {
  secureStoreStatus,
  readKey,
  saveKey,
  NoSecureStoreError,
} from './creds.mjs';
import {
  loadState,
  saveState,
  appendLog,
  ensureRootDirs,
  deployAll,
  updateTools,
  removeTool,
  ensureLaunchers,
  acquireLock,
  LockBusyError,
  installOrUpdateTool,
  validateDeepSeekKey,
  verifyAllTools,
  modelStatusForTool,
  nowIso,
} from './manager.mjs';
import { buildInfo, renderInfo, buildList, renderList } from './info.mjs';

const HELP = `agents — 本地 Agent CLI 统一管理

用法：
  agents init            首次部署、检查修复或更换 DeepSeek Key
  agents list            查看所有工具的版本和安装状态
  agents list --paths    查看所有工具的文件位置
  agents info <工具名>    查看单个工具的安装位置、配置和数据
  agents install <工具名> 安装最新稳定版
  agents update [工具名]  更新指定工具或全部托管工具
  agents remove <工具名>  移除受管程序/绑定，保留配置和数据

工具名：pi, opencode, codex, claude, agy
查询命令可加 --json；单独输入 agents 显示此帮助。
`;

function parseFlags(args) {
  const flags = new Set();
  const rest = [];
  for (const a of args) {
    if (a.startsWith('--')) flags.add(a);
    else rest.push(a);
  }
  return { flags, rest };
}

function fail(message, code = 1) {
  process.stderr.write(`agents: ${message}\n`);
  process.exit(code);
}

function readHiddenLine(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      resolve({ value: '', cancelled: true, nonTty: true });
      return;
    }
    let buffer = '';
    let done = false;
    const wasRaw = Boolean(process.stdin.isRaw);
    const cleanup = () => {
      if (done) return;
      done = true;
      try {
        process.stdin.removeListener('data', onData);
        process.stdin.removeListener('end', onEnd);
      } catch {
        /* ignore */
      }
      try {
        process.stdin.setRawMode(Boolean(wasRaw));
      } catch {
        /* ignore */
      }
      try {
        process.stdin.pause();
      } catch {
        /* ignore */
      }
    };
    const onEnd = () => {
      cleanup();
      resolve({ value: buffer, cancelled: true });
    };
    const onData = (chunk) => {
      const text = String(chunk);
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\x03') {
          cleanup();
          process.stdout.write('\n');
          resolve({ value: '', cancelled: true });
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve({ value: buffer, cancelled: false });
          return;
        }
        if (ch === '\x7f' || ch === '\b') {
          if (buffer.length > 0) buffer = buffer.slice(0, -1);
          continue;
        }
        if (ch === '\x04') {
          if (buffer.length === 0) {
            cleanup();
            resolve({ value: '', cancelled: true });
            return;
          }
          continue;
        }
        if (ch === '\x1b') {
          // Ignore simple ANSI escape sequences in pasted input.
          if (text[i + 1] === '[') {
            i += 2;
            while (i < text.length && !/[A-Za-z~]/.test(text[i])) i++;
          }
          continue;
        }
        const code = ch.charCodeAt(0);
        if (code >= 0x20) buffer += ch;
      }
    };
    process.stdout.write(promptText);
    try {
      process.stdin.setRawMode(true);
    } catch {
      /* ignore */
    }
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
  });
}

function printHeader() {
  process.stdout.write(`默认模型    DeepSeek Flash\n`);
  process.stdout.write(`推理强度    high\n`);
  process.stdout.write(`自动更新    每 24 小时\n`);
  process.stdout.write(`将检查并按需安装五个 CLI，保留配置和用户数据。\n`);
  process.stdout.write(`验证模型时会发送简短测试请求，可能产生少量 API 费用。\n\n`);
}

async function askAndValidateKey(existing) {
  let promptText = existing
    ? '已配置 DeepSeek Key，回车沿用，输入新 Key 可替换（输入隐藏）：'
    : '请输入 DeepSeek 官方 API Key（输入隐藏）：';
  let first = true;
  while (true) {
    const res = await readHiddenLine(promptText);
    if (res.cancelled) {
      process.stdout.write('\n已取消输入；原凭据和现有安装未变更。\n');
      return { cancelled: true, changed: false, available: Boolean(existing) };
    }
    const candidate = res.value.trim();
    if (!candidate) {
      if (existing && first) {
        return { cancelled: false, changed: false, available: true };
      }
      process.stdout.write('Key 不能为空，请重新输入。\n');
      promptText = '请输入 DeepSeek 官方 API Key（输入隐藏）：';
      first = false;
      continue;
    }
    first = false;
    process.stdout.write('正在通过 DeepSeek 官方接口验证 Key 与模型可用性...\n');
    const result = await validateDeepSeekKey(candidate);
    if (result.ok) {
      try {
        saveKey(candidate);
      } catch (err) {
        const msg = err instanceof NoSecureStoreError ? err.message : err.message || String(err);
        process.stdout.write(`Key 验证通过，但安全保存失败：${msg}\n`);
        process.stdout.write('未降级为明文保存；继续离线部署。\n');
        return { cancelled: false, changed: false, available: false, validation: result, saveFailed: true };
      }
      const state = loadState();
      state.keyValidation = {
        at: nowIso(),
        ok: true,
        model: result.model || DEFAULT_MODEL,
        effort: DEFAULT_EFFORT,
        reasoning: Boolean(result.reasoning),
        responseModel: result.responseModel || result.model || null,
      };
      saveState(state);
      process.stdout.write(`Key 验证通过并已安全保存（模型 ${result.model || DEFAULT_MODEL}，推理 ${DEFAULT_EFFORT}）。\n`);
      return { cancelled: false, changed: true, available: true, validation: result };
    }
    process.stdout.write(`${result.message}\n`);
    if (result.kind === 'network') {
      process.stdout.write('原凭据未变更。\n');
      promptText = '请检查网络后重新输入 Key 重试（输入隐藏，Ctrl+C 取消）：';
    } else {
      promptText = '请重新输入 DeepSeek 官方 API Key（输入隐藏，Ctrl+C 取消）：';
    }
  }
}

function printDeploySummary({ results, state, task }) {
  process.stdout.write('\n部署结果\n');
  for (const r of results) {
    const tool = toolByName(r.tool);
    const title = tool ? tool.title : r.tool;
    const action = r.action || (r.ok ? '复用' : '失败');
    const ver = r.version ? ` ${r.version}` : '';
    const detail = r.detail ? `；${r.detail}` : '';
    const model = modelStatusForTool(r.tool, state);
    process.stdout.write(`  ${title.padEnd(11, ' ')} ${action}${ver}${detail}\n`);
    process.stdout.write(`    模型/推理：${model}\n`);
    const conflicts = tool ? findConflictEntries(tool) : [];
    if (conflicts.length) {
      process.stdout.write(`    同名入口冲突：${conflicts.map((c) => c.path).join(', ')}（保留现有入口，未删除）\n`);
    }
    if (r.tool === 'pi') {
      const authFile = path.join(process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || '', '.pi', 'agent'), 'auth.json');
      if (authFile && fs.existsSync(authFile)) {
        process.stdout.write('    兼容性提示：Pi 现有 auth.json 凭据优先于 DEEPSEEK_API_KEY；未改动现有 auth.json。更换受管 Key 如需 Pi 同步生效，请在确认后运行 pi auth logout deepseek 并重新登录，或保留现供应商凭据。\n');
      }
    }
  }
  process.stdout.write('\n自动更新\n');
  if (task && task.ok) {
    if (task.type === 'systemd') {
      process.stdout.write(`  systemd 用户定时器 ${task.unit}：${task.action}；${task.detail}\n`);
    } else {
      process.stdout.write(`  ${task.type}：${task.action}；${task.detail}\n`);
    }
  } else {
    process.stdout.write(`  未注册：${(task && task.detail) || '未知原因'}\n`);
  }
  process.stdout.write('\n数据与入口\n');
  process.stdout.write('  厂商配置和用户数据保留在原位置；未改写现有配置文件（仅添加受管 PATH 行）。\n');
  const agy = findVendorAgy();
  if (agy) {
    process.stdout.write('  厂商登录：agy 保留官方认证，未传入 DeepSeek Key；如未登录请运行 agy login。\n');
  }
  const secure = secureStoreStatus();
  process.stdout.write(`  安全凭据存储：${secure.available ? secure.detail : `不可用（${secure.detail}）`}\n`);
  let hasKeyNow = false;
  try {
    hasKeyNow = Boolean(readKey());
  } catch {
    hasKeyNow = false;
  }
  if (!hasKeyNow) {
    process.stdout.write('\nDeepSeek Key 尚未配置。请在你的终端运行：agents init\n');
  } else if (!state.keyValidation || !state.keyValidation.ok) {
    process.stdout.write('\nDeepSeek Key 已配置，但尚无有效验证记录；可在终端重新运行 agents init 验证连接。\n');
  }
}

async function initCommand() {
  printHeader();
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const store = secureStoreStatus();
  let existing = null;
  let existingError = null;
  try {
    existing = readKey();
  } catch (err) {
    existingError = err.message;
  }
  if (existingError) process.stdout.write(`读取现有安全凭据失败：${existingError}\n`);

  let keyResult = { cancelled: false, changed: false, available: Boolean(existing) };
  if (!tty) {
    if (existing) {
      process.stdout.write('检测到已授权的安全凭据，复用现有 Key；不进行交互输入。\n');
    } else {
      process.stdout.write('未检测到交互式终端或已配置的安全凭据，继续离线部署。\n');
      process.stdout.write('DeepSeek Key 未配置，模型联网验证未执行；部署完成后请在你的终端运行 `agents init`。\n\n');
    }
  } else if (!store.available && !existing) {
    process.stdout.write(`未检测到可用的安全凭据存储：${store.detail}\n`);
    process.stdout.write('已跳过 Key 输入并继续离线部署；请启用安全凭据存储后在终端重新运行 `agents init`。\n\n');
  } else {
    keyResult = await askAndValidateKey(Boolean(existing));
    if (keyResult.cancelled) process.exit(130);
  }

  let release = null;
  try {
    release = await acquireLock({ waitMs: 60000 });
  } catch (err) {
    if (err instanceof LockBusyError) fail('另一个更新任务正在运行，请稍后重试', 1);
    throw err;
  }
  try {
    ensureRootDirs();
    const state = loadState();
    state.defaultModel = DEFAULT_MODEL;
    state.reasoningEffort = DEFAULT_EFFORT;
    state.updateIntervalHours = UPDATE_INTERVAL_HOURS;
    saveState(state);
    const deploy = await deployAll({ state });
    if (keyResult.changed && keyResult.available) {
      process.stdout.write('\n正在对支持 DeepSeek 的 CLI 执行最小模型连通性测试...\n');
      await verifyAllTools(state);
      saveState(state);
    }
    printDeploySummary({ results: deploy.results, state, task: deploy.task });
    const allOk = deploy.results.every((r) => r.ok);
    process.exitCode = allOk ? 0 : 1;
  } finally {
    if (release) release();
  }
}

async function installCommand(args) {
  const { rest } = parseFlags(args);
  if (rest.length !== 1) fail('用法：agents install <工具名>', 2);
  const tool = toolByName(rest[0]);
  if (!tool) fail(`未知工具：${rest[0]}（可用：${TOOLS.map((t) => t.name).join(', ')}）`, 2);
  let release = null;
  try {
    release = await acquireLock({ waitMs: 60000 });
    const state = loadState();
    const result = await installOrUpdateTool(tool.name, state, {});
    saveState(state);
    ensureLaunchers();
    process.stdout.write(`${tool.title}: ${result.action}${result.version ? ` ${result.version}` : ''}${result.detail ? `（${result.detail}）` : ''}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (err) {
    if (err instanceof LockBusyError) fail('另一个更新任务正在运行，请稍后重试', 1);
    throw err;
  } finally {
    if (release) release();
  }
}

async function updateCommand(args) {
  const { flags, rest } = parseFlags(args);
  const scheduled = flags.has('--scheduled');
  if (rest.length > 1) fail('用法：agents update [工具名]', 2);
  if (rest.length === 1 && !toolByName(rest[0])) {
    fail(`未知工具：${rest[0]}（可用：${TOOLS.map((t) => t.name).join(', ')}）`, 2);
  }
  let release = null;
  try {
    release = await acquireLock({ waitMs: scheduled ? 0 : 60000 });
  } catch (err) {
    if (err instanceof LockBusyError) {
      appendLog('定时更新延后：另一个更新任务正在运行');
      if (!scheduled) fail('另一个更新任务正在运行，请稍后重试', 1);
      return;
    }
    throw err;
  }
  try {
    const { results } = await updateTools(rest, { scheduled });
    for (const r of results) {
      const tool = toolByName(r.tool);
      const line = `${tool ? tool.title : r.tool}: ${r.action}${r.version ? ` ${r.version}` : ''}${r.detail ? `（${r.detail}）` : ''}`;
      if (!scheduled) process.stdout.write(`${line}\n`);
      else appendLog(line);
    }
    if (!results.every((r) => r.ok)) process.exitCode = 1;
  } finally {
    if (release) release();
  }
}

function removeCommand(args) {
  const { rest } = parseFlags(args);
  if (rest.length !== 1) fail('用法：agents remove <工具名>', 2);
  const tool = toolByName(rest[0]);
  if (!tool) fail(`未知工具：${rest[0]}（可用：${TOOLS.map((t) => t.name).join(', ')}）`, 2);
  const res = removeTool(tool.name);
  process.stdout.write(`${tool.title}: ${res.action}（${res.detail}）\n`);
  if (tool.name === 'agy' && res.vendorKept) {
    process.stdout.write('  官方 agy 程序仍在原位置，未删除；配置和数据保持不变。\n');
  }
}

function listCommand(args) {
  const { flags, rest } = parseFlags(args);
  if (rest.length > 0) fail('agents list 不接受工具名；查看单个工具请使用：agents info <工具名>', 1);
  const paths = flags.has('--paths');
  const json = flags.has('--json');
  const state = loadState();
  const items = buildList({ state, paths, cwd: process.cwd() });
  if (json) process.stdout.write(JSON.stringify(items, null, 2) + '\n');
  else process.stdout.write(renderList(items, { paths }) + '\n');
}

function infoCommand(args) {
  const { flags, rest } = parseFlags(args);
  if (rest.length !== 1) fail('用法：agents info <工具名> [--json]', 2);
  const tool = toolByName(rest[0]);
  if (!tool) fail(`未知工具：${rest[0]}（可用：${TOOLS.map((t) => t.name).join(', ')}）`, 2);
  const state = loadState();
  const info = buildInfo(tool.name, { state, cwd: process.cwd() });
  if (flags.has('--json')) process.stdout.write(JSON.stringify(info, null, 2) + '\n');
  else process.stdout.write(renderInfo(info) + '\n');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(HELP);
    return;
  }
  const cmd = args[0];
  const rest = args.slice(1);
  if (cmd === 'init') await initCommand();
  else if (cmd === 'list') listCommand(rest);
  else if (cmd === 'info') infoCommand(rest);
  else if (cmd === 'install') await installCommand(rest);
  else if (cmd === 'update') await updateCommand(rest);
  else if (cmd === 'remove') removeCommand(rest);
  else if (cmd === '--version' || cmd === '-v') process.stdout.write('agents 1.0.0\n');
  else {
    process.stderr.write(`agents: 未知命令：${cmd}\n\n`);
    process.stdout.write(HELP);
    process.exitCode = 2;
  }
}

main().catch((err) => {
  process.stderr.write(`agents: ${err && err.message ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
