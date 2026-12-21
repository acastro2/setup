export type Direction = 'push' | 'pull';

export type SyncFacts = {
  localMd5: string | null;
  remoteEtag: string | null;
  stateEtag: string | null;
  stateMd5: string | null;
};

export type Action = 'upload' | 'download' | 'adopt' | 'conflict' | 'skip';

// One pure function holds the no-overwrite conflict rules for push and pull.
export function decide(direction: Direction, facts: SyncFacts): Action {
  const { localMd5, remoteEtag, stateEtag, stateMd5 } = facts;

  if (direction === 'push') {
    if (remoteEtag !== null && stateEtag !== null && remoteEtag !== stateEtag) {
      return remoteEtag === localMd5 ? 'adopt' : 'conflict';
    }
    if (stateEtag === null && remoteEtag !== null) {
      return remoteEtag === localMd5 ? 'adopt' : 'conflict';
    }
    if (stateEtag === null || localMd5 !== stateMd5) return 'upload';
    return 'skip';
  }

  if (localMd5 === null) return 'download';
  if (stateEtag !== null) {
    const localChanged = localMd5 !== stateMd5;
    const remoteChanged = remoteEtag !== stateEtag;
    if (localChanged && remoteChanged) return 'conflict';
    if (!localChanged && remoteChanged) return 'download';
    return 'skip';
  }
  return localMd5 === remoteEtag ? 'adopt' : 'conflict';
}
