# Manager Roster Validation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a standalone Manager Roster upload to the New Hire Onboarding Tracker so each hire's free-text `Hiring Manager` field can be validated against a canonical list of real managers (email, name, department), surfacing a live, persistent warning for any hire whose manager text doesn't match anyone on file — without blocking uploads or changing the existing `manager_slug` link scheme.

**Architecture:** Extends the existing single Cloudflare Worker (Hono API + React/Vite/TS static assets) and D1 database — no new services, no new routes outside `/api/onboarding/*`. The roster is a point-in-time snapshot: each upload fully replaces the table. Matching a hire's `hiringManager` text against the roster is a validation signal, not a structural relationship, so it is computed **client-side at read time** (mirroring how `resolveWeek2PlanTitle` already derives Week 2 status from freshly-fetched role-mapping rules) rather than persisted at upload time — fixing a typo in a re-uploaded roster instantly clears the warning with no reprocessing step. The existing name-matching primitives in `worker/onboarding/nameMatch.ts` move to `shared/nameMatch.ts` so both the worker (unchanged completion-report matching) and the frontend (new manager matching) can use them.

**Tech Stack:** Hono (Worker routes), Cloudflare D1 (SQLite), React + TypeScript + Tailwind (frontend), SheetJS (`xlsx`) for parsing, Vitest + better-sqlite3 for tests — same as the rest of this feature.

**Reference spec:** `docs/superpowers/specs/2026-09-24-manager-roster-validation-design.md`
**Parent feature spec:** `docs/superpowers/specs/2026-09-13-new-hire-onboarding-tracker-design.md`
**Parent feature plan (for established conventions):** `docs/superpowers/plans/2026-09-13-new-hire-onboarding-tracker.md`

---

## Before you start

Read these existing files — every new file in this plan follows their conventions exactly:
- `shared/onboarding-types.ts` — where to add the new types
- `worker/onboarding/nameMatch.ts` — the matcher being relocated and extended
- `src/excel/parseCompletionReport.ts`, `src/excel/shared.ts` — Excel parsing conventions (header-row detection, `isBlankRow`, `str`, `normalize`)
- `src/lib/roleMapping.ts` — the client-side "derive a match from freshly-fetched data" pattern this feature mirrors
- `worker/onboarding/db.ts`, `worker/onboarding/routes.ts` — SQL/param-builder/row-mapper conventions and Hono route conventions
- `src/onboarding-api.ts`, `src/components/onboarding/MappingAdmin.tsx`, `src/components/onboarding/OnboardingUploadModal.tsx`, `src/components/onboarding/OnboardingPage.tsx` — frontend API wrapper, standalone-admin-panel pattern, upload-with-preview pattern, and page composition

All new shared logic files use **relative imports** (no path aliases are configured in this project).

---

## Group A: Pure logic (TDD, no DB, no UI)

### Task 1: Manager roster types

**Files:**
- Modify: `shared/onboarding-types.ts`

No tests in this task — these are type declarations with no behavior (same convention as the parent plan's Task 1).

- [ ] **Step 1: Append the new types**

Add to the end of `shared/onboarding-types.ts`:

```ts
export interface ManagerRosterRowInput {
  email: string;
  firstName: string;
  lastName: string;
  displayName: string;
  department: string | null;
}

export interface ManagerRosterParseResult {
  rows: ManagerRosterRowInput[];
  skipped: ParseWarning[];
}

export interface ManagerRecord {
  id: number;
  email: string;
  firstName: string;
  lastName: string;
  displayName: string;
  department: string | null;
}

export interface ManagerRosterResponse {
  managers: ManagerRecord[];
  lastUploadedAt: string | null;
}

export interface ManagerRosterUploadResponse {
  processed: number;
}
```

- [ ] **Step 2: Typecheck**

Run: `npx tsc -p tsconfig.app.json --noEmit`
Expected: no errors (pure additive types)

- [ ] **Step 3: Commit**

```bash
git add shared/onboarding-types.ts
git commit -m "feat(onboarding): add manager roster types"
```

---

### Task 2: Relocate name matching to `shared/`

Pure move, no behavior change — done first so Task 3 can add the new matcher in its permanent home. `worker/onboarding/nameMatch.ts` currently holds `stripDiacritics`, `normalizeName`, `matchPerson`, and their supporting types; it needs to be reachable from both the worker (unchanged completion-report matching) and the frontend (new manager matching in Task 5).

**Files:**
- Create: `shared/nameMatch.ts`
- Delete: `worker/onboarding/nameMatch.ts`
- Modify: `worker/onboarding/routes.ts:20`
- Modify: `worker/onboarding/db.ts:2`
- Modify: `tests/onboarding/nameMatch.test.ts:2`
- Modify: `tsconfig.app.json:14`

- [ ] **Step 1: Create `shared/nameMatch.ts` with the exact current content of `worker/onboarding/nameMatch.ts`**

```ts
// shared/nameMatch.ts
const COMBINING_MARK_START = 0x0300;
const COMBINING_MARK_END = 0x036f;

/** Strips combining diacritical marks left behind by NFD normalization (e.g. accents). */
export function stripDiacritics(s: string): string {
  return [...s.normalize('NFD')]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < COMBINING_MARK_START || code > COMBINING_MARK_END;
    })
    .join('');
}

export function normalizeName(s: string): string {
  return stripDiacritics(s)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Preferred-name → legal-first-name aliases seen in real data. Extend as new cases appear. */
const NICKNAMES: Record<string, string> = {
  divs: 'divya',
};

function canonicalFirstName(name: string): string {
  return NICKNAMES[name] ?? name;
}

export interface MatchCandidate {
  index: number;
  fullName: string;
}

export type MatchConfidence = 'exact' | 'token';

export interface MatchOutcome {
  index: number;
  confidence: MatchConfidence;
}

interface NormalizedCandidate {
  normalized: string;
  tokens: string[];
  firstCanonical: string;
}

const normalizedCache = new WeakMap<MatchCandidate[], NormalizedCandidate[]>();

/** Computes (and caches, keyed by the candidates array's identity) per-candidate normalized name data. */
function getNormalizedCandidates(candidates: MatchCandidate[]): NormalizedCandidate[] {
  const cached = normalizedCache.get(candidates);
  if (cached && cached.length === candidates.length) return cached;

  const computed = candidates.map((c) => {
    const normalized = normalizeName(c.fullName);
    const tokens = normalized.split(' ').filter(Boolean);
    const firstCanonical = canonicalFirstName(tokens[0] ?? '');
    return { normalized, tokens, firstCanonical };
  });
  normalizedCache.set(candidates, computed);
  return computed;
}

/**
 * Matches a (preferredName, lastName) pair from the completion report against
 * master-file hire candidates. Tier 1: exact normalized full-name match.
 * Tier 2: all normalized last-name tokens appear in the candidate's name, and
 * the first-name tokens match exactly or via the nickname table. First match
 * wins in each tier — good enough for this proof-of-concept phase.
 *
 * Candidate-side normalization is cached by array identity (`routes.ts` calls
 * this once per upload row against the same candidates array), since a fresh
 * `normalizeName` per candidate per row is O(rows × hires).
 */
export function matchPerson(
  preferredName: string,
  lastName: string,
  candidates: MatchCandidate[],
): MatchOutcome | null {
  const normalizedCandidates = getNormalizedCandidates(candidates);

  const fullNormalized = normalizeName(`${preferredName} ${lastName}`);
  for (let i = 0; i < candidates.length; i++) {
    if (normalizedCandidates[i].normalized === fullNormalized) {
      return { index: candidates[i].index, confidence: 'exact' };
    }
  }

  const lastTokens = normalizeName(lastName).split(' ').filter(Boolean);
  const firstCanonical = canonicalFirstName(normalizeName(preferredName));
  if (lastTokens.length === 0) return null;

  for (let i = 0; i < candidates.length; i++) {
    const candTokens = normalizedCandidates[i].tokens;
    if (candTokens.length === 0) continue;
    const candFirstCanonical = normalizedCandidates[i].firstCanonical;
    const hasAllLastTokens = lastTokens.every((t) => candTokens.includes(t));
    if (hasAllLastTokens && candFirstCanonical === firstCanonical) {
      return { index: candidates[i].index, confidence: 'token' };
    }
  }

  return null;
}
```

- [ ] **Step 2: Update `worker/onboarding/routes.ts` to import from the new location**

In `worker/onboarding/routes.ts:20`, change:

```ts
import { matchPerson, type MatchCandidate } from './nameMatch';
```

to:

```ts
import { matchPerson, type MatchCandidate } from '../../shared/nameMatch';
```

- [ ] **Step 3: Update `worker/onboarding/db.ts` to import from the new location**

In `worker/onboarding/db.ts:2`, change:

```ts
import { stripDiacritics } from './nameMatch';
```

to:

```ts
import { stripDiacritics } from '../../shared/nameMatch';
```

- [ ] **Step 4: Delete the old file**

```bash
rm worker/onboarding/nameMatch.ts
```

- [ ] **Step 5: Update `tsconfig.app.json`'s include list**

In `tsconfig.app.json:14`, remove the now-nonexistent explicit entry (the file's new home under `shared` is already covered by the existing `"shared"` entry):

```diff
-  "include": ["src", "shared", "tests", "scripts", "worker/db.ts", "worker/onboarding/nameMatch.ts", "worker/onboarding/db.ts"]
+  "include": ["src", "shared", "tests", "scripts", "worker/db.ts", "worker/onboarding/db.ts"]
```

- [ ] **Step 6: Update the test's import path**

In `tests/onboarding/nameMatch.test.ts:2`, change:

```ts
import { matchPerson, normalizeName } from '../../worker/onboarding/nameMatch';
```

to:

```ts
import { matchPerson, normalizeName } from '../../shared/nameMatch';
```

- [ ] **Step 7: Run to verify the move didn't break anything**

Run: `npx vitest run tests/onboarding/nameMatch.test.ts`
Expected: PASS (same 5 tests as before, now resolving from `shared/nameMatch.ts`)

Run: `npm test`
Expected: all existing tests still pass (routes.ts and db.ts now import the relocated module)

Run: `npx tsc -p tsconfig.worker.json --noEmit`
Expected: no errors

- [ ] **Step 8: Commit**

```bash
git add shared/nameMatch.ts tests/onboarding/nameMatch.test.ts worker/onboarding/routes.ts worker/onboarding/db.ts tsconfig.app.json
git commit -m "refactor(onboarding): relocate name matching to shared/ for reuse by manager-roster matching"
```

Note: `git add` will also stage the deletion of `worker/onboarding/nameMatch.ts` since it's tracked and now removed from the working tree.

---

### Task 3: `matchName` — full-name-string matching for the manager roster

The master file's `Hiring Manager` field is one combined string (e.g. "Maria Rivera"), unlike the completion report's separate preferred/last name columns that `matchPerson` expects. This adds a sibling matcher that applies the same two-tier philosophy (exact normalized match, then token match with nickname canonicalization on the first token) to a single query string against a list of candidate full names.

**Files:**
- Modify: `shared/nameMatch.ts`
- Modify: `tests/onboarding/nameMatch.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `tests/onboarding/nameMatch.test.ts`:

```ts
describe('matchName', () => {
  const candidates = [
    { index: 0, fullName: 'Maria Rivera' },
    { index: 1, fullName: 'Kevin Tan' },
    { index: 2, fullName: 'Divya Gupta' },
  ];

  it('matches an exact normalized full name', () => {
    expect(matchName('Maria Rivera', candidates)).toEqual({ index: 0, confidence: 'exact' });
  });

  it('matches despite accents, case, and extra whitespace (normalizeName handles it at tier 1)', () => {
    expect(matchName('  MARÍA   rivera ', candidates)).toEqual({ index: 0, confidence: 'exact' });
  });

  it('matches via the token/nickname fallback for a shortened first name', () => {
    expect(matchName('Divs Gupta', candidates)).toEqual({ index: 2, confidence: 'token' });
  });

  it('returns null for a single-word query (nothing to use as a last-name token)', () => {
    expect(matchName('Maria', candidates)).toBeNull();
  });

  it('returns null when nothing matches', () => {
    expect(matchName('Nobody Unknown', candidates)).toBeNull();
  });
});
```

Update the import at the top of the same file to also pull in `matchName`:

```ts
import { matchName, matchPerson, normalizeName } from '../../shared/nameMatch';
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/onboarding/nameMatch.test.ts`
Expected: FAIL — `matchName is not a function` (or a TS error that `matchName` has no exported member, depending on how vitest reports it)

- [ ] **Step 3: Implement**

Append to `shared/nameMatch.ts`:

```ts
/**
 * Matches one already-combined name string (e.g. the master file's free-text
 * `Hiring Manager` field) against a list of candidate full names (e.g. the
 * manager roster's display names). Unlike `matchPerson`, neither side is
 * pre-split into first/last — so tier 2 treats the query's first token as
 * the first name and every remaining token as the surname to look for.
 */
export function matchName(query: string, candidates: MatchCandidate[]): MatchOutcome | null {
  const normalizedCandidates = getNormalizedCandidates(candidates);
  const normalizedQuery = normalizeName(query);
  if (!normalizedQuery) return null;

  for (let i = 0; i < candidates.length; i++) {
    if (normalizedCandidates[i].normalized === normalizedQuery) {
      return { index: candidates[i].index, confidence: 'exact' };
    }
  }

  const queryTokens = normalizedQuery.split(' ').filter(Boolean);
  if (queryTokens.length < 2) return null;
  const queryFirstCanonical = canonicalFirstName(queryTokens[0]);
  const queryLastTokens = queryTokens.slice(1);

  for (let i = 0; i < candidates.length; i++) {
    const candTokens = normalizedCandidates[i].tokens;
    if (candTokens.length === 0) continue;
    const candFirstCanonical = normalizedCandidates[i].firstCanonical;
    const hasAllLastTokens = queryLastTokens.every((t) => candTokens.includes(t));
    if (hasAllLastTokens && candFirstCanonical === queryFirstCanonical) {
      return { index: candidates[i].index, confidence: 'token' };
    }
  }

  return null;
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/onboarding/nameMatch.test.ts`
Expected: PASS (10 tests: the original 5 `matchPerson`/`normalizeName` tests + 5 new `matchName` tests)

- [ ] **Step 5: Commit**

```bash
git add shared/nameMatch.ts tests/onboarding/nameMatch.test.ts
git commit -m "feat(onboarding): add matchName for matching a combined name string against candidates"
```

---

### Task 4: Manager roster Excel parser

Parses the Manager Report export (Email, First Name, Last Name, Employee Display Name, Department Name columns). Mirrors `parseCompletionReport.ts`'s header-detection approach (search the first 10 rows for a known column, since this is the same Dayforce export family and may carry a metadata row above the real header).

**Files:**
- Create: `src/excel/parseManagerRoster.ts`
- Test: `tests/onboarding/parseManagerRoster.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// tests/onboarding/parseManagerRoster.test.ts
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { MissingColumnsError, parseManagerRoster } from '../../src/excel/parseManagerRoster';

const HEADERS = ['Email', 'First Name', 'Last Name', 'Employee Display Name', 'Department Name'];

function workbook(rows: unknown[][]): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ...rows]), 'Sheet1');
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

const managerRow = (over: Partial<Record<number, unknown>> = {}): unknown[] => {
  const base = ['Maria.Rivera@dayforce.com', 'Maria', 'Rivera', 'Maria Rivera', 'Implementation'];
  return base.map((v, i) => (i in over ? over[i] : v));
};

describe('parseManagerRoster', () => {
  it('parses a manager row into a ManagerRosterRowInput', () => {
    const result = parseManagerRoster(workbook([managerRow()]));
    expect(result.rows).toEqual([
      { email: 'Maria.Rivera@dayforce.com', firstName: 'Maria', lastName: 'Rivera', displayName: 'Maria Rivera', department: 'Implementation' },
    ]);
    expect(result.skipped).toEqual([]);
  });

  it('treats a blank Department Name as null', () => {
    const result = parseManagerRoster(workbook([managerRow({ 4: '' })]));
    expect(result.rows[0].department).toBeNull();
  });

  it('skips rows missing Email or Employee Display Name', () => {
    const result = parseManagerRoster(workbook([managerRow({ 0: '' }), managerRow({ 3: '' })]));
    expect(result.rows).toHaveLength(0);
    expect(result.skipped).toEqual([
      { row: 2, message: 'Missing Email or Employee Display Name' },
      { row: 3, message: 'Missing Email or Employee Display Name' },
    ]);
  });

  it('finds the header row even with a metadata block above it', () => {
    const wb = XLSX.utils.book_new();
    const extraMetadata = [['line 1'], ['line 2']];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([...extraMetadata, HEADERS, managerRow()]), 'Sheet1');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    expect(parseManagerRoster(buf).rows).toHaveLength(1);
  });

  it('throws when the header row cannot be found', () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['no headers here'], ['still nothing']]), 'Sheet1');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    expect(() => parseManagerRoster(buf)).toThrowError('Could not find the header row');
  });

  it('throws MissingColumnsError when a required column is absent', () => {
    const headers = HEADERS.filter((h) => h !== 'Employee Display Name');
    const row = managerRow().filter((_, i) => i !== 3);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, row]), 'Sheet1');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    expect(() => parseManagerRoster(buf)).toThrowError(MissingColumnsError);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/onboarding/parseManagerRoster.test.ts`
Expected: FAIL — `Cannot find module '../../src/excel/parseManagerRoster'`

- [ ] **Step 3: Implement**

```ts
// src/excel/parseManagerRoster.ts
import * as XLSX from 'xlsx';
import type { ManagerRosterParseResult, ManagerRosterRowInput, ParseWarning } from '../../shared/onboarding-types';
import { isBlankRow, MissingColumnsError, normalize, str } from './shared';

export { MissingColumnsError };

type Field = 'email' | 'firstName' | 'lastName' | 'displayName' | 'department';

const HEADER_MAP: Record<string, Field> = {
  'email': 'email',
  'first name': 'firstName',
  'last name': 'lastName',
  'employee display name': 'displayName',
  'department name': 'department',
};

const DISPLAY_NAMES: Record<string, string> = {
  'email': 'Email',
  'first name': 'First Name',
  'last name': 'Last Name',
  'employee display name': 'Employee Display Name',
  'department name': 'Department Name',
};

function findHeaderRowIndex(grid: unknown[][]): number {
  const limit = Math.min(grid.length, 10);
  for (let i = 0; i < limit; i++) {
    const row = grid[i] ?? [];
    if (row.some((cell) => normalize(str(cell)) === 'email')) return i;
  }
  return -1;
}

export function parseManagerRoster(data: ArrayBuffer | Uint8Array): ManagerRosterParseResult {
  const wb = XLSX.read(data, { type: 'array', cellDates: true });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) throw new Error('Workbook has no sheets');
  const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], { header: 1, blankrows: true, defval: null });

  const headerIdx = findHeaderRowIndex(grid);
  if (headerIdx === -1) {
    throw new Error('Could not find the header row (expected an "Email" column within the first 10 rows)');
  }
  const headerRow = grid[headerIdx];
  const dataRows = grid.slice(headerIdx + 1);

  const colByField = new Map<Field, number>();
  headerRow.forEach((cell, idx) => {
    const field = HEADER_MAP[normalize(str(cell))];
    if (field && !colByField.has(field)) colByField.set(field, idx);
  });
  const missing = Object.entries(HEADER_MAP)
    .filter(([, field]) => !colByField.has(field))
    .map(([norm]) => DISPLAY_NAMES[norm]);
  if (missing.length > 0) throw new MissingColumnsError(missing);
  const get = (row: unknown[], field: Field) => row[colByField.get(field)!];

  const skipped: ParseWarning[] = [];
  const rows: ManagerRosterRowInput[] = [];

  dataRows.forEach((row, i) => {
    const excelRow = headerIdx + 2 + i;
    if (isBlankRow(row)) return;

    const email = str(get(row, 'email'));
    const displayName = str(get(row, 'displayName'));
    if (!email || !displayName) {
      skipped.push({ row: excelRow, message: 'Missing Email or Employee Display Name' });
      return;
    }

    rows.push({
      email,
      firstName: str(get(row, 'firstName')),
      lastName: str(get(row, 'lastName')),
      displayName,
      department: str(get(row, 'department')) || null,
    });
  });

  return { rows, skipped };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/onboarding/parseManagerRoster.test.ts`
Expected: PASS (6 tests)

- [ ] **Step 5: Commit**

```bash
git add src/excel/parseManagerRoster.ts tests/onboarding/parseManagerRoster.test.ts
git commit -m "feat(onboarding): add manager roster Excel parser"
```

---

### Task 5: Client-side manager-match lib

The pure function `OnboardingPage` will call after fetching hires + the manager roster, to decide which hires to flag. Mirrors `resolveWeek2PlanTitle` in `src/lib/roleMapping.ts`: a small pure function operating on already-fetched data, no side effects, no persistence.

**Files:**
- Create: `src/lib/managerMatch.ts`
- Test: `tests/onboarding/managerMatch.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// tests/onboarding/managerMatch.test.ts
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

  it('returns everyone unmatched when the roster is empty', () => {
    expect(findUnmatchedManagers([hire()], [])).toEqual([
      { hireId: 1, hireName: 'Jane Cooper', hiringManager: 'Maria Rivera' },
    ]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/onboarding/managerMatch.test.ts`
Expected: FAIL — `Cannot find module '../../src/lib/managerMatch'`

- [ ] **Step 3: Implement**

```ts
// src/lib/managerMatch.ts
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
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/onboarding/managerMatch.test.ts`
Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add src/lib/managerMatch.ts tests/onboarding/managerMatch.test.ts
git commit -m "feat(onboarding): add findUnmatchedManagers client-side matching lib"
```

---

## Group B: Database and Worker API

### Task 6: Database migration

**Files:**
- Create: `migrations/0004_manager_roster.sql`

- [ ] **Step 1: Write the migration**

```sql
-- migrations/0004_manager_roster.sql
-- Canonical manager roster, uploaded standalone and infrequently. Each upload
-- fully replaces this table's contents (delete-all + reinsert) — it represents
-- "who is a manager right now," not a log to merge into, so no UNIQUE
-- constraint on email is needed to protect an upsert-by-email path that
-- doesn't exist.
CREATE TABLE manager_roster (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  department TEXT
);
```

- [ ] **Step 2: Apply it locally**

Run: `npm run db:migrate:local`
Expected: output lists `0004_manager_roster.sql` applied with a ✅ status

- [ ] **Step 3: Commit**

```bash
git add migrations/0004_manager_roster.sql
git commit -m "feat(onboarding): add manager_roster table migration"
```

---

### Task 7: Worker DB helpers

Adds the insert statement, param builder, and row mapper for `manager_roster`, following the exact pattern of the existing helpers in the same file (`UPSERT_HIRE_SQL`/`hireUpsertParams`/`rowToHire`, etc.). Unlike the other tables, there's no upsert — every upload does a full delete-all + reinsert (Task 8 handles the delete; this task's insert statement is a plain `INSERT`).

**Files:**
- Modify: `worker/onboarding/db.ts`
- Modify: `tests/onboarding/db.test.ts`

- [ ] **Step 1: Write the failing test**

In `tests/onboarding/db.test.ts`, update the migration constant to include the new migration:

```ts
const migration = readFileSync('migrations/0002_onboarding.sql', 'utf8')
  + readFileSync('migrations/0003_plan_completion_courses.sql', 'utf8')
  + readFileSync('migrations/0004_manager_roster.sql', 'utf8');
```

`tests/onboarding/db.test.ts` currently has two separate `import type { ... } from '../../shared/onboarding-types'` statements (one for `NewHireInput` near the top, one for `CourseCompletionRecord` further down, added in an earlier pass). Replace **both** of them, plus the existing `'../../worker/onboarding/db'` import, with this single consolidated block in their place:

```ts
import type { CourseCompletionRecord, ManagerRosterRowInput, NewHireInput } from '../../shared/onboarding-types';
import {
  assembleHires,
  completionUpsertParams,
  hireUpsertParams,
  INSERT_MANAGER_SQL,
  managerInsertParams,
  planDefParams,
  rowToManager,
  slugify,
  UPSERT_COMPLETION_SQL,
  UPSERT_HIRE_SQL,
  UPSERT_PLAN_DEF_SQL,
} from '../../worker/onboarding/db';
```

Append a new `describe` block at the end of the file:

```ts
describe('manager_roster replace', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(migration);
  });

  const manager = (over: Partial<ManagerRosterRowInput> = {}): ManagerRosterRowInput => ({
    email: 'maria.rivera@dayforce.com', firstName: 'Maria', lastName: 'Rivera',
    displayName: 'Maria Rivera', department: 'Implementation', ...over,
  });

  it('inserts rows and maps them back with rowToManager', () => {
    db.prepare(INSERT_MANAGER_SQL).run(...(managerInsertParams(manager()) as never[]));
    const stored = db.prepare('SELECT * FROM manager_roster').all() as Record<string, unknown>[];
    expect(stored).toHaveLength(1);
    expect(rowToManager(stored[0])).toEqual({
      id: stored[0].id,
      email: 'maria.rivera@dayforce.com', firstName: 'Maria', lastName: 'Rivera',
      displayName: 'Maria Rivera', department: 'Implementation',
    });
  });

  it('a full replace (delete-all + reinsert) leaves only the new rows', () => {
    db.prepare(INSERT_MANAGER_SQL).run(...(managerInsertParams(manager()) as never[]));
    db.prepare(INSERT_MANAGER_SQL).run(...(managerInsertParams(manager({ email: 'kevin.tan@dayforce.com', firstName: 'Kevin', lastName: 'Tan', displayName: 'Kevin Tan' })) as never[]));
    expect(db.prepare('SELECT COUNT(*) AS n FROM manager_roster').get()).toEqual({ n: 2 });

    db.prepare('DELETE FROM manager_roster').run();
    db.prepare(INSERT_MANAGER_SQL).run(...(managerInsertParams(manager({ email: 'new.person@dayforce.com', firstName: 'New', lastName: 'Person', displayName: 'New Person' })) as never[]));

    const stored = db.prepare('SELECT display_name FROM manager_roster').all() as { display_name: string }[];
    expect(stored).toEqual([{ display_name: 'New Person' }]);
  });

  it('treats a null department as null on read', () => {
    db.prepare(INSERT_MANAGER_SQL).run(...(managerInsertParams(manager({ department: null })) as never[]));
    const stored = db.prepare('SELECT * FROM manager_roster').all() as Record<string, unknown>[];
    expect(rowToManager(stored[0]).department).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/onboarding/db.test.ts`
Expected: FAIL — `INSERT_MANAGER_SQL` (and friends) are not exported from `worker/onboarding/db`

- [ ] **Step 3: Implement**

In `worker/onboarding/db.ts`, update the top import to add `ManagerRecord` and `ManagerRosterRowInput`:

```ts
import type { CourseCompletionRecord, HireRecord, LearningPlanDefInput, ManagerRecord, ManagerRosterRowInput, NewHireInput, PlanCompletionRecord, RolePlanMappingRule } from '../../shared/onboarding-types';
```

Append to the end of `worker/onboarding/db.ts`:

```ts
export const INSERT_MANAGER_SQL = `
INSERT INTO manager_roster (email, first_name, last_name, display_name, department)
VALUES (?, ?, ?, ?, ?)
`;

export function managerInsertParams(m: ManagerRosterRowInput): (string | null)[] {
  return [m.email, m.firstName, m.lastName, m.displayName, m.department];
}

export function rowToManager(row: Record<string, unknown>): ManagerRecord {
  return {
    id: row.id as number,
    email: row.email as string,
    firstName: row.first_name as string,
    lastName: row.last_name as string,
    displayName: row.display_name as string,
    department: row.department as string | null,
  };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run tests/onboarding/db.test.ts`
Expected: PASS (all existing db.test.ts tests + 3 new ones)

- [ ] **Step 5: Commit**

```bash
git add worker/onboarding/db.ts tests/onboarding/db.test.ts
git commit -m "feat(onboarding): add manager_roster DB helpers (insert, replace, row mapper)"
```

---

### Task 8: Worker routes — manager roster upload + GET managers

No route-level tests, consistent with this feature's existing pattern (the master-file and completion-report upload routes also have no route-level tests; their underlying parsing/matching/DB logic is unit-tested instead). Verified manually in Task 13.

**Files:**
- Modify: `worker/onboarding/routes.ts`

- [ ] **Step 1: Add the imports**

In `worker/onboarding/routes.ts`, update the type import block:

```ts
import type {
  CompletionRowInput,
  CompletionUploadResponse,
  ManagerRosterResponse,
  ManagerRosterRowInput,
  ManagerRosterUploadResponse,
  MasterParseResult,
  MasterUploadResponse,
  RolePlanMappingInput,
} from '../../shared/onboarding-types';
```

And update the `./db` import block to add the new helpers:

```ts
import {
  assembleHires,
  completionUpsertParams,
  hireUpsertParams,
  INSERT_MANAGER_SQL,
  managerInsertParams,
  planDefParams,
  rowToManager,
  rowToMappingRule,
  UPSERT_COMPLETION_SQL,
  UPSERT_HIRE_SQL,
  UPSERT_PLAN_DEF_SQL,
} from './db';
```

- [ ] **Step 2: Add the upload route**

Insert this route into `worker/onboarding/routes.ts`, right after the existing `/api/onboarding/uploads/completion-report` handler (before `app.get('/api/onboarding/hires', ...)`):

```ts
app.post('/api/onboarding/uploads/manager-roster', async (c) => {
  const body = await c.req.json<{ filename?: string; rows?: ManagerRosterRowInput[] }>().catch(() => null);
  if (!body || !Array.isArray(body.rows)) {
    return c.json({ error: 'Body must include a rows[] array' }, 400);
  }
  if (body.rows.length > 5000) {
    return c.json({ error: 'Too many rows in one upload (max 5000)' }, 400);
  }
  for (const r of body.rows) {
    if (typeof r.email !== 'string' || !r.email || typeof r.displayName !== 'string' || !r.displayName) {
      return c.json({ error: 'Every row needs an email and a displayName' }, 400);
    }
  }

  const now = new Date().toISOString();
  const insertStmt = c.env.DB.prepare(INSERT_MANAGER_SQL);
  const historyStmt = c.env.DB
    .prepare(
      `INSERT INTO onboarding_uploads (file_type, filename, uploaded_at, rows_processed, rows_matched, rows_unmatched)
       VALUES ('manager_roster', ?, ?, ?, NULL, NULL)`,
    )
    .bind(body.filename ?? 'manager-roster.xlsx', now, body.rows.length);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM manager_roster'),
    ...body.rows.map((r) => insertStmt.bind(...managerInsertParams(r))),
    historyStmt,
  ]);

  const response: ManagerRosterUploadResponse = { processed: body.rows.length };
  return c.json(response);
});
```

- [ ] **Step 3: Add the GET route**

Insert this route right after the upload route added in Step 2:

```ts
app.get('/api/onboarding/managers', async (c) => {
  const [managersResult, uploadResult] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM manager_roster ORDER BY display_name').all(),
    c.env.DB.prepare(
      `SELECT uploaded_at FROM onboarding_uploads WHERE file_type = 'manager_roster' ORDER BY uploaded_at DESC LIMIT 1`,
    ).all(),
  ]);
  const managers = managersResult.results.map((r) => rowToManager(r as Record<string, unknown>));
  const lastUploadedAt = (uploadResult.results[0]?.uploaded_at as string | undefined) ?? null;
  const response: ManagerRosterResponse = { managers, lastUploadedAt };
  return c.json(response);
});
```

- [ ] **Step 4: Typecheck and run the full test suite**

Run: `npx tsc -p tsconfig.worker.json --noEmit`
Expected: no errors

Run: `npm test`
Expected: all tests still pass (this task adds no new tests, but must not break existing ones)

- [ ] **Step 5: Commit**

```bash
git add worker/onboarding/routes.ts
git commit -m "feat(onboarding): add manager roster upload and GET routes"
```

---

## Group C: Frontend

### Task 9: Frontend API wrapper

**Files:**
- Modify: `src/onboarding-api.ts`

- [ ] **Step 1: Add the type import**

Update the type import block in `src/onboarding-api.ts`:

```ts
import type {
  CompletionRowInput,
  CompletionUploadResponse,
  HireRecord,
  ManagerRosterResponse,
  ManagerRosterRowInput,
  ManagerRosterUploadResponse,
  MasterParseResult,
  MasterUploadResponse,
  RolePlanMappingInput,
  RolePlanMappingRule,
} from '../shared/onboarding-types';
```

- [ ] **Step 2: Add the two functions**

Append to the end of `src/onboarding-api.ts`:

```ts
export const fetchManagerRoster = () => fetch('/api/onboarding/managers').then((r) => json<ManagerRosterResponse>(r));

export const uploadManagerRoster = (body: { filename: string; rows: ManagerRosterRowInput[] }) =>
  fetch('/api/onboarding/uploads/manager-roster', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => json<ManagerRosterUploadResponse>(r));
```

- [ ] **Step 3: Typecheck**

Run: `npx tsc -p tsconfig.app.json --noEmit`
Expected: no errors

- [ ] **Step 4: Commit**

```bash
git add src/onboarding-api.ts
git commit -m "feat(onboarding): add manager roster API client functions"
```

---

### Task 10: Manager Roster panel component

Combines the upload-with-preview interaction from `OnboardingUploadModal.tsx` with the standalone-panel-with-table layout from `MappingAdmin.tsx`: an upload control to replace the roster, plus a live table of hires whose manager text doesn't match anyone in it.

**Files:**
- Create: `src/components/onboarding/ManagerRosterPanel.tsx`

No unit test for this component — consistent with the other onboarding panel components (`MappingAdmin.tsx`, `ManagerLinksPanel.tsx`, `OnboardingUploadModal.tsx`), none of which have component tests; verified manually in Task 13.

- [ ] **Step 1: Create the component**

```tsx
// src/components/onboarding/ManagerRosterPanel.tsx
import { useRef, useState } from 'react';
import type { ManagerRecord, ManagerRosterParseResult } from '../../../shared/onboarding-types';
import { parseManagerRoster } from '../../excel/parseManagerRoster';
import type { UnmatchedManager } from '../../lib/managerMatch';
import { uploadManagerRoster } from '../../onboarding-api';

interface Props {
  roster: ManagerRecord[];
  lastUploadedAt: string | null;
  unmatched: UnmatchedManager[];
  onClose: () => void;
  onUploaded: () => void;
}

export default function ManagerRosterPanel({ roster, lastUploadedAt, unmatched, onClose, onUploaded }: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [filename, setFilename] = useState('');
  const [parseResult, setParseResult] = useState<ManagerRosterParseResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const onFile = async (file: File | undefined) => {
    setError('');
    setParseResult(null);
    if (!file) return;
    setFilename(file.name);
    try {
      const buf = await file.arrayBuffer();
      setParseResult(parseManagerRoster(buf));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read this file.');
    }
  };

  const confirm = async () => {
    if (!parseResult) return;
    setBusy(true);
    setError('');
    try {
      await uploadManagerRoster({ filename, rows: parseResult.rows });
      setParseResult(null);
      setFilename('');
      onUploaded();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-10 grid place-items-center bg-black/40 p-4" onClick={onClose}>
      <div className="max-h-[80vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <h2 className="mb-4 text-lg font-bold text-slate-800">Manager roster</h2>
        <p className="mb-4 text-sm text-slate-500">
          {roster.length > 0
            ? `${roster.length} manager(s) on file${lastUploadedAt ? `, last uploaded ${lastUploadedAt.slice(0, 10)}` : ''}.`
            : 'No manager roster uploaded yet.'}{' '}
          Each hire's Hiring Manager text is validated against this list so a typo doesn't silently break their manager-view link.
        </p>

        <input
          ref={fileRef}
          type="file"
          accept=".xlsx"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            void onFile(file);
          }}
        />
        <button
          onClick={() => fileRef.current?.click()}
          className="w-full rounded-md border-2 border-dashed border-slate-300 p-6 text-slate-500 hover:border-blue-400 hover:text-blue-600"
        >
          {filename || 'Click to choose a .xlsx file to replace the roster'}
        </button>

        {error && <p className="mt-3 rounded-md bg-red-50 p-3 text-sm text-red-700">{error}</p>}

        {parseResult && (
          <div className="mt-4 rounded-md bg-slate-50 p-4 text-sm text-slate-700">
            <p><b>{parseResult.rows.length}</b> manager(s) ready to replace the current roster.</p>
            {parseResult.skipped.length > 0 && (
              <details className="mt-2 text-amber-700">
                <summary className="cursor-pointer">{parseResult.skipped.length} row(s) will be skipped</summary>
                <ul className="ml-5 list-disc">
                  {parseResult.skipped.map((s, i) => <li key={i}>Row {s.row}: {s.message}</li>)}
                </ul>
              </details>
            )}
            <div className="mt-3 flex justify-end">
              <button
                onClick={() => void confirm()}
                disabled={busy}
                className="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-40"
              >
                {busy ? 'Uploading…' : 'Replace roster'}
              </button>
            </div>
          </div>
        )}

        <h3 className="mb-2 mt-6 text-sm font-bold text-slate-800">
          Unmatched hiring managers{unmatched.length > 0 && ` (${unmatched.length})`}
        </h3>
        <table className="w-full text-sm">
          <thead className="border-b border-slate-200 text-left text-slate-500">
            <tr>
              <th className="py-1">Hire</th>
              <th className="py-1">Hiring Manager text</th>
            </tr>
          </thead>
          <tbody>
            {unmatched.map((u) => (
              <tr key={u.hireId} className="border-b border-slate-100">
                <td className="py-1">{u.hireName}</td>
                <td className="py-1 text-amber-700">{u.hiringManager}</td>
              </tr>
            ))}
            {unmatched.length === 0 && (
              <tr><td colSpan={2} className="py-4 text-center text-slate-400">Every hire's manager matches the roster.</td></tr>
            )}
          </tbody>
        </table>

        <div className="mt-5 flex justify-end">
          <button onClick={onClose} className="rounded-md px-4 py-2 text-sm text-slate-600 hover:bg-slate-100">Close</button>
        </div>
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Typecheck**

Run: `npx tsc -p tsconfig.app.json --noEmit`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
git add src/components/onboarding/ManagerRosterPanel.tsx
git commit -m "feat(onboarding): add ManagerRosterPanel component"
```

---

### Task 11: Wire into OnboardingPage

Fetches the roster alongside hires and mapping rules, computes the unmatched list, adds the "Manager roster" button (with a count badge) next to the existing "Manager links" and "Manage role mapping" buttons, and renders the panel.

**Files:**
- Modify: `src/components/onboarding/OnboardingPage.tsx`

- [ ] **Step 1: Update imports**

In `src/components/onboarding/OnboardingPage.tsx`, change:

```ts
import type { HireRecord, RolePlanMappingRule } from '../../../shared/onboarding-types';
import { overdueCsv } from '../../lib/onboardingCsv';
import { buildHireJourney } from '../../lib/onboardingStatus';
import { fetchHires, fetchMappingRules } from '../../onboarding-api';
import HireDrawer from './HireDrawer';
import HireTable from './HireTable';
import ManagerLinksPanel from './ManagerLinksPanel';
import MappingAdmin from './MappingAdmin';
import OnboardingUploadModal from './OnboardingUploadModal';
```

to:

```ts
import type { HireRecord, ManagerRecord, RolePlanMappingRule } from '../../../shared/onboarding-types';
import { findUnmatchedManagers } from '../../lib/managerMatch';
import { overdueCsv } from '../../lib/onboardingCsv';
import { buildHireJourney } from '../../lib/onboardingStatus';
import { fetchHires, fetchManagerRoster, fetchMappingRules } from '../../onboarding-api';
import HireDrawer from './HireDrawer';
import HireTable from './HireTable';
import ManagerLinksPanel from './ManagerLinksPanel';
import ManagerRosterPanel from './ManagerRosterPanel';
import MappingAdmin from './MappingAdmin';
import OnboardingUploadModal from './OnboardingUploadModal';
```

- [ ] **Step 2: Add state and fetch the roster in `refresh`**

Change:

```ts
export default function OnboardingPage() {
  const [hires, setHires] = useState<HireRecord[]>([]);
  const [rules, setRules] = useState<RolePlanMappingRule[]>([]);
  const [loadError, setLoadError] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [mappingOpen, setMappingOpen] = useState(false);
  const [managerLinksOpen, setManagerLinksOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setLoadError('');
      const [h, r] = await Promise.all([fetchHires(), fetchMappingRules()]);
      setHires(h);
      setRules(r);
    } catch (e) {
      setLoadError(errMessage(e));
    }
  }, []);
```

to:

```ts
export default function OnboardingPage() {
  const [hires, setHires] = useState<HireRecord[]>([]);
  const [rules, setRules] = useState<RolePlanMappingRule[]>([]);
  const [managers, setManagers] = useState<ManagerRecord[]>([]);
  const [managerRosterUploadedAt, setManagerRosterUploadedAt] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [mappingOpen, setMappingOpen] = useState(false);
  const [managerLinksOpen, setManagerLinksOpen] = useState(false);
  const [managerRosterOpen, setManagerRosterOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setLoadError('');
      const [h, r, mgr] = await Promise.all([fetchHires(), fetchMappingRules(), fetchManagerRoster()]);
      setHires(h);
      setRules(r);
      setManagers(mgr.managers);
      setManagerRosterUploadedAt(mgr.lastUploadedAt);
    } catch (e) {
      setLoadError(errMessage(e));
    }
  }, []);
```

- [ ] **Step 3: Compute the unmatched list**

Change:

```ts
  const today = todayIso();
  const journeys = useMemo(() => hires.map((h) => buildHireJourney(h, rules, today)), [hires, rules, today]);
```

to:

```ts
  const today = todayIso();
  const journeys = useMemo(() => hires.map((h) => buildHireJourney(h, rules, today)), [hires, rules, today]);
  const unmatchedManagers = useMemo(() => findUnmatchedManagers(hires, managers), [hires, managers]);
```

- [ ] **Step 4: Add the button**

Change:

```tsx
        <div className="flex gap-2">
          <button onClick={() => setManagerLinksOpen(true)} className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            Manager links
          </button>
          <button onClick={() => setMappingOpen(true)} className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            Manage role mapping
          </button>
```

to:

```tsx
        <div className="flex gap-2">
          <button onClick={() => setManagerLinksOpen(true)} className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            Manager links
          </button>
          <button onClick={() => setManagerRosterOpen(true)} className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            Manager roster{unmatchedManagers.length > 0 ? ` · ${unmatchedManagers.length}` : ''}
          </button>
          <button onClick={() => setMappingOpen(true)} className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
            Manage role mapping
          </button>
```

- [ ] **Step 5: Render the panel**

Change:

```tsx
      {managerLinksOpen && (
        <ManagerLinksPanel hires={hires} onClose={() => setManagerLinksOpen(false)} />
      )}
    </div>
  );
}
```

to:

```tsx
      {managerLinksOpen && (
        <ManagerLinksPanel hires={hires} onClose={() => setManagerLinksOpen(false)} />
      )}
      {managerRosterOpen && (
        <ManagerRosterPanel
          roster={managers}
          lastUploadedAt={managerRosterUploadedAt}
          unmatched={unmatchedManagers}
          onClose={() => setManagerRosterOpen(false)}
          onUploaded={() => void refresh()}
        />
      )}
    </div>
  );
}
```

- [ ] **Step 6: Typecheck and build**

Run: `npx tsc -p tsconfig.app.json --noEmit`
Expected: no errors

Run: `npm run build`
Expected: clean build

- [ ] **Step 7: Commit**

```bash
git add src/components/onboarding/OnboardingPage.tsx
git commit -m "feat(onboarding): wire Manager Roster panel into OnboardingPage with unmatched-count badge"
```

---

## Group D: Manual verification

### Task 12: Sample data script

Extends the existing sample-data generator so manual verification (Task 13) can exercise both the matched and unmatched paths: the roster includes "Maria Rivera" (matching Jane Cooper's and Sofia Marin's hiring manager) but deliberately omits "Kevin Tan" (Kevin Adebayo's and Old Hire Example's hiring manager), so the unmatched badge/table have something real to show.

**Files:**
- Modify: `scripts/make-onboarding-sample.mjs`

- [ ] **Step 1: Add the manager roster sheet and write it out**

In `scripts/make-onboarding-sample.mjs`, insert this block after the existing `reportWb` construction (right before the `mkdirSync('sample-data', ...)` line):

```js
const managerHeaders = ['Email', 'First Name', 'Last Name', 'Employee Display Name', 'Department Name'];
const managers = [
  ['Maria.Rivera@dayforce.com', 'Maria', 'Rivera', 'Maria Rivera', 'Implementation'],
  // Kevin Tan is intentionally left off the roster, so Kevin Adebayo and
  // Old Hire Example's Hiring Manager text shows up as unmatched.
];
const managerWb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(managerWb, XLSX.utils.aoa_to_sheet([managerHeaders, ...managers]), 'Sheet1');
```

Change the final two lines:

```js
mkdirSync('sample-data', { recursive: true });
writeFileSync('sample-data/onboarding-master.xlsx', XLSX.write(masterWb, { type: 'buffer', bookType: 'xlsx' }));
writeFileSync('sample-data/onboarding-completion-report.xlsx', XLSX.write(reportWb, { type: 'buffer', bookType: 'xlsx' }));
console.log('Wrote sample-data/onboarding-master.xlsx and sample-data/onboarding-completion-report.xlsx');
```

to:

```js
mkdirSync('sample-data', { recursive: true });
writeFileSync('sample-data/onboarding-master.xlsx', XLSX.write(masterWb, { type: 'buffer', bookType: 'xlsx' }));
writeFileSync('sample-data/onboarding-completion-report.xlsx', XLSX.write(reportWb, { type: 'buffer', bookType: 'xlsx' }));
writeFileSync('sample-data/onboarding-manager-roster.xlsx', XLSX.write(managerWb, { type: 'buffer', bookType: 'xlsx' }));
console.log('Wrote sample-data/onboarding-master.xlsx, sample-data/onboarding-completion-report.xlsx, and sample-data/onboarding-manager-roster.xlsx');
```

- [ ] **Step 2: Run it and confirm the file is produced**

Run: `node scripts/make-onboarding-sample.mjs`
Expected: `Wrote sample-data/onboarding-master.xlsx, sample-data/onboarding-completion-report.xlsx, and sample-data/onboarding-manager-roster.xlsx`

Run: `ls sample-data/`
Expected: `onboarding-completion-report.xlsx`, `onboarding-manager-roster.xlsx`, `onboarding-master.xlsx`

- [ ] **Step 3: Commit**

```bash
git add scripts/make-onboarding-sample.mjs sample-data/onboarding-manager-roster.xlsx
git commit -m "feat(onboarding): add sample manager roster to the sample-data generator"
```

---

### Task 13: Manual end-to-end verification

**Files:** none (verification only)

- [ ] **Step 1: Run the full automated suite one more time**

Run: `npm test`
Expected: all tests pass

Run: `npx tsc -p tsconfig.app.json --noEmit && npx tsc -p tsconfig.worker.json --noEmit`
Expected: no errors

Run: `npm run build`
Expected: clean build

- [ ] **Step 2: Start a local dev server and re-upload the sample master file + completion report**

Start `wrangler dev` (via whatever mechanism this project's dev workflow uses — see `package.json`'s `dev` script) against a clean local D1, then in the Onboarding page's "Upload files" flow, upload `sample-data/onboarding-master.xlsx` followed by `sample-data/onboarding-completion-report.xlsx`.

Expected: dashboard shows 4 hires as before this plan's changes (no regression).

- [ ] **Step 3: Verify the "no roster yet" state**

Before uploading a manager roster, click the "Manager roster" button.
Expected: it shows no count badge, the panel says "No manager roster uploaded yet," and the unmatched-managers table is empty (nothing to validate against).

- [ ] **Step 4: Upload the sample manager roster and verify the unmatched badge**

In the "Manager roster" panel, upload `sample-data/onboarding-manager-roster.xlsx`.
Expected: the panel now shows "1 manager(s) on file," and after closing/reopening, the button reads "Manager roster · 2" (Kevin Adebayo and Old Hire Example both have "Kevin Tan" as their Hiring Manager, and Kevin Tan isn't in the roster).

- [ ] **Step 5: Verify the unmatched table contents**

Open the "Manager roster" panel again.
Expected: the "Unmatched hiring managers (2)" table lists both "Kevin Adebayo" and "Old Hire Example," each showing "Kevin Tan" as their Hiring Manager text. Jane Cooper and Sofia Marin (both under "Maria Rivera," who is on the roster) do not appear.

- [ ] **Step 6: Verify a roster fix clears the warning without touching the master file**

Using the same "Manager roster" panel, upload a modified version of the roster xlsx that also includes a "Kevin Tan" row (edit `sample-data/onboarding-manager-roster.xlsx` locally, or build one with the same `scripts/make-onboarding-sample.mjs` pattern, adding `['Kevin.Tan@dayforce.com', 'Kevin', 'Tan', 'Kevin Tan', 'Support']` to the `managers` array and rerunning the script).
Expected: after this upload, the "Manager roster" button shows no count badge at all, and the unmatched table says "Every hire's manager matches the roster" — with no new master-file or completion-report upload in between.

- [ ] **Step 7: Confirm no regression to existing manager-view links**

Open one of the manager-view links from the "Manager links" panel (e.g. `/onboarding/m/maria-rivera`).
Expected: unchanged from before this plan — still works exactly as it did, since this feature never touches `manager_slug` or the manager-view route.

- [ ] **Step 8: Verify that removing a manager from the roster is reflected, not just adding one**

Every prior upload in this checklist only ever *adds* a manager to the roster (Step 4, Step 6) — none of them exercise the roster's actual replace/delete behavior end-to-end. Using the same "Manager roster" panel, upload a roster xlsx that now **omits** "Maria Rivera" (build one with the same `scripts/make-onboarding-sample.mjs` pattern, removing her row from the `managers` array — or removing the Kevin Tan row you added in Step 6, so only one manager is present either way — and rerunning the script).
Expected: after this upload, Jane Cooper and Sofia Marin (both under "Maria Rivera") now show up in the "Unmatched hiring managers" table and the button's badge count increases accordingly — confirming the upload genuinely replaced the roster's contents rather than merging into it.

- [ ] **Step 9: Confirm an empty parse result can't be confirmed**

In the "Manager roster" panel, select a .xlsx file whose Email/Employee Display Name columns are all blank (or otherwise parses to zero usable rows) — for example, take one of the sample files and clear those two columns' values in every data row before uploading.
Expected: the preview shows "0 manager(s) ready to replace the current roster," and the "Replace roster" button is disabled — confirming it's not possible to accidentally wipe the entire roster with an empty upload.

No commit for this task — it's verification, not code changes. If any step reveals a bug, fix it in the relevant task's files, re-run that task's tests, and re-verify from the affected step.
