/** Background install/deploy state of installed plugins (in memory; a restart redeploys everything). */
export type PluginDeployState = "installing" | "deploying" | "deployed" | "failed";

export type PluginDeployStatus = {
  state: PluginDeployState;
  /** `fetch`: downloading plugin source; `config`: writing MCP/skills config; `setup`: running setup.sh. */
  step?: "fetch" | "config" | "setup";
  /** MCP keys the plugin deploys (`plugin-<name>-<server>`). */
  mcpKeys: string[];
  startedAt: number;
  finishedAt?: number;
  error?: string;
};

const statuses = new Map<string, PluginDeployStatus>();

export function setPluginDeployStatus(id: string, status: PluginDeployStatus): void {
  statuses.set(id, status);
}

export function getPluginDeployStatus(id: string): PluginDeployStatus | undefined {
  return statuses.get(id);
}

export function clearPluginDeployStatus(id: string): void {
  statuses.delete(id);
}

/** Deploy status of the plugin that owns this MCP key. */
export function deployStatusForMcpKey(key: string): PluginDeployStatus | undefined {
  for (const st of statuses.values()) if (st.mcpKeys.includes(key)) return st;
  return undefined;
}

export function listPluginDeployStatuses(): Map<string, PluginDeployStatus> {
  return statuses;
}
