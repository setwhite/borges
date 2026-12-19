import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { McpServices } from "../dependencies.js";
import { createMcpServer } from "./index.js";

export async function startMcpStdio(deps: McpServices): Promise<void> {
  const server = createMcpServer(deps);
  await server.connect(new StdioServerTransport());
}
