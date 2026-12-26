const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
const code = html.slice(html.indexOf('function encodePath('), html.indexOf('\n}', html.indexOf('async function fetchScenes(')) + 2);

test('missing public links never request the active copy or replace a loaded project', async () => {
  const calls = [];
  const files = {
    '/api/resolve-slug/demo': { preset: 'demo' },
    '/api/scenes/demo': { scenes: [{ title: 'First' }] },
    '/api/panorama/demo': { background: '/image.png' },
  };
  const page = vm.createContext({
    location: { pathname: '/p/demo', search: '' }, URLSearchParams,
    fetch: async url => {
      calls.push(url);
      return { ok: !!files[url], json: () => files[url] };
    },
  });
  vm.runInContext(code, page);
  assert.equal(await page.fetchScenes(), true);
  assert.equal(vm.runInContext('PANORAMA.bg', page), '/image.png');
  page.location.pathname = '/p/missing';
  assert.equal(await page.fetchScenes(), false);
  page.location = { pathname: '/', search: '?p=missing' };
  assert.equal(await page.fetchScenes(), false);
  assert.equal(vm.runInContext('SCENES[0].title', page), 'First');
  assert.equal(calls.includes('/api/scenes'), false);
  assert.equal(calls.includes('/api/panorama'), false);
});

for (const file of ['admin.html', 'index.html']) {
  test(file + ' resolves library paths from root on nested routes', () => {
    const source = fs.readFileSync(require.resolve('../' + file), 'utf8');
    const page = {};
    vm.runInNewContext(source.match(/^function encodePath\(raw\) \{[\s\S]*?^\}/m)[0], page);
    assert.equal(page.encodePath('art/PNG/snow #1.png'), '/art/PNG/snow%20%231.png');
    assert.equal(page.encodePath('/uploads/image.png'), '/uploads/image.png');
    assert.equal(page.encodePath('https://example.org/a.png'), 'https://example.org/a.png');
  });
}
