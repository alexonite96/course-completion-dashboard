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
