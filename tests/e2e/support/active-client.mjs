import assert from 'node:assert/strict';

export async function clientHeaders(page) {
  const id = await page.evaluate(() => history.state?.stvClient);
  assert.ok(id, 'The active document must have its own public client ID');
  return { 'x-stv-client': id };
}

// Out-of-page probes exercise the same ownership checks as a real workbench.
export async function activeRequest(page, method, path, options = {}) {
  const target = new URL(path, page.url());
  assert.equal(target.origin, new URL(page.url()).origin);
  return page.request.fetch(target.href, {
    ...options,
    method,
    headers: { ...(await clientHeaders(page)), ...options.headers },
  });
}
