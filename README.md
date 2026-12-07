# Chorus（原型 v0）

跨厂商 Agent 协作的极薄本地状态与交接核心。主窗口随你挑（Claude Code、Codex、agy……），Chorus 只管一次交接所需的**任务契约、证据和权限**。来龙去脉见 [Chorus-Blog.md](Chorus-Blog.md)，工程契约见 [SPEC.md](SPEC.md)。

## 博客里的四块补丁，原型里对应什么

| 补丁 | 落在哪 |
| --- | --- |
| 布告板：里程碑 + 有界读取 + 必达队列 | `board_entries` 只收 4 类、正文 ≤1500 字；`search` 最多 5 条、`visit` 最多 10 条；contract 在交接包里永不裁剪 |
| Dispatch ID 围栏 + worktree | 单调 `dispatch_id`；重派后旧派遣的一切回报判 `stale_dispatch` 并入审计；连续 3 次失败熔断；`unknown` 只能人工对账；写任务一律独立 worktree，合并权留给人 |
| 双层会话游标 | `provider_sessions` 记各家原生会话 id 和已同步到的布告板 seq；再找同一家时续原生会话、只推增量；续不上就丢游标重开并写明 |
| 软记忆 / 硬范式 + 审批归属 | 任务上的 `gates` 是确定性门禁，退出码非 0 直接打回；`human_permission` 只能人在真实终端里亲手批，Agent 经 MCP 代批会被拒；审批过期永远不是批准 |

三家 harness 目前都走一次性 CLI（`codex exec --json` / `agy -p --output-format json` / `claude -p --output-format json`），能力标签如实登记为：可观察、可中断、可恢复，**不可追问、不可审批**。升级到 `codex app-server`、`agy acp`、Claude Agent SDK 是下一步。

## 用法

```powershell
npm install
npm run build
```

```powershell
node dist/cli/index.js help
```

一次典型的接力（数据默认在 `~/.chorus`，可用 `--home` 或 `CHORUS_HOME` 改）：

```powershell
node dist/cli/index.js task create --title "窄屏价格" --goal "修好窄屏下价格被挤没" --repo D:\shop --gate "npm test" --coordinator claude-code
```

```powershell
node dist/cli/index.js post t_xxxxxxxx --kind contract --body "窄屏下价格和购买按钮必须同时可见"
```

```powershell
node dist/cli/index.js dispatch t_xxxxxxxx --vendor codex --mode write
```

```powershell
node dist/cli/index.js task claim t_xxxxxxxx --window agy
```

```powershell
node dist/cli/index.js task brief t_xxxxxxxx
```

在主窗口里用 MCP 更顺手（工具名都以 `chorus_` 开头）：

```powershell
claude mcp add chorus -- node C:\Users\れいげつ\Documents\ClaudeCowork\Chorus\dist\cli\index.js mcp
```

## 已知限制（v0）

- 三家都是一次性 CLI：worker 中途不能追问、不能等审批，只能在回报里提 `question` / `needs_approval` 然后结束这一轮。
- 合并不自动：每次写派遣的成果在分支 `chorus/<task>/d<n>` 上，验收后自己 `git merge`；worktree 也不自动清理（在 `~/.chorus/worktrees/`）。
- Claude 的原生会话按项目目录存，换了 worktree 多半续不上，会自动丢游标、开新会话重来。
- agy 的 prompt 走命令行参数，交接包超过 3 万字符会直接失败，需要调小 `--max-tokens`。
- `chorus approve` 要求真实终端（TTY）是护栏，不是安全边界。

## 下一步

1. 适配器升级到双向通道：`codex app-server`（中断、插话、审批拦截）、`agy acp`、Claude Agent SDK 的 `canUseTool`。
2. 软记忆接 mem0sys：交接包里按任务检索几条相关记忆，和硬约束分开放。
3. `chorus merge <task> <dispatch>`：门禁复跑通过后再合并，合并人记入审计。

## 开发

```powershell
npm run typecheck
```

```powershell
npm test
```

- `tests/acceptance/`：agy 只看 SPEC 写的盲测。
- `tests/adapters/`：Codex 写的适配器与 worktree 测试，用假二进制和 `tests/adapters/fixtures/` 里的真实 CLI 输出。
- `tests/unit/`：runner 端到端（假适配器 + 真 git worktree）、MCP、SPEC 第 8 节澄清。

许可：AGPL-3.0-only。
