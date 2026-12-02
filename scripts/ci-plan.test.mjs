import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync } from 'node:fs';
import { ciScope } from './ci-plan.mjs';
import { browserGroups, smokeScenarios } from './lib/browser-scenarios.mjs';
import { verifiedCi } from './dockerhub-release.mjs';

test('selects documentation, ordinary checks and full release coverage', () => {
  const scope = (event, published, files, branch = 'main') =>
    ciScope({ event, published, files, branch });
  assert.equal(scope('push', true, ['README.md', 'docs/assets/screenshot.png']), 'docs');
  assert.equal(scope('pull_request', false, ['docs/api.md']), 'docs');
  assert.equal(scope('push', true, ['apps/ui/src/App.tsx']), 'smoke');
  assert.equal(scope('push', true, ['README.md', 'deploy/Dockerfile']), 'smoke');
  assert.equal(scope('push', false, ['docs/api.md']), 'full');
  assert.equal(scope('workflow_dispatch', true, []), 'full');
  assert.equal(scope('pull_request', false, ['apps/server/src/index.ts']), 'smoke');
  assert.equal(scope('push', true, []), 'full');
});

test('maintenance instructions use docs checks while workflow and mixed changes keep code checks', () => {
  const files = ['AGENTS.md', '.github/pull_request_template.md'];
  const pr = { event: 'pull_request', branch: 'main', published: true };
  assert.equal(ciScope({ ...pr, files }), 'docs');
  assert.equal(ciScope({ ...pr, files: [...files, '.github/workflows/ci.yml'] }), 'smoke');
  assert.equal(ciScope({ ...pr, event: 'push', published: false, files }), 'full');
});

test('full browser groups cover each scenario exactly once and smoke is a strict subset', () => {
  const files = readdirSync(new URL('../tests/e2e/', import.meta.url))
    .filter((file) => file.endsWith('.mjs'))
    .map((file) => file.slice(0, -4));
  const full = browserGroups.flat();
  assert.deepEqual([...full].sort(), files.sort());
  assert.equal(browserGroups.length, 3);
  assert(new Set(smokeScenarios).size === smokeScenarios.length);
  assert(smokeScenarios.length > 0 && smokeScenarios.length < full.length);
  assert(smokeScenarios.every((name) => full.includes(name)));
});

test('release requires the exact trusted main run and a successful full-suite job', () => {
  const sha = 'a'.repeat(40);
  const run = {
    head_sha: sha,
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    head_repository: { full_name: 'biuzhaoge/st-vault' },
    status: 'completed',
    conclusion: 'success',
  };
  const jobs = [{ name: 'Full verification', status: 'completed', conclusion: 'success' }];
  assert(verifiedCi(run, jobs, sha));
  assert(verifiedCi({ ...run, event: 'workflow_dispatch' }, jobs, sha));
  for (const bad of [
    { head_sha: 'b'.repeat(40) },
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { head_repository: { full_name: 'someone/st-vault' } },
    { path: '.github/workflows/other.yml' },
    { status: 'in_progress' },
    { conclusion: 'failure' },
  ])
    assert(!verifiedCi({ ...run, ...bad }, jobs, sha));
  assert(!verifiedCi(run, [], sha));
  assert(!verifiedCi(run, [{ ...jobs[0], conclusion: 'skipped' }], sha));
});
