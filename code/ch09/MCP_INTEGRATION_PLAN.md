# Ling 接入 Trae MCP 方案

> 目标：把 ch09 的学习版 Agent 改造为可通过 MCP 协议在 Trae 中实际使用的工具。
> 形态：Trae 主 Agent 在对话中调用 `ling_agent` 工具 → 启动 Ling 的完整多 Agent 循环（plan/code/review 子 Agent）→ 返回最终结果。
> 决策记录：单聚合工具（不拆 plan/code/review 三个工具）；项目级 `.trae/mcp.json` 注册（先在单个目标项目验证）。

## 0. 现状与结论

| 现状 | 说明 |
|---|---|
| 入口 | `src/ling.ts` 是 CLI 脚本，主循环、工具注册、agent 工具全部耦合在一起 |
| 可复用资产 | `providers/`（多模型接入）、`agents/spawner.ts`（子 Agent 循环）、`agents/roles.ts`（三角色配置） |
| 已知代码问题 | `buildAgentTool(spawner)` 传参冗余；主循环对 `agent` 工具有特殊分支 |
| 接入障碍 | ① 主循环不可复用；② 大量 `console.log` 走 stdout，会污染 MCP 的 JSON-RPC 协议流 |

## 1. 总体架构

```
Trae 主 Agent (内置循环)
    │  调用 MCP 工具 ling_agent(role, task)
    ▼
ling-mcp-server (stdio MCP Server, src/mcp-server.ts)
    │  内部调用 runAgentLoop()
    ▼
Ling Agent 循环 (src/loop.ts)
    │  provider.chat + toolRegistry 分发
    ▼
子 Agent (AgentSpawner.spawn) ── 子 Agent 独立上下文
```

Trae 当主 Agent，Ling 整体变成它的一个"子 Agent 工具"——这正是第 9 章 agent-as-tool 模式的复用。

## 2. 改造步骤

### 步骤 1：抽出可复用的 Agent 循环（新建 `src/loop.ts`）

从 `ling.ts` 抽出：

```ts
// src/loop.ts
export async function runAgentLoop(task: string, opts?: {
  cwd?: string;        // 工作目录（MCP 调用时由 Trae 传入）
  log?: (msg: string) => void;  // 日志函数，CLI 用 console.log，MCP 用 console.error
}): Promise<string>
```

要点：
- `buildToolRegistry()` 原样搬入，`buildAgentTool` 删掉无用的 `spawner` 形参
- 消除主循环里 `if (toolName === "agent")` 特殊分支：把 agent 工具直接注册进 registry，`execute` 闭包捕获 `spawner`（学习重点：工具定义与执行绑定）
- 所有 `console.log` 改为经由 `log` 参数注入
- `ling.ts` 保留为薄 CLI：解析 argv → 调 `runAgentLoop`，行为不变

### 步骤 2：新建 `src/mcp-server.ts`（stdio MCP Server）

- 依赖：`@modelcontextprotocol/sdk`（需 `pnpm add @modelcontextprotocol/sdk`）
- 用 `StdioServerTransport` + `McpServer`，注册单个工具：

```
工具名: ling_agent
参数:
  role: "plan" | "code" | "review"   （子 Agent 角色）
  task: string                        （具体任务描述）
  cwd:  string (可选)                 （目标项目路径，默认 server 启动目录）
返回: Agent 循环的最终文本结果（失败时返回错误说明）
```

要点：
- **stdout 禁止任何日志**：所有日志走 `console.error` / `process.stderr.write`
- 日志同时落文件 `/tmp/ling-mcp.log`，便于 `tail -f` 排查
- 工具执行设置整体超时（如 10 分钟），防止子 Agent 跑飞拖死 Trae
- 超过 MCP 单次响应大小限制时截断返回（如 50KB）

### 步骤 3：编译与独立验证

```bash
pnpm add @modelcontextprotocol/sdk
npx tsc --noEmit          # 编译检查
npx @modelcontextprotocol/inspector npx tsx src/mcp-server.ts
```

用 Inspector 的 Web UI 直接调 `ling_agent`，验证工具能跑通。**先 Inspector 后 Trae**，隔离"代码问题"和"集成问题"。

### 步骤 4：注册到目标项目 `.trae/mcp.json`

```json
{
  "mcpServers": {
    "ling": {
      "command": "npx",
      "args": ["tsx", "/Users/xiguanwuge/codespace/AI/教程/book-ling-agent/code/ch09/src/mcp-server.ts"],
      "env": {
        "LLM_API_KEY": "<key>",
        "LLM_BASE_URL": "<base-url>",
        "LLM_MODEL": "<model>"
      }
    }
  }
}
```

要点：
- **env 必须显式写在配置里**：CLI 的 `--env-file` 在 MCP stdio 启动方式下不生效
- API key 不提交到 git（`.trae/mcp.json` 加进 `.gitignore`，或用环境变量引用）
- 路径含中文目录名，如启动失败考虑把 ch09 移到无中文的路径

### 步骤 5：端到端验证

在目标项目对话：`用 ling_agent 的 plan 角色分析这个项目的目录结构`
检查：Trae 工具调用面板 → `/tmp/ling-mcp.log` → 子 Agent 日志输出。

## 3. 调试速查

| 现象 | 大概率原因 |
|---|---|
| server 启动即断开 | console.log 污染 stdout / 进程崩溃（看 Trae MCP 日志） |
| 工具调用超时 | 子 Agent 循环未完成 / API key 未注入 env |
| 报"工具不存在" | schema 注册问题，用 Inspector 看 tools 列表 |
| 报 API key 缺失 | env 没写进 mcp.json，`--env-file` 不生效 |

日志查看途径（按优先级）：
1. `tail -f /tmp/ling-mcp.log`（自建文件日志）
2. Trae MCP 面板 server 状态与 stderr 输出
3. `~/Library/Application Support/Trae CN/logs/`

## 4. 后续可迭代方向（不在本次范围）

- `runParallel`/`runSequential`（`src/agents/scheduler.ts`）暴露为 `ling_parallel` 工具
- 子 Agent 支持指定模型（便宜任务用便宜模型，`SubAgentConfig.model` 已预留）
- worktree 隔离（`src/agents/worktree.ts`）：code 角色在独立 git worktree 里改代码，避免污染主分支
- 把 Ling 发成 npm 包，MCP 配置改为 `npx ling-mcp` 免路径依赖

## 5. 改动文件清单（预估）

| 文件 | 操作 |
|---|---|
| `src/loop.ts` | 新建（从 ling.ts 抽出主循环） |
| `src/mcp-server.ts` | 新建（MCP Server） |
| `src/ling.ts` | 改薄（保留 CLI 入口） |
| `package.json` | 加依赖 `@modelcontextprotocol/sdk`、脚本 `mcp` |
| 目标项目 `.trae/mcp.json` | 新建注册配置 |
