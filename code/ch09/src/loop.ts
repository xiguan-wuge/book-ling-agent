// src/loop.ts — 可复用的 Agent 主循环（CLI 与 MCP Server 共用）

import { initProvider } from "./providers/index.js";
import type { Tool, Message } from "./providers/index.js";
import { AgentSpawner, planAgent, codeAgent, reviewAgent } from "./agents/index.js";
import type { ToolEntry, ToolRegistry } from "./agents/index.js";

// Windows 中文系统下 cmd.exe 默认输出 GBK 编码，
// execSync 不设 encoding 时返回 Buffer；错误对象的 stderr/stdout 也是 Buffer
function decodeBuffer(buf: Buffer | string | undefined): string {
  if (!buf) return "";
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (process.platform === "win32") {
    const text = new TextDecoder("utf-8").decode(buffer);
    if (text.includes("\uFFFD")) {
      try {
        return new TextDecoder("gbk").decode(buffer);
      } catch {
        return text;
      }
    }
    return text;
  }
  return buffer.toString("utf-8");
}

// ---- "agent" 工具：定义 + 执行合一，闭包捕获 spawner ----

function registerAgentTool(
  registry: ToolRegistry,
  spawner: AgentSpawner
): void {
  const definition: Tool = {
    name: "agent",
    description: `Launch a sub-agent to handle a task independently. The sub-agent has its own context and tools. Available roles: plan (read-only analysis), code (full tools), review (read-only review).`,
    parameters: {
      type: "object",
      properties: {
        role: {
          type: "string",
          enum: ["plan", "code", "review"],
          description: "The role of the sub-agent",
        },
        name: {
          type: "string",
          description: "A short name for this sub-agent (e.g. 'route-migrator')",
        },
        task: {
          type: "string",
          description: "The specific task for the sub-agent",
        },
      },
      required: ["role", "task"],
    },
  };

  const execute = async (params: Record<string, unknown>): Promise<string> => {
    const role = params.role as string;
    const task = params.task as string;
    const name = (params.name as string) || `${role}-agent`;

    let config;
    switch (role) {
      case "plan":
        config = planAgent(task);
        break;
      case "code":
        config = codeAgent(name, task);
        break;
      case "review":
        config = reviewAgent(task);
        break;
      default:
        return `Unknown role: ${role}`;
    }

    if (name) config.name = name;

    const result = await spawner.spawn(config, task);
    return result.success
      ? result.output
      : `[${result.name}] Failed: ${result.error}\n${result.output}`;
  };

  registry.set("agent", { definition, execute });
}

// ---- 工具注册表 ----

function buildToolRegistry(log: (msg: string) => void): ToolRegistry {
  const registry: ToolRegistry = new Map();

  // read_file
  registry.set("read_file", {
    definition: {
      name: "read_file",
      description: "Read a file and return its contents",
      parameters: {
        type: "object",
        properties: { file_path: { type: "string" } },
        required: ["file_path"],
      },
    },
    execute: async (params) => {
      const fs = await import("node:fs/promises");
      return fs.readFile(params.file_path as string, "utf-8");
    },
  });

  // edit_file
  registry.set("edit_file", {
    definition: {
      name: "edit_file",
      description: "Edit a file by replacing old_string with new_string",
      parameters: {
        type: "object",
        properties: {
          file_path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
        },
        required: ["file_path", "old_string", "new_string"],
      },
    },
    execute: async (params) => {
      const fs = await import("node:fs/promises");
      const filePath = params.file_path as string;
      const content = await fs.readFile(filePath, "utf-8");
      const updated = content.replace(params.old_string as string, params.new_string as string);
      await fs.writeFile(filePath, updated);
      return `Updated ${filePath}`;
    },
  });

  // bash
  registry.set("bash", {
    definition: {
      name: "bash",
      description: "Execute a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
    execute: async (params) => {
      const { execSync } = await import("node:child_process");
      try {
        const buffer = execSync(params.command as string, { timeout: 30_000 });
        return decodeBuffer(buffer);
      } catch (err: any) {
        let msg = `Error: ${decodeBuffer(err.message)}`;
        if (err.stderr) msg += `\n${decodeBuffer(err.stderr)}`;
        if (err.stdout) msg += `\n${decodeBuffer(err.stdout)}`;
        return msg;
      }
    },
  });

  // grep
  registry.set("grep", {
    definition: {
      name: "grep",
      description: "Search for a pattern in files",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
        },
        required: ["pattern"],
      },
    },
    execute: async (params) => {
      const { execSync } = await import("node:child_process");
      const path = (params.path as string) || ".";
      try {
        const buffer = execSync(`grep -r "${params.pattern}" ${path} --include="*.ts" -l`, { timeout: 10_000 });
        return decodeBuffer(buffer);
      } catch (err: any) {
        return "No matches found.";
      }
    },
  });

  // glob
  registry.set("glob", {
    definition: {
      name: "glob",
      description: "List files matching a glob pattern",
      parameters: {
        type: "object",
        properties: { pattern: { type: "string" } },
        required: ["pattern"],
      },
    },
    execute: async (params) => {
      const { execSync } = await import("node:child_process");
      try {
        const buffer = execSync(`find . -name "${params.pattern}" -type f`, { timeout: 10_000 });
        return decodeBuffer(buffer);
      } catch {
        return "No files found.";
      }
    },
  });

  // list_files
  registry.set("list_files", {
    definition: {
      name: "list_files",
      description: "List files in a directory",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    execute: async (params) => {
      const fs = await import("node:fs/promises");
      const entries = await fs.readdir(params.path as string, { withFileTypes: true });
      return entries
        .map((e) => `${e.isDirectory() ? "d" : "f"} ${e.name}`)
        .join("\n");
    },
  });

  // agent 工具（依赖 registry 之外的 spawner，在 buildToolRegistry 里一并注册）
  const provider = initProvider();
  const spawner = new AgentSpawner(provider, registry);
  registerAgentTool(registry, spawner);

  return registry;
}

// ---- 可复用的 Agent 主循环 ----

export interface RunAgentLoopOptions {
  /** 日志函数：CLI 用 console.log，MCP 用 console.error（stdout 是协议通道不能污染） */
  log?: (msg: string) => void;
}

export async function runAgentLoop(
  task: string,
  opts: RunAgentLoopOptions = {}
): Promise<string> {
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const provider = initProvider();
  const toolRegistry = buildToolRegistry(log);

  const allTools: Tool[] = Array.from(toolRegistry.values()).map((t) => t.definition);

  log(`Ling ready. ${allTools.length} tools available (including agent tool).`);

  const messages: Message[] = [
    {
      role: "system",
      content: `You are Ling, a coding assistant. You can launch sub-agents for complex tasks:
- Use the "agent" tool with role="plan" to analyze before making changes
- Use the "agent" tool with role="code" to make specific code changes
- Use the "agent" tool with role="review" to review changes
Each sub-agent runs independently with its own context.`,
    },
  ];

  messages.push({ role: "user", content: task });
  log(`User: ${task}\n`);

  // Agent loop：所有工具（含 agent）统一走 registry 分发，无特殊分支
  while (true) {
    const response = await provider.chat(messages, allTools);

    messages.push({
      role: "assistant",
      content: response.content ?? "",
      toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
    });

    if (response.toolCalls.length === 0) {
      log(`Ling: ${response.content}\n`);
      return response.content ?? "";
    }

    for (const call of response.toolCalls) {
      const toolName = call.name;
      const params = JSON.parse(call.arguments);

      log(`[tool] ${toolName}(${call.arguments.slice(0, 120)})`);

      const entry = toolRegistry.get(toolName);
      const result: string = entry
        ? await entry.execute(params)
        : `Unknown tool: ${toolName}`;

      log(`[result] ${result.slice(0, 200)}\n`);

      messages.push({
        role: "tool",
        toolCallId: call.id,
        content: result,
      });
    }
  }
}
