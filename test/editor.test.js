const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../admin.html'), 'utf8');
function editor(overrides) {
  const context = {
    projectName: 'Demo', scenes: [], panorama: {}, activeProject: null, projectReady: true,
    localStorage: { getItem: () => null }, ...overrides,
  };
  const code = [...html.matchAll(/^async function (?:init|loadScenes|loadPanorama|savePanorama|saveScenes)\(\) \{[\s\S]*?^\}/gm)];
  vm.runInNewContext(code.map(m => m[0]).join('\n'), context);
  return context;
}

test('saving uses edited image geometry and destination, including scene zero', async () => {
  const data = {
    elements: [{ x: 10, y: 20, width: 30, sceneId: 2 }],
    clickAreas: [{ x: 25, y: 0, width: 50, height: 100, sceneId: 0 }],
  };
  const writes = [];
  const page = editor({
    fetch: async (url, options) => {
      if (options) writes.push(JSON.parse(options.body));
      return { ok: true, json: () => data };
    },
  });
  await page.loadPanorama();
  Object.assign(page.panorama.elements[0], { px: 0.125, py: 0, h: 42, scene_id: 0 });
  await page.savePanorama();
  const [saved] = writes;
  assert.deepEqual(saved.elements, [{ x: 12.5, y: 0, width: 42, sceneId: 0 }]);
  assert.deepEqual(saved.clickAreas, data.clickAreas);
});

for (const failure of ['/api/scenes', '/api/panorama', '/api/presets/demo/save', null]) {
  test('editor reports ' + (failure || 'successful snapshot') + ' after writes settle', async () => {
    const status = {};
    const calls = [];
    const page = editor({
      document: { getElementById: () => status },
      activeProject: 'demo',
      setTimeout() {}, showToast() {},
      fetch: async url => {
        calls.push(url);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(status.textContent, 'Saving...');
        return { ok: url !== failure };
      },
    });
    await page.saveScenes();
    assert.equal(status.textContent, failure ? 'Error' : 'Saved');
    const expected = ['/api/scenes', '/api/panorama'];
    if (!failure || failure.endsWith('/save')) expected.push('/api/presets/demo/save');
    assert.deepEqual(calls, expected);
  });
}

for (const failure of ['/api/presets/demo/load', '/api/scenes/demo', '/api/panorama/demo']) {
  test('failed ' + failure + ' prevents overwriting the project', async () => {
    const calls = [];
    const page = editor({
      activeProject: 'demo', projectReady: false,
      buildFontPicker() {}, buildLabelFontSelect() {}, setSlugField() {}, showToast() {},
      document: { getElementById: () => ({}) },
      fetch: async url => {
        calls.push(url);
        return { ok: url !== failure, json: () => ({ scenes: [] }) };
      },
    });
    await page.init();
    await page.saveScenes();
    assert.equal(page.projectReady, false);
    assert.equal(calls.at(-1), failure);
  });
}
