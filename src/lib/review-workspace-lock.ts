/**
 * Per-workspace guard for reviews. A review with write access is exclusive:
 * it cannot start while another review runs in that workspace, and nothing
 * else (reviews, web chat turns) may start while it runs.
 * In-memory only, so it covers this process.
 */
export class WorkspaceBusyError extends Error {
  readonly code = "workspace_busy";
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceBusyError";
  }
}

const readers = new Map<string, number>();
const writers = new Set<string>();

export function isWorkspaceWriteLocked(workspaceId: string): boolean {
  return writers.has(workspaceId);
}

/** Returns a release function; throws `WorkspaceBusyError` when the workspace is taken. */
export function acquireReviewLock(workspaceId: string, exclusive: boolean): () => void {
  if (writers.has(workspaceId)) {
    throw new WorkspaceBusyError("A review with write access is running in this workspace");
  }
  if (exclusive) {
    if ((readers.get(workspaceId) ?? 0) > 0) {
      throw new WorkspaceBusyError(
        "Another review is running in this workspace; wait for it before a write review",
      );
    }
    writers.add(workspaceId);
  } else {
    readers.set(workspaceId, (readers.get(workspaceId) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (exclusive) {
      writers.delete(workspaceId);
      return;
    }
    const left = (readers.get(workspaceId) ?? 1) - 1;
    if (left > 0) readers.set(workspaceId, left);
    else readers.delete(workspaceId);
  };
}
