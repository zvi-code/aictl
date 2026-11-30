// Which columns of a drawer table say nothing row by row: a column empty on every row, or holding one value on every row.

type Column = string | readonly [key: string, ...rest: unknown[]]

const keyOf = (column: Column) => typeof column === 'string' ? column : column[0]
const empty = (value: unknown) => value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value))
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const read = (row: object, key: string) => (row as Record<string, unknown>)[key]

/**
 * The columns that do not vary, by key, with the value they hold on every row: undefined for a column empty on
 * every row. A column holds one value only across two rows or more; a single row's values are its own.
 */
export function uniformColumns(rows: readonly object[], keys: readonly string[]): Map<string, unknown> {
  const out = new Map<string, unknown>()
  if (!rows.length) return out
  for (const key of keys) {
    if (rows.every(row => empty(read(row, key)))) out.set(key, undefined)
    else if (rows.length > 1 && rows.every(row => same(read(row, key), read(rows[0], key)))) out.set(key, read(rows[0], key))
  }
  return out
}

/** The columns worth a place in the table: those that vary, and the `keep` ones that always show. */
export function varyingColumns<C extends Column>(columns: readonly C[], rows: readonly object[], keep: readonly string[] = []): C[] {
  const fixed = uniformColumns(rows, columns.map(keyOf).filter(key => !keep.includes(key)))
  return columns.filter(column => !fixed.has(keyOf(column)))
}

/** The values one for every row, stated once in a header: `label value` pairs, without the empty columns. */
export function sharedValues(rows: readonly object[], labels: Readonly<Record<string, string>>,
  show: (key: string, value: unknown) => string = (_key, value) => String(value)): { key: string; label: string; value: string }[] {
  const fixed = uniformColumns(rows, Object.keys(labels))
  return [...fixed].filter(([, value]) => !empty(value)).map(([key, value]) => ({ key, label: labels[key], value: show(key, value) }))
}
