import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Request } from 'express';
import { audit } from '../../core/audit';
import { getAuth } from '../../core/auth';
import { runTool, toolsFor } from '../ai/tools';

const INSTRUCTIONS = `Read-only access to a mine's PPE (personal protective equipment) management system: stock, issues,
renewals, compliance, failures, visitor PPE, spend and anomaly flags, limited to what the signed-in person may see.
Nothing can be changed through these tools. Answer from tool results only.`;

/** An MCP server for one request, serving the shared assistant tools with this person's access */
export const mcpServer = async (req: Request) => {
  const auth = getAuth(req);
  const tools = await toolsFor(auth);
  const server = new Server({ name: 'ppe-system', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      title: t.label,
      description: t.description,
      inputSchema: t.input_schema as { type: 'object' },
      annotations: { readOnlyHint: true, openWorldHint: false },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const result = await runTool(tools, auth, params.name, params.arguments);
    await audit(req, 'MCP_TOOL', 'AI', null, { tool: params.name, error: result.error });
    return { content: [{ type: 'text' as const, text: result.content }], isError: result.error };
  });
  return server;
};
