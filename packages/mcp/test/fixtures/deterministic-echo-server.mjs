import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

serveStdio(() => {
  const server = new McpServer(
    { name: 'deterministic-echo-server', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.registerTool(
    'echo',
    {
      title: 'Echo',
      description: 'Deterministic echo tool for official package contract tests.',
      inputSchema: z.object({ text: z.string() }),
    },
    async ({ text }) => ({
      content: [{ type: 'text', text: `echo:${text}` }],
      structuredContent: { echo: text },
    }),
  );
  server.registerTool(
    'shutdown',
    {
      title: 'Shutdown',
      description: 'Exit this deterministic MCP fixture after replying, to exercise reconnect.',
      inputSchema: z.object({}),
    },
    async () => {
      setTimeout(() => process.exit(0), 150);
      return { content: [{ type: 'text', text: 'shutting down' }] };
    },
  );
  return server;
});
