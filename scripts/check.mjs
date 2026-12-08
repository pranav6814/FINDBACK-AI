// Dependency-free lint: every JavaScript file must parse, and no file may contain
// leftovers such as `debugger` statements or merge-conflict markers.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOTS = ['src', 'public', 'api', 'test', 'scripts'];
const LEFTOVERS = [
  [/^\s*debugger;?\s*$/m, 'debugger statement'],
  [/^(<{7}|>{7}) /m, 'merge-conflict marker'],
];

const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.m?js$/.test(entry.name)) files.push(path);
  }
}
for (const root of ROOTS) if (existsSync(root)) walk(root);

const problems = [];
for (const file of files) {
  const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (syntax.status !== 0) problems.push(`${file}: ${syntax.stderr.trim().split('\n').at(-1)}`);
  const source = readFileSync(file, 'utf8');
  for (const [pattern, label] of LEFTOVERS) if (pattern.test(source)) problems.push(`${file}: ${label}`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`check passed: ${files.length} files parsed, no leftovers.`);
