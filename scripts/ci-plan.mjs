import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function ciScope({ event, branch, published, files }) {
  if (event === 'workflow_dispatch' || (event === 'push' && branch === 'main' && !published))
    return 'full';
  if (!files.length) return 'full';
  const documentationOnly = files.every(
    (name) =>
      name === 'AGENTS.md' ||
      name === '.github/pull_request_template.md' ||
      /^README(?:\.[\w-]+)?\.md$|^docs\//.test(name),
  );
  return documentationOnly ? 'docs' : 'smoke';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid release version');
  const base = event.pull_request?.base.sha ?? event.before;
  // Compare the tree CI actually checked out, including a PR's merge result.
  const files =
    base && /^[a-f\d]{40}$/.test(base) && !/^0+$/.test(base)
      ? git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0').filter(Boolean)
      : [];
  const scope = ciScope({
    event: env.GITHUB_EVENT_NAME,
    branch: env.GITHUB_REF_NAME,
    files,
    published: git('tag', '--list', `v${version}`) === `v${version}`,
  });
  appendFileSync(env.GITHUB_OUTPUT, `scope=${scope}\n`);
  console.log(`Running ${scope} checks for ${version} (${files.length} changed files).`);
}
