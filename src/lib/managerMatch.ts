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
  // No roster uploaded yet (or it failed to load): nothing to validate against,
  // so don't flag every hire.
  if (roster.length === 0) return [];
  const candidates: MatchCandidate[] = roster.map((m, index) => ({ index, fullName: m.displayName }));
  const unmatched: UnmatchedManager[] = [];
  for (const hire of hires) {
    const text = hire.hiringManager?.trim();
    if (!text) continue;
    if (!matchName(text, candidates)) {
      unmatched.push({ hireId: hire.id, hireName: hire.fullName, hiringManager: text });
    }
  }
  return unmatched;
}
