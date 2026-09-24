import type { HireRecord, ManagerRecord } from '../../shared/onboarding-types';
import { matchName, type MatchCandidate } from '../../shared/nameMatch';

export interface UnmatchedManager {
  hireId: number;
  hireName: string;
  hiringManager: string;
}

/**
 * Returns every hire whose Hiring Manager text doesn't match anyone in the
 * currently-loaded manager roster — a data-quality warning, not a blocker.
 * Computed fresh from whatever roster is passed in, so fixing a typo in a
 * re-uploaded roster clears the warning immediately without reprocessing
 * the master file.
 */
export function findUnmatchedManagers(hires: HireRecord[], roster: ManagerRecord[]): UnmatchedManager[] {
  const candidates: MatchCandidate[] = roster.map((m, index) => ({ index, fullName: m.displayName }));
  const unmatched: UnmatchedManager[] = [];
  for (const hire of hires) {
    if (!hire.hiringManager) continue;
    if (!matchName(hire.hiringManager, candidates)) {
      unmatched.push({ hireId: hire.id, hireName: hire.fullName, hiringManager: hire.hiringManager });
    }
  }
  return unmatched;
}
