/** Test-only JSON-RPC client for the MCP boundary: the same request shape an AI app sends. */
import { handleMemoryMcp } from '../../src/memory/mcp.mjs';

export const offlineSearch = { embedding: { fingerprint: 'offline', async embed() { throw new Error('offline'); } }, vectors: {}, defaultSearchMode: 'hybrid' };

export function mcpClient(ctx) {
  let id = 0;
  async function rpc(method, params) {
    const response = await handleMemoryMcp(new Request('https://memory.example/memory/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
    }), { reviewUrl: 'https://memory.example/review', ...offlineSearch, ...ctx });
    return response.json();
  }
  /** Tool errors come back as { error, hint }, exactly as the client would see them. */
  async function call(name, args) {
    const { result } = await rpc('tools/call', { name, arguments: args });
    return result.isError ? { error: result.structuredContent.error, hint: result.structuredContent.hint } : result.structuredContent;
  }
  return { rpc, call };
}
