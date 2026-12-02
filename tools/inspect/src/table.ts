// Plain-text tables for the terminal. Values come from the database and some of
// them (command lines, reasons) originate inside monitored containers, so
// control characters are removed before printing.

const UNSAFE = /[\p{Cc}\p{Cf}]/gu;

export function cell(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (value instanceof Date) return value.toISOString().replace('T', ' ').slice(0, 19);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) return value.map(cell).join(',');
  if (typeof value === 'object') return JSON.stringify(value).replace(UNSAFE, '');
  return String(value).replace(UNSAFE, '');
}

export function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** Prints rows as an aligned table with the given columns (key, header). */
export function printTable(rows: readonly Record<string, unknown>[], columns: readonly [string, string][]): void {
  if (rows.length === 0) {
    console.log('(no rows)');
    return;
  }
  const text = rows.map((r) => columns.map(([key]) => cell(r[key])));
  const widths = columns.map(([, header], i) => Math.max(header.length, ...text.map((t) => [...t[i]!].length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c + ' '.repeat(widths[i]! - [...c].length)))
      .join('  ')
      .trimEnd();
  console.log(line(columns.map(([, h]) => h)));
  console.log(line(widths.map((w) => '-'.repeat(w))));
  for (const t of text) console.log(line(t));
  console.log(`(${rows.length} row${rows.length === 1 ? '' : 's'})`);
}
