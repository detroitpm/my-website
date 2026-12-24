#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./server.js";

const cmd = process.argv[2];
if (cmd === "serve") {
  const { serve } = await import("./http.js");
  await serve();
} else if (cmd === "mcp") {
  await buildServer().connect(new StdioServerTransport());
} else {
  console.log(`dochub-boxes-mcp
  node dist/cli.js mcp     run the connector locally (what Claude starts)
  node dist/cli.js serve   hosted mode for Railway (needs MCP_SECRET)`);
}
