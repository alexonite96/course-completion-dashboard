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
                disabled={busy || parseResult.rows.length === 0}
                className="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-40"
              >
                {busy ? 'Uploading…' : 'Replace roster'}
              </button>
            </div>
          </div>
        )}

        {roster.length > 0 && (
          <>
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
          </>
        )}

        <div className="mt-5 flex justify-end">
          <button onClick={onClose} className="rounded-md px-4 py-2 text-sm text-slate-600 hover:bg-slate-100">Close</button>
        </div>
      </div>
    </div>
  );
}
