const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../admin.html'), 'utf8');
function editor(overrides) {
  const context = {
    projectName: 'Demo', scenes: [], panorama: {}, STORAGE_KEY: 'project',
    localStorage: { getItem: () => null }, ...overrides,
  };
  const code = [...html.matchAll(/^async function (?:loadPanorama|savePanorama|saveScenes)\(\) \{[\s\S]*?^\}/gm)];
  vm.runInNewContext(code.map(m => m[0]).join('\n'), context);
  return context;
}

test('saving uses edited image geometry and destination, including scene zero', async () => {
  const data = {
    elements: [{ x: 10, y: 20, width: 30, sceneId: 2 }],
    clickAreas: [{ x: 25, y: 0, width: 50, height: 100, sceneId: 0 }],
  };
  let saved;
  const page = editor({
    fetch: async (url, options) => {
      if (options) saved = JSON.parse(options.body);
      return { ok: true, json: () => data };
    },
  });
  await page.loadPanorama();
  Object.assign(page.panorama.elements[0], { px: 0.125, py: 0, h: 42, scene_id: 0 });
  await page.savePanorama();
  assert.deepEqual(saved.elements, [{ x: 12.5, y: 0, width: 42, sceneId: 0 }]);
  assert.deepEqual(saved.clickAreas, data.clickAreas);
});
