import { describe, expect, it } from 'vitest';
import type { HireRecord, ManagerRecord } from '../../shared/onboarding-types';
import { findUnmatchedManagers } from '../../src/lib/managerMatch';

const hire = (over: Partial<HireRecord> = {}): HireRecord => ({
  id: 1, eeNumber: '100', fullName: 'Jane Cooper', department: 'Services', role: 'Services Consultant',
  hiringManager: 'Maria Rivera', managerSlug: 'maria-rivera', country: 'Mexico',
  hireDate: '2026-09-01', jsDate: '2026-09-01', completions: [], ...over,
});

const manager = (over: Partial<ManagerRecord> = {}): ManagerRecord => ({
  id: 1, email: 'maria.rivera@dayforce.com', firstName: 'Maria', lastName: 'Rivera',
  displayName: 'Maria Rivera', department: 'Implementation', ...over,
});

describe('findUnmatchedManagers', () => {
  it("returns nothing when every hire's manager matches the roster", () => {
    expect(findUnmatchedManagers([hire()], [manager()])).toEqual([]);
  });

  it("flags a hire whose Hiring Manager text matches nobody in the roster", () => {
    const result = findUnmatchedManagers(
      [hire({ id: 2, fullName: 'Kevin Adebayo', hiringManager: 'Kevin Tan' })],
      [manager()],
    );
    expect(result).toEqual([{ hireId: 2, hireName: 'Kevin Adebayo', hiringManager: 'Kevin Tan' }]);
  });

  it('matches via the same token/nickname fallback as matchName', () => {
    const result = findUnmatchedManagers(
      [hire({ hiringManager: 'Divs Gupta' })],
      [manager({ id: 2, email: 'divya.gupta@dayforce.com', firstName: 'Divya', lastName: 'Gupta', displayName: 'Divya Gupta', department: 'Development' })],
    );
    expect(result).toEqual([]);
  });

  it('skips hires with no hiring manager text at all', () => {
    expect(findUnmatchedManagers([hire({ hiringManager: null })], [])).toEqual([]);
  });

  it('flags nothing when the roster is empty (nothing to validate against)', () => {
    expect(findUnmatchedManagers([hire()], [])).toEqual([]);
  });

  it('skips hires whose hiring manager text is only whitespace', () => {
    expect(findUnmatchedManagers([hire({ hiringManager: '   ' })], [manager()])).toEqual([]);
  });

  it('flags every unmatched hire, leaving matched ones out, in input order', () => {
    const result = findUnmatchedManagers(
      [
        hire({ id: 1, fullName: 'Jane Cooper', hiringManager: 'Maria Rivera' }),
        hire({ id: 2, fullName: 'Kevin Adebayo', hiringManager: 'Kevin Tan' }),
        hire({ id: 3, fullName: 'Sam Osei', hiringManager: 'Nobody Unknown' }),
      ],
      [manager()],
    );
    expect(result).toEqual([
      { hireId: 2, hireName: 'Kevin Adebayo', hiringManager: 'Kevin Tan' },
      { hireId: 3, hireName: 'Sam Osei', hiringManager: 'Nobody Unknown' },
    ]);
  });
});
