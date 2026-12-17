# Manager Roster Validation — Design

**Date:** 2026-09-24
**Status:** Approved
**Purpose:** Extends the [New Hire Onboarding Tracker](./2026-09-13-new-hire-onboarding-tracker-design.md). The master file's `Hiring Manager` field is free text typed by whoever maintains that roster, with no validation against a real person — a typo silently produces a manager-view link that doesn't correspond to anyone. This feature adds a canonical manager roster upload so hiring-manager names can be validated against real managers, and unmatched ones surfaced for someone to fix.

## Overview

The enablement team can now also upload a **Manager Report** (a Dayforce export: Email, First Name, Last Name, Employee Display Name, Department Name — one row per manager). This roster is a point-in-time snapshot, uploaded standalone and infrequently (unlike the routine master-file + completion-report upload pair), and persists until replaced by a newer upload.

Every hire's `Hiring Manager` text is checked against this roster using the same two-tier normalized-name matching already used to link the master file to the completion report. Unlike that matching (which persists a real foreign key — which `plan_completions` row belongs to which hire), this is a pure validation signal: it doesn't change how any existing data is stored or linked, so it's computed fresh every time hires are loaded, the same way Week 2 plan status is already derived client-side from the role-mapping table. This means fixing a typo in a re-uploaded roster (or in the master file) resolves a warning immediately, with no need to recompute or migrate anything.

This is explicitly scoped to **data-quality validation only** — not email capture for a future notification feature (a natural follow-up, deliberately deferred; see Out of Scope).

## Requirements

### Functional

**Manager roster upload**
- Accept upload of the Manager Report (Email, First Name, Last Name, Employee Display Name, Department Name columns; header-row detection follows the same pattern as the existing parsers).
- Each upload **fully replaces** the previous roster — it represents "who is a manager right now," not a log to merge into. Old rows not present in the new file are removed.
- Logged to the existing `onboarding_uploads` history table (new `file_type: 'manager_roster'`) so "when was this last updated, how many rows" is visible without a separate mechanism.
- Uploaded and managed from its own panel (new "Manager roster" button next to "Manage role mapping"), not bundled into the routine two-file "Upload files" modal — it's touched far less often than the master file or completion report.

**Matching against hiring-manager text**
- Reuses the existing name-normalization primitives (`stripDiacritics`, `normalizeName`, the nickname table), relocated from `worker/onboarding/nameMatch.ts` to `shared/nameMatch.ts` so both the worker and the frontend can use them.
- Adds a new matcher for comparing one already-combined name string against a list of candidate full names (the master file's `Hiring Manager` field isn't split into first/last like the completion report's rows are): Tier 1 exact normalized match, Tier 2 token match with nickname canonicalization on the first token — same two-tier philosophy as the existing `matchPerson`, applied to single full-name strings on both sides.
- A hire whose `hiringManager` text doesn't clear either tier against the current roster is "unmatched." This does not block anything — the hire keeps its existing `manager_slug`-based link and journey data exactly as today; unmatched is purely a flag for enablement to investigate (fix a typo in the next master upload, or add the missing person to the roster).

**Surfacing unmatched managers**
- The "Manager roster" button carries a small count badge (e.g. "Manager roster · 3") whenever one or more hires are currently unmatched, so the signal is visible without opening anything — this needs to be a live, persistent signal, not just a one-time upload summary that can be missed.
- Opening the panel shows: current roster size and last-uploaded time (from `onboarding_uploads` history), an upload control to replace the roster, and a table of every currently-unmatched hire (name + their raw `hiringManager` text) computed live against whatever roster is currently on file.

### Non-functional
- Reuses the existing Worker + D1 deployment; roster is a few hundred to low thousands of rows, no new infrastructure.
- Matching runs client-side over already-fetched data (roster + hires), consistent with how role-mapping status is already computed — no new server-side computation cost per page load.

### Out of scope (deliberately deferred)
- Capturing/surfacing manager emails anywhere (e.g. in `ManagerLinksPanel`) — the roster file has emails, but nothing in this pass uses them. A natural follow-up once an actual notify-manager feature is built, not before.
- Automated manager notifications — same reason the original spec deferred this; still blocked on having a real reason to send mail, not just an address.
- A manual override/alias table for cases where a manager's roster name and their master-file `Hiring Manager` text will never naturally match (e.g. preferred name vs. legal name mismatches). For now, fixing this means correcting the source text or the roster, not an in-app mapping.
- Blocking uploads on unmatched managers — always a warning, never a hard failure (confirmed: a routine upload shouldn't fail because of one bad name).

## Architecture

No new services. Extends the existing single Worker (Hono API) + D1 database + React/Vite frontend.

| Layer | Choice | Notes |
|---|---|---|
| Excel parsing | SheetJS (`xlsx`), in the browser | New parser `src/excel/parseManagerRoster.ts`, same pattern as the existing two parsers |
| Name matching | Relocated to `shared/nameMatch.ts` | Shared between worker (completion-report matching, unchanged behavior) and frontend (new manager matching) |
| API | Hono on the Worker | Two new endpoints under `/api/onboarding/*` |
| Database | Cloudflare D1 | One new table |
| Matching computation | Client-side, at read time | Mirrors `resolveWeek2PlanTitle` in `src/lib/roleMapping.ts` |

## Data model

```sql
CREATE TABLE manager_roster (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  department TEXT
);
```

- No `UNIQUE` constraint on `email` is needed — the table is fully replaced on every upload (delete-all + reinsert in one batch), so there's no upsert-by-email path to protect against duplicates across uploads.
- `onboarding_uploads.file_type` gains a third value: `'manager_roster'`. `rows_matched`/`rows_unmatched` are left `NULL` for this file type (matching happens against hires at read time, not against this file at upload time — there's nothing to "match" the roster file's own rows to).

## API

| Endpoint | Purpose |
|---|---|
| `POST /api/onboarding/uploads/manager-roster` | Body: parsed roster rows. Deletes all existing `manager_roster` rows and inserts the new set in one batch. Logs an `onboarding_uploads` row. |
| `GET /api/onboarding/managers` | Returns the current roster, for the Manager Roster panel and for client-side matching. |

## Upload flow

1. Enablement uploads the Manager Report from the new "Manager roster" panel (parsed and previewed like the other two file types before committing).
2. `POST /api/onboarding/uploads/manager-roster` replaces the roster wholesale.
3. Next time the dashboard loads hires, it also fetches the roster and computes which hires' `hiringManager` text doesn't match anyone in it — no separate re-processing step needed, and no dependency on upload order relative to the master file.

## Error handling

- Missing required columns in the roster file → names exactly which headers weren't found, nothing imported (same pattern as the other two parsers).
- Rows with no email or no name → skipped, counted, reported in the upload preview.
- A hire's `hiringManager` text matching no roster entry → never blocks the upload; surfaced only as the badge count + the panel's unmatched-hires table.
- No roster uploaded yet → the badge and unmatched-hires table simply don't appear (nothing to validate against), same as how role-mapping-derived "Unmapped" status doesn't appear until rules exist.

## Testing

- Unit tests for `parseManagerRoster.ts`: header detection, row mapping, blank-row handling — mirrors `parseCompletionReport.test.ts`.
- Unit tests for the new full-string matcher in `shared/nameMatch.ts`: exact match, token/nickname fallback, no-match case — alongside the existing `matchPerson` tests, now colocated in `shared/`.
- Unit tests for the roster replace-upsert DB helper: old rows gone, new rows present after a second upload.
- No new route-level tests, consistent with the parent feature's existing pattern (routes covered by manual verification; underlying parsing/matching/DB logic is unit-tested).

## Deployment

Same branch/PR flow as the parent feature: committed to GitHub first (this extends the still-open onboarding tracker PR), Cloudflare deployment happens only after that.
