import { isClaudeAccountDir } from "../claude-account-store.js";
import { claudeProvider } from "./claude-provider.js";
import { cursorProvider } from "./cursor-provider.js";
import type { AgentProvider, AgentProviderId } from "./types.js";

const PROVIDERS: Record<AgentProviderId, AgentProvider> = {
  cursor: cursorProvider,
  claude: claudeProvider,
};

export function getProvider(id: AgentProviderId): AgentProvider {
  return PROVIDERS[id];
}

/** An account dir with a Claude `account.json` is Claude Code; anything else is Cursor. */
export function providerIdForConfigDir(configDir?: string): AgentProviderId {
  return configDir && isClaudeAccountDir(configDir) ? "claude" : "cursor";
}

export function providerForConfigDir(configDir?: string): AgentProvider {
  return PROVIDERS[providerIdForConfigDir(configDir)];
}
