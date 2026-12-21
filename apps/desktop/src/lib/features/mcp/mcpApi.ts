/**
 * Typed backend seam for the MCP settings section.
 *
 * Desktop talks to the Tauri commands registered in `commands/mcp.rs` through
 * the generated bindings; tests inject a fake implementing {@link McpApi}.
 */

import { commands } from '../../ipc/bindings';
import type { McpStatusDto_Serialize, McpTestResultDto_Serialize } from '../../ipc/bindings';

type Envelope<T> =
  | { status: 'ok'; data: T }
  | { status: 'error'; error: { code: string; message: string; detail?: string | null } };

/** Partial config update; omitted fields keep their stored value. */
export interface McpConfigUpdateInput {
  enabled?: boolean;
  port?: number;
  read_only?: boolean;
  require_auth?: boolean;
}

/** The MCP command surface the settings section uses. */
export interface McpApi {
  status(): Promise<McpStatusDto_Serialize>;
  updateConfig(input: McpConfigUpdateInput): Promise<McpStatusDto_Serialize>;
  start(): Promise<McpStatusDto_Serialize>;
  stop(): Promise<McpStatusDto_Serialize>;
  regenerateToken(): Promise<McpStatusDto_Serialize>;
  testConnection(): Promise<McpTestResultDto_Serialize>;
}

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    const detail = envelope.error.detail ? `（${envelope.error.detail}）` : '';
    throw new Error(`${envelope.error.message}${detail}`);
  }
  return envelope.data;
}

/** Human-readable message for anything thrown by an MCP command. */
export function describeMcpError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    const value = error as { message: string; detail?: unknown };
    return value.detail ? `${value.message}（${String(value.detail)}）` : value.message;
  }
  return String(error);
}

/** Build an injectable API over explicit bindings (used by tests). */
export function createMcpApi(bindings = commands): McpApi {
  return {
    status: async () => bindings.mcpServerStatus(),
    updateConfig: async (input) =>
      unwrap(
        await bindings.mcpServerUpdateConfig({
          enabled: input.enabled ?? null,
          port: input.port ?? null,
          read_only: input.read_only ?? null,
          require_auth: input.require_auth ?? null,
        }),
      ),
    start: async () => unwrap(await bindings.mcpServerStart()),
    stop: async () => unwrap(await bindings.mcpServerStop()),
    regenerateToken: async () => unwrap(await bindings.mcpServerRegenerateToken()),
    testConnection: async () => unwrap(await bindings.mcpServerTest()),
  };
}

/** The real backend used by the settings page. */
export const mcpApi: McpApi = createMcpApi();
