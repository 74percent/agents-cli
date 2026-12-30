# agents-cli

本地 Agent CLI 统一管理与自动部署项目，面向 Windows / macOS / Linux 的统一入口设计；当前已在 **Ubuntu（WSL）** 上完成部署与验证，项目同时落地到 Windows 桌面便于后续持续优化。

## 当前状态

- 已部署到 Ubuntu 用户目录：`~/.agents/cli/`
- 管理命令：`~/.agents/cli/bin/agents`
- 受管 CLI：Pi、OpenCode、Codex、Claude Code、agy
- 安装渠道：Pi / OpenCode / Codex 使用官方 npm 包；Claude Code 使用官方原生下载（厂商已弃用 npm 渠道）；agy 使用官方原生安装
- 运行时：要求 Node.js `>= 26`（当前环境 `v26.15.1`，npm 随 Node 为 `11.21.3`）
- 已验证平台：Ubuntu（WSL，Linux）
- Windows / macOS 平台后端（凭据存储、定时任务）暂未启用/未测试；本项目先以源码项目形式保留在桌面，后续在此扩展

## 目录结构

```text
agents-cli/
├── package.json            # Node >= 26 运行时约束与测试/部署脚本
├── src/
│   ├── cli.mjs             # agents 命令入口
│   ├── manager.mjs         # 安装/更新/卸载、系统凭据、定时任务、验收
│   ├── launcher.mjs        # 五个 CLI 受管启动器（注入模型/强度/Key）
│   ├── info.mjs            # list/info 路径与 JSON 输出
│   ├── tools.mjs           # 工具清单、版本、进程占用、冲突检测
│   ├── creds.mjs           # 安全凭据存储（Linux: secret-tool / systemd-creds）
│   └── paths.mjs           # 各平台/厂商默认路径解析
├── assets/
│   ├── codex-deepseek-models.json
│   └── opencode-defaults.json
├── scripts/
│   └── deploy-ubuntu.sh    # 从项目同步源码到 ~/.agents/cli 并重建入口
├── tests/
│   └── smoke.mjs           # 无网络快速回归测试（临时 HOME，不触碰真实数据）
└── docs/
    └── ISSUES.md           # 实现中发现的问题与兼容性说明
```

## 命令速查

```bash
agents init               # 首次部署、检查修复或更换 DeepSeek Key（唯一交互命令）
agents list               # 查看五个工具版本、状态、最近更新结果
agents list --paths       # 追加主配置与数据目录
agents info <工具名>       # 查看单个工具位置、配置、数据、入口
agents install <工具名>    # 安装最新稳定版（已是最新则复用）
agents update [工具名]     # 更新指定工具或全部（agy 只报告厂商自更新状态）
agents remove <工具名>     # 移除受管程序/绑定，保留配置和数据
```

工具名：`pi`、`opencode`、`codex`、`claude`、`agy`。
查询命令支持 `--json`，例如 `agents info codex --json`。

## 各工具安装渠道

| 工具 | 渠道 | 程序位置 | 更新方 |
|---|---|---|---|
| Pi | npm `@earendil-works/pi-coding-agent` | `~/.agents/cli/apps/pi` | `agents update` |
| OpenCode | npm `@opencode/cli` | `~/.agents/cli/apps/opencode` | `agents update` |
| Codex | npm `@openai/codex` | `~/.agents/cli/apps/codex` | `agents update` |
| Claude Code | 官方原生下载 `https://downloads.claude.ai/claude-code-releases/` | `~/.local/bin/claude` → `~/.local/share/claude/versions/<version>` | `agents update` |
| agy | 官方原生安装脚本 | `~/.local/bin/agy` | 厂商自更新（管理器只报告） |

### Claude Code（官方原生下载，不再使用 npm）

厂商已将 `npm install -g @anthropic-ai/claude-code` 标记为弃用，管理器因此不再通过 npm 安装/升级 Claude Code：

- 从官方发布服务获取 `latest` 版本号与平台 `manifest.json`，校验 SHA256 与文件大小
- 下载到临时目录并验证 `--version` 后，原子替换官方布局：`~/.local/share/claude/versions/<version>` + `~/.local/bin/claude` 符号链接
- 受管入口 `~/.agents/cli/bin/claude` 仍是启动器，仅在进程内注入 DeepSeek 环境/模型/强度
- `claude update` / `claude upgrade` 会转交给 `agents update claude`；启动器设置 `DISABLE_AUTOUPDATER=1`，由管理器统一更新
- 从旧 npm 受管安装迁移时，官方原生安装验证通过后自动清理旧 npm 程序，保留 `~/.claude` 配置/数据与 `~/.claude.json`
- 说明：当前 WSL 环境访问 `https://claude.ai/install.sh` 存在 TLS 中断，因此管理器直接使用同样官方的 `downloads.claude.ai` 发布接口与二进制；不影响校验与来源

## 受管配置

- 模型：`deepseek-flash`；推理强度：`high`
- 密钥：只在 `agents init` 中通过隐藏输入读取，经 DeepSeek 官方接口验证后保存
  - Linux 优先 `secret-tool`；其次 `systemd-creds --user` 加密文件（`~/.agents/cli/credentials/deepseek.cred`，0600）
  - 不会写入源码、普通配置、命令行或日志
- 启动器仅在目标进程内注入环境/参数，保留厂商配置文件和已有用户数据
- 自动更新：systemd 用户定时器 `agents-cli-update.timer`（登录后检查，每 24 小时一次）

## 开发与部署

```bash
# 要求 Node >= 26（npm 随 Node）
node -v            # 当前环境 v26.15.1
npm -v             # 11.21.3

# 运行回归测试（使用临时 HOME，不触碰真实配置）
npm test

# 在 WSL/Ubuntu 中同步源码到 ~/.agents/cli 并重建受管入口
sh scripts/deploy-ubuntu.sh
```

项目目录在 Windows 桌面：`C:\Users\EDY\Desktop\agents-cli`；
在 WSL 中路径：`/mnt/c/Users/EDY/Desktop/agents-cli`。

## 已知问题与后续优化

详见 [`docs/ISSUES.md`](docs/ISSUES.md)。重点：

- Pi 的 `auth.json` 凭据优先于 `DEEPSEEK_API_KEY`，需用户确认后才能迁移/切换
- 旧 Pi 安装器入口（1.11.0）与新受管 Pi 并存，因当前会话占用且与数据混放暂保留
- Claude Code 厂商已将 npm 安装标记为弃用，当前仍可用
- agy 保留官方认证，需要用户执行 `agy login`
- Windows/macOS 凭据存储与定时任务需后续实现
- DeepSeek Key 的实际模型连通性验收需用户在终端运行 `agents init`
