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

  it('keeps Excel row numbers accurate when a blank row precedes a skipped row', () => {
    const result = parseManagerRoster(workbook([managerRow(), [], managerRow({ 0: '' })]));
    expect(result.rows).toHaveLength(1);
    expect(result.skipped).toEqual([{ row: 4, message: 'Missing Email or Employee Display Name' }]);
  });
});
