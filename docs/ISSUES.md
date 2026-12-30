# 实现中发现的问题与兼容性记录

## 1. Node 运行时版本

- 运行时约束为 Node `>= 26`（不固定具体小版本）；初始 Ubuntu 环境为 Node `v24.24.0`（nvm 默认 24、`~/.local/share/pi-node/current` 也指向 24），不满足要求。
- 已安装并设为默认：`v26.15.1`（npm 随 Node 为 `11.21.3`）。
- 已更新：nvm 默认别名、`~/.profile` 中 Node PATH、`~/.local/share/pi-node/current` 软链接。
- 受管启动器与部署脚本检查 Node 主版本 `>= 26`，不限定 26.x 特定版本；`package.json` 的 `engines.node` 为 `>=26`。

## 2. Pi 凭据优先级冲突

- Pi 的凭据解析顺序：运行时 `--api-key` > `auth.json` > `models.json` 的 `apiKey` > 环境变量。因此仅注入 `DEEPSEEK_API_KEY` 不会覆盖已有 `~/.pi/agent/auth.json` 中的 DeepSeek 凭据。
- 当前未改写用户现有 `auth.json`（保留原登录凭据）。
- 影响：`agents init` 更换安全存储 Key 后，Pi 默认入口仍会优先用 `auth.json` 旧凭据；模型与 `--thinking high` 参数仍生效。
- 处理建议（需用户确认后操作）：运行 `pi auth logout deepseek` 后重新登录/使用受管 Key，或将 `auth.json` 中对应项改为安全命令引用（未自动执行）。

## 3. 旧 Pi 安装器入口残留/冲突

- 环境原有 Pi 1.11.0 官方安装器安装在 `~/.pi/agent`（包含程序与配置/会话混放），当前代理会话正运行在该安装上。
- 已新装受管 npm 版 Pi 1.12.0 到 `~/.agents/cli/apps/pi`，入口 `~/.agents/cli/bin/pi` 优先。
- 旧 `~/.pi/agent/bin/pi` 未删除：当前会话占用、且卸载存在连带删除用户数据风险。`agents list` 已标记入口冲突。
- 后续可在会话结束后确认仅清理旧程序文件（保留 `settings.json`、`auth.json`、`sessions/`、`models-store.json` 等）。

## 4. Claude Code 安装渠道切换为官方原生下载

- 厂商 README 已标注 `npm install -g @anthropic-ai/claude-code` 为弃用渠道；管理器已不再通过 npm 安装/升级 Claude Code。
- 官方发布接口：`https://downloads.claude.ai/claude-code-releases/latest` 返回最新版本（当前 `2.1.358`），`/<version>/manifest.json` 提供各平台二进制名称、大小和 SHA256；二进制地址为 `/<version>/<platform>/claude`（Linux x64 实测约 326MB）。
- 管理器流程：获取 `latest` → 读取 manifest → 校验平台兼容性 → 下载到临时目录（流式 SHA256 校验 + 大小校验）→ 验证 `--version` → 原子安装到 `~/.local/share/claude/versions/<version>` 并更新 `~/.local/bin/claude` 符号链接 → 清理旧版本/旧 npm 受管安装。
- 官方 `claude install` 默认使用 `latest`（实测 2.1.358）；`stable` 频道当前为 2.1.352，较旧；管理器采用 `latest` 频道以对应“最新稳定版”。
- 当前 WSL 环境访问 `https://claude.ai/install.sh` 会出现 TLS 中断（unexpected eof），因此管理器直接使用同为官方的 `downloads.claude.ai` 发布源，不依赖 npm。
- 受管入口仍为 `~/.agents/cli/bin/claude`（启动器注入 DeepSeek 环境/模型/强度）；`claude update`/`upgrade` 转交 `agents update claude`；启动器设置 `DISABLE_AUTOUPDATER=1` 避免双重更新方。
- 配置与用户数据 `~/.claude/`、`~/.claude.json` 不随卸载/迁移删除。

## 5. Claude Code 行为细节

- `--tools ""` 是可变参数选项，提示词必须放在 `--tools` 之前，否则提示词会被解析为工具列表值。
- 无效 Key 时 Claude Code 会按退避策略重试最多 11 次（约数分钟），看起来像卡住；验证脚本已设置超时并依赖输出解析判定失败。
- 请求中 `deepseek-flash[1m]` 别名在发往官方接口时规范化为 `deepseek-flash`，`output_config.effort` 为 `high`（已在 npm 版与原生版相同版本上验证；切换官方原生后需保持同样的环境变量注入）。

## 6. Codex 配置兼容性

- 当前 Codex CLI 0.180.0 不接受 `-c preferred_auth_method=...` / `-c forced_login_method=...`（报 unknown configuration field），已移除这两项；使用 `env_key=DEEPSEEK_API_KEY` + `base_url` + `wire_api=responses` 可正常工作。
- `-c model_reasoning_effort=high` 会提示 deprecated（建议 `--effort`），但当前仍生效且跨子命令兼容；请求实测 `reasoning.effort=high`。
- 使用独立 `model_catalog_json`（项目 assets 中 DeepSeek 模型目录）通过 CLI 覆盖，不修改共享 `~/.codex/config.toml`。

## 7. OpenCode 行为细节

- 默认会启动用户级后台共享服务；受管启动器强制 `--standalone`（除非用户显式指定 `--server/--standalone`），避免后台常驻进程持有注入的凭据/环境。
- 通过 `OPENCODE_CONFIG_CONTENT` 提供 DeepSeek 默认模型与 `variant=high`，不修改用户配置文件；验证模式会附加 deny-all 权限以关闭工具调用（mock 实测请求中无 tools 数组）。
- 内置 DeepSeek 请求实测：`model=deepseek-flash`、`reasoning_effort=high`、`thinking={type:enabled}`；内部标题生成请求会使用 `thinking=disabled`。

## 8. agy 安装与登录

- 官方 Linux 安装脚本会向 `~/.bashrc` 和 `~/.profile` 追加重复的 `~/.local/bin` PATH 行；已清理该重复行（保留原 `.profile` 中已有的 `~/.local/bin` PATH 逻辑与管理器 PATH 块）。
- 未向 agy 传入 DeepSeek Key；当前未登录，需要用户运行 `agy login`。
- agy 由厂商后台自更新，管理器不接管更新，仅报告版本/状态；`agents remove agy` 只删除受管符号链接，保留 `~/.local/bin/agy` 与用户数据。

## 9. 安全凭据存储

- 当前 Ubuntu 环境没有 `secret-tool` / Secret Service 服务，也未安装 `pass`。
- 使用 `systemd-creds --user --with-key=auto` 加密凭据文件（`~/.agents/cli/credentials/deepseek.cred`，0600），已实测加密/解密/拒绝 null key，且不会落明文；测试用临时 Key 已删除。
- 如后续环境提供 Secret Service，`creds.mjs` 会优先使用 `secret-tool`。

## 10. 平台范围与测试

- 本次只在 Ubuntu（WSL）上进行实际部署与测试；Windows/macOS 的凭据存储、定时任务、路径注入尚未实现完整后端。
- Windows/macOS 的 Claude Code 官方下载平台映射已在代码中预留，但本次只实测 Linux x64。
- Windows 侧仅将项目源码落地到桌面 `C:\Users\EDY\Desktop\agents-cli`，未改动 Windows 侧已安装的 CLI 和配置。
- 自动化回归测试见 `tests/smoke.mjs`；交互式 Key 输入、系统凭据、定时器已额外手工验证。
- 仍待用户完成的验收项：在 Ubuntu 终端运行 `agents init` 输入真实 DeepSeek Key，完成受管 Key 模型连通性验证；运行 `agy login`。
