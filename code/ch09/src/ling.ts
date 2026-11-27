// src/ling.ts — CLI 入口（第 9 章版本，主循环已抽到 loop.ts 供 MCP Server 复用）

import { runAgentLoop } from "./loop.js";

const userInput = process.argv[2] ?? "Migrate this Express app to Hono";
console.log(`User: ${userInput}\n`);

runAgentLoop(userInput).catch(console.error);
