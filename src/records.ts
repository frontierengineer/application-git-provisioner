// A worktree a session holds, recorded when the session takes it and removed
// when it releases it, so the review methods and views know where it is.
export interface HeldWorktree {
  sessionId: string;
  workName: string;
  branch: string;
  workerId: string;
  slotDirectory: string;
  repository: string;
  workspaceId: string;
  takenAt: number;
}

export function heldKey(sessionId: string): string {
  return `held/${keyPart(sessionId)}`;
}

// How the last commit in a worktree ended, kept so a view that lost the
// commit's publication still reads its outcome.
export type CommitOutcome =
  | { state: 'committing'; at: number }
  | { state: 'committed'; at: number; commit: string; files: number }
  | { state: 'failed'; at: number; message: string };

function keyPart(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, (character) => `_${character.charCodeAt(0).toString(16)}`);
}

export function commitKey(sessionId: string): string {
  return `commits/${keyPart(sessionId)}`;
}
