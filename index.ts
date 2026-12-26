import { onchainTools } from "./onchain";
import { hlTrackerTools } from "./hlTracker";

export interface Env {
  MCP_TOKEN?: string;
  MCP_SERVER_NAME?: string;
  MCP_SERVER_VERSION?: string;
  MCP_PROTOCOL_VERSION?: string;
  ONCHAIN_CACHE?: KVNamespace;
  HYPERTRACKER_URL_TEMPLATE?: string;
  HYPERTRACKER_API_KEY?: string;
  HYPURRSCAN_URL_TEMPLATE?: string;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>, env: Env, ctx: ExecutionContext) => Promise<unknown>;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function buildRegistry(): Map<string, McpTool> {
  const reg = new Map<string, McpTool>();
  for (const t of [...onchainTools, ...hlTrackerTools]) {
    reg.set(t.name, t);
  }
  return reg;
}

function isAuthorized(request: Request, env: Env): boolean {
  const expected = env.MCP_TOKEN;
  if (!expected) return false;
  const hdr = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(hdr);
  if (!m) return false;
  const provided = m[1].trim();
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResp(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400
    );
  }

  const id = body?.id ?? null;
  const method = body?.method;
  const params = body?.params;

  if (typeof method === "string" && method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "initialize") {
    return jsonResp({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: env.MCP_PROTOCOL_VERSION || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: {
          name: env.MCP_SERVER_NAME || "onchain-hl-mcp",
          version: env.MCP_SERVER_VERSION || "1.0.0",
        },
      },
    });
  }

  const registry = buildRegistry();

  if (method === "tools/list") {
    const tools = Array.from(registry.values()).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
    return jsonResp({ jsonrpc: "2.0", id, result: { tools } });
  }

  if (method === "tools/call") {
    const toolName = typeof params?.name === "string" ? params.name : "";
    const args = (params?.arguments || {}) as Record<string, unknown>;
    const tool = registry.get(toolName);
    if (!tool) {
      return jsonResp({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      });
    }
    try {
      const data = await tool.handler(args, env, ctx);
      const text = typeof data === "string" ? data : JSON.stringify(data);
      return jsonResp({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }] },
      });
    } catch (err: any) {
      return jsonResp({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: String(err?.message || err) }],
        },
      });
    }
  }

  return jsonResp({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === "/" || path === "/health") {
      return jsonResp({
        service: env.MCP_SERVER_NAME || "onchain-hl-mcp",
        status: "ok",
        auth_configured: Boolean(env.MCP_TOKEN && env.MCP_TOKEN.length > 0),
        kv_bound: Boolean(env.ONCHAIN_CACHE),
        timestamp: new Date().toISOString(),
        endpoints: ["GET /health", "POST /mcp (Bearer auth)"],
      });
    }

    if (path === "/mcp") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
      }
      if (!isAuthorized(request, env)) {
        return jsonResp(
          { error: "Unauthorized", message: "Missing or invalid Authorization: Bearer <MCP_TOKEN>" },
          401
        );
      }
      return handleMcp(request, env, ctx);
    }

    return jsonResp({ error: "Not found" }, 404);
  },
};
