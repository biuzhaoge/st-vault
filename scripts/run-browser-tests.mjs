import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { browserGroups, smokeScenarios } from './lib/browser-scenarios.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scenarios = browserGroups.flat();
const args = process.argv.slice(2);
const group = args.length === 1 && /^--group=([1-3])$/.exec(args[0]);
const selected = group
  ? browserGroups[Number(group[1]) - 1]
  : args.length === 1 && args[0] === '--smoke'
    ? smokeScenarios
    : args;
if (selected.some((name) => !scenarios.includes(name)))
  throw new Error(`Unknown scenario. Available: ${scenarios.join(', ')}`);
for (const name of selected.length ? selected : scenarios) {
  console.log(`[e2e] ${name}`);
  const result = spawnSync(process.execPath, [path.join(root, 'tests/e2e', `${name}.mjs`)], {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    timeout: name === 'workbench' ? 300000 : 180000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
