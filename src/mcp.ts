#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.ts";
import { createServer, defaultDeps } from "./server.ts";

const cfg = loadConfig();
await createServer(cfg, defaultDeps(cfg)).connect(new StdioServerTransport());
