// Write src/data/datapoints.gen.ts from the datapoint catalog, so the board formats each value by its
// unit, reads a legend by its aggregation and describes it on hover from the build itself, not from a
// store read that can miss rows. `--check` fails when the file is stale. test/test_datapoints_gen.py checks the same file against
// the catalog parsed as YAML.
import { readFileSync, writeFileSync } from 'node:fs';

const source = new URL('../../../data/datapoint-catalog.yaml', import.meta.url);
const target = new URL('../src/data/datapoints.gen.ts', import.meta.url);

// Counts, tokens and money add up over a range; a share, a gauge, a duration or a size does not.
const UNITS = {
  count: 'sum', tokens: 'sum', usd: 'sum',
  percent: 'mean', ratio: 'mean', seconds: 'mean', bytes: 'mean', rate_bps: 'mean',
};
const AGGREGATES = new Set(['sum', 'mean']);

// The catalog is a flat map of `key:` lines with two-space indented fields. Read: unit, aggregate and the
// explanation, a folded block (`explanation: >` and four-space lines joined by spaces) or one line.
const entries = new Map();
let key;
let folding = false;
for (const line of readFileSync(source, 'utf8').split(/\r?\n/)) {
  const top = /^([a-z][\w]*(?:\.[\w]+)+):\s*$/.exec(line);
  if (top) {
    key = top[1];
    folding = false;
    if (entries.has(key)) throw new Error(`Duplicate datapoint ${key}`);
    entries.set(key, {});
    continue;
  }
  if (/^\S/.test(line)) key = undefined;
  if (!key) continue;
  const entry = entries.get(key);
  if (folding && /^ {4}\S/.test(line)) {
    entry.explanation = entry.explanation ? `${entry.explanation} ${line.trim()}` : line.trim();
    continue;
  }
  folding = false;
  const field = /^ {2}(unit|aggregate):\s*(\S+)\s*$/.exec(line);
  if (field) entry[field[1]] = field[2];
  const explanation = /^ {2}explanation:\s*(.*?)\s*$/.exec(line);
  if (explanation) {
    if (explanation[1] === '>') folding = true;
    else entry.explanation = explanation[1];
  }
}

const lines = [];
for (const [name, { unit, aggregate, explanation }] of [...entries].sort(([a], [b]) => a < b ? -1 : 1)) {
  if (!(unit in UNITS)) throw new Error(`Datapoint ${name} has unit ${unit}; use one of ${Object.keys(UNITS).join(', ')}`);
  if (aggregate !== undefined && !AGGREGATES.has(aggregate)) throw new Error(`Datapoint ${name} has aggregate ${aggregate}`);
  lines.push(`  ${JSON.stringify(name)}: { unit: ${JSON.stringify(unit)}, aggregate: ${JSON.stringify(aggregate ?? UNITS[unit])},`
    + ` description: ${JSON.stringify(explanation ?? '')} },`);
}

const output = [
  '// Generated from src/aictl/data/datapoint-catalog.yaml. Do not edit. Run npm run gen:contract.',
  '',
  `export type DatapointUnit = ${Object.keys(UNITS).map(unit => JSON.stringify(unit)).join(' | ')}`,
  "export type Aggregate = 'sum' | 'mean'",
  'export type Datapoint = { readonly unit: DatapointUnit; readonly aggregate: Aggregate; readonly description: string }',
  '',
  'export const DATAPOINTS: Readonly<Record<string, Datapoint>> = {',
  ...lines,
  '}',
  '',
].join('\n');

if (process.argv[2] === '--check') {
  if (readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== output) {
    console.error('datapoints.gen.ts is stale. Run npm run gen:contract.');
    process.exitCode = 1;
  }
} else {
  writeFileSync(target, output);
}
