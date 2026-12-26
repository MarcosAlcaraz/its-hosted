/* Settings that make each coding agent start this MCP server. */

export const CLIENTS = ['claude-code', 'codex', 'opencode'] as const;
export type ClientName = (typeof CLIENTS)[number];

export interface Snippet {
  format: 'json' | 'toml';
  /** Where the text goes. */
  file: string;
  text: string;
}

const NAME = 'its-hosted';

/**
 * The settings for a client. `profile` is a checked name, or absent for the default profile. No snippet holds a token:
 * the command reads it from its file.
 */
export function setupSnippet(client: ClientName, profile?: string): Snippet {
  const args = ['mcp', ...(profile === undefined ? [] : ['--profile', profile])];
  switch (client) {
    case 'claude-code':
      return {
        format: 'json',
        file: '.mcp.json in the project folder',
        text: json({ mcpServers: { [NAME]: { type: 'stdio', command: NAME, args } } }),
      };
    case 'codex':
      return {
        format: 'toml',
        file: '~/.codex/config.toml',
        // Codex passes on only some variables. This one leads to the keys of ssh-agent. JSON strings of plain
        // characters are TOML strings too.
        text: [
          `[mcp_servers.${NAME}]`,
          `command = ${JSON.stringify(NAME)}`,
          `args = [${args.map((arg) => JSON.stringify(arg)).join(', ')}]`,
          'env_vars = ["SSH_AUTH_SOCK"]',
          'tool_timeout_sec = 60',
          '',
        ].join('\n'),
      };
    case 'opencode':
      return {
        format: 'json',
        file: 'opencode.json in the project folder',
        text: json({
          $schema: 'https://opencode.ai/config.json',
          mcp: {
            [NAME]: { type: 'local', command: [NAME, ...args], enabled: true, timeout: 60_000 },
          },
        }),
      };
  }
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
