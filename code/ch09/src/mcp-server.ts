// src/mcp-server.ts — stdio MCP Server：把 Ling 暴露为单个聚合工具 ling_agent
//
// 关键约束：stdout 是 MCP 的 JSON-RPC 协议通道，任何日志都不允许走 stdout，
// 所有日志通过 console.error（stderr）+ 文件双通道输出。

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { appendFileSync, readFileSync } from "node:fs";
import { runAgentLoop } from "./loop.js";

// MCP 以独立子进程方式启动，--env-file 不生效；
// env 缺失时回退读取 .env.local，key 只在一份地方维护
function loadEnvFile(path: string): void {
  try {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
  } catch {
    // 文件不存在则跳过
  }
}

if (!process.env.LLM_API_KEY) {
  loadEnvFile("/Users/xiguanwuge/codespace/AI/教程/book-ling-agent/code/.env.local");
}

const LOG_FILE = "/tmp/ling-mcp.log";
const TOOL_TIMEOUT_MS = 10 * 60 * 1000; // 10 分钟，防止子 Agent 跑飞拖死 Trae
const RESULT_LIMIT = 50_000; // 截断过长的返回，避免超出 MCP 单次响应限制

function log(...args: unknown[]): void {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}\n`;
  process.stderr.write(line);
  try {
    appendFileSync(LOG_FILE, line);
  } catch {
    // 日志文件写入失败不影响主流程
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`ling_agent timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

// 互斥锁：子 Agent 会对文件系统做 chdir 和写操作，并发调用互相干扰，直接快速失败
let busy = false;

async function main(): Promise<void> {
  log("ling-mcp-server starting...");

  const server = new McpServer(
    { name: "ling", version: "0.2.0" },
    { capabilities: { tools: {} } }
  );

  server.tool(
    "ling_agent",
    "Run Ling, a multi-agent coding assistant. Spawns sub-agents internally. " +
      "Roles: plan (read-only analysis, output a structured plan), " +
      "code (full tools, executes code changes), " +
      "review (read-only review, outputs a review report).",
    {
      role: z.enum(["plan", "code", "review"]).describe("The sub-agent role to run"),
      task: z.string().describe("The specific task for the agent"),
      cwd: z.string().optional().describe(
        "Working directory of the target project (relative paths in tools resolve against it). Defaults to the server's startup directory."
      ),
    },
    async ({ role, task, cwd }) => {
      log(`ling_agent called: role=${role}, cwd=${cwd ?? "(default)"}, task=${task.slice(0, 200)}`);

      if (busy) {
        const msg = "ling_agent is busy with another task. Retry after it finishes.";
        log(`ling_agent rejected: ${msg}`);
        return { content: [{ type: "text", text: msg }], isError: true };
      }
      busy = true;

      const prevCwd = process.cwd();
      try {
        if (cwd) {
          const fs = await import("node:fs/promises");
          const stat = await fs.stat(cwd).catch(() => null);
          if (!stat?.isDirectory()) {
            const msg = `cwd does not exist or is not a directory: ${cwd}`;
            log(`ling_agent failed: ${msg}`);
            return { content: [{ type: "text", text: msg }], isError: true };
          }
          process.chdir(cwd);
        }

        const output = await withTimeout(
          runAgentLoop(`[${role}] ${task}`, { log }),
          TOOL_TIMEOUT_MS
        );
        const result = output.length > RESULT_LIMIT
          ? output.slice(0, RESULT_LIMIT) + "\n...[truncated]"
          : output;
        log(`ling_agent finished: role=${role}, output length=${result.length}`);
        return { content: [{ type: "text", text: result }] };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`ling_agent failed: ${msg}`);
        return { content: [{ type: "text", text: `ling_agent failed: ${msg}` }], isError: true };
      } finally {
        if (cwd) process.chdir(prevCwd);
        busy = false;
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("ling-mcp-server ready (stdio)");
}

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
