import type { McpServerConfig } from './mcp';

export interface BootstrapOptions {
  mcpServers: McpServerConfig[]
}

export interface BootstrapResult {
  resumed: boolean;
  restoredSessionId?: string;
}

export interface Agent {
  bootstrap: (options: BootstrapOptions) => Promise<BootstrapResult>;
  run: (prompt: string, options?: BootstrapResult) => Promise<void>;
  teardown: () => Promise<void>;
}
