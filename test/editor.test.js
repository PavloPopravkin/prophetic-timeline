const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../admin.html'), 'utf8');
function editor(overrides) {
  const context = {
    projectName: 'Demo', projectMetadata: {}, structuredClone, scenes: [], panorama: {}, activeProject: null, projectReady: true,
    localStorage: { getItem: () => null }, ...overrides,
  };
  const code = [...html.matchAll(/^(?:async )?function (?:init|loadScenes|loadPanorama|panoramaDocument|saveScenes)\(\) \{[\s\S]*?^\}/gm)];
  vm.runInNewContext(code.map(m => m[0]).join('\n'), context);
  return context;
}

test('saving uses edited image geometry and destination, including scene zero', async () => {
  const data = {
    elements: [{ x: 10, y: 20, width: 30, sceneId: 2 }, { px: 0, py: 0.5, h: 12, sceneId: 13 }],
    clickAreas: [{ x: 25, y: 0, width: 50, height: 100, sceneId: 0 }],
  };
  const page = editor({ fetch: async () => ({ ok: true, json: () => data }) });
  await page.loadPanorama();
  Object.assign(page.panorama.elements[0], { px: 0.125, py: 0, h: 42, scene_id: 0 });
  const saved = JSON.parse(JSON.stringify(page.panoramaDocument()));
  assert.deepEqual(saved.elements, [
    { x: 12.5, y: 0, width: 42, sceneId: 0 }, { x: 0, y: 50, width: 12, sceneId: 13 },
  ]);
  assert.deepEqual(saved.clickAreas, data.clickAreas);
});

for (const failure of ['/api/scenes', '/api/panorama', '/api/presets/demo/save', null]) {
  test('editor reports ' + (failure || 'successful snapshot') + ' after writes settle', async () => {
    const status = {};
    const calls = [];
    const named = !failure || failure.endsWith('/save');
    const page = editor({
      document: { getElementById: () => status },
      activeProject: named ? 'demo' : null,
      setTimeout() {}, showToast() {},
      fetch: async (url, options) => {
        calls.push(url);
        if (named) assert.deepEqual(Object.keys(JSON.parse(options.body)), ['scenes', 'panorama']);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(status.textContent, 'Saving...');
        return { ok: url !== failure };
      },
    });
    await page.saveScenes();
    assert.equal(status.textContent, failure ? 'Error' : 'Saved');
    const expected = named ? ['/api/presets/demo/save'] : ['/api/scenes', '/api/panorama'];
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

test('panorama drag moves the visible node and renders do not add stage listeners', () => {
  const handlers = {};
  const stage = {
    style: {}, clientWidth: 1024, clientHeight: 600, querySelectorAll: () => [],
    appendChild(node) { this.child = node; },
    addEventListener() { assert.fail('listener on persistent stage during render'); },
  };
  const page = {
    panorama: { elements: [{ px: 0.1, py: 0.2, h: 30, src: 'demo' }] },
    selPanoEl: null, encodePath: s => s,
    renderPanoSidebar() {}, updatePanoPropsPanel() {}, updatePanoPropFields() {}, pushHistoryNow() {},
    document: {
      getElementById: () => stage,
      createElement: () => ({
        style: {}, dataset: {}, appendChild() {},
        addEventListener(type, fn) { handlers[type] = fn; },
      }),
      addEventListener(type, fn) { handlers[type] = fn; }, removeEventListener() {},
    },
  };
  vm.runInNewContext(html.slice(html.indexOf('function renderPanoCanvas'), html.indexOf('function selectPanoEl')), page);
  page.renderPanoCanvas();
  page.renderPanoCanvas();
  handlers.mousedown({ clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} });
  handlers.mousemove({ clientX: 100, clientY: 0 });
  assert.equal(stage.child.style.left, '200px');
  handlers.mouseup();
});

test('scene order, linked zones and image targets stay together across undo and redo', () => {
  const page = {
    scenes: [{ id: 8 }, { id: 4 }, { id: 5 }], activeIdx: 1, appMode: 'scenes',
    panorama: { elements: [{ scene_id: 0 }, { type: 'zone', scene_id: 1 }, { scene_id: -1 }] },
    document: { getElementById: () => ({ style: {} }) },
    clearTimeout, renderSidebar() {}, showPropsEmpty() {}, showToast() {},
  };
  const block = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
  vm.runInNewContext(block('const MAX_HISTORY', '// ── CLIPBOARD') +
    block('function changeSceneOrder', '\n}') + '\n}\nfunction selectScene(i) { activeIdx = i; }', page);
  const links = () => Array.from(page.panorama.elements, el => el.scene_id);
  page.panorama.elements.push({ scene_id: 13 });
  page.pushHistoryNow();
  page.changeSceneOrder(0, 2);
  assert.deepEqual(links(), [2, 0, -1, 13]);
  assert.equal(page.activeIdx, 0);
  page.changeSceneOrder(0);
  assert.deepEqual(links(), [1, -1, -1, 13]);
  page.undo();
  assert.deepEqual(links(), [2, 0, -1, 13]);
  page.undo();
  assert.deepEqual(links(), [0, 1, -1, 13]);
  page.redo();
  assert.deepEqual(links(), [2, 0, -1, 13]);
  for (let i = 0; i < 3; i++) page.changeSceneOrder(0);
  assert.equal(page.activeIdx, null);
  page.undo();
  assert.equal(page.scenes.length, 1);
  page.redo();
  assert.equal(page.scenes.length, 0);
});

test('editor round-trips the subtitle and keeps legacy inline panorama edits visible', async () => {
  const data = {
    subtitle: 'Intro', scenes: [{ mid: [{ src: 'first' }], fg: [{ src: 'second' }] }],
    panorama: { bg: '/sky.png', elements: [{ px: 0.1, py: 0.2, h: 20, scene_id: 0 }] },
  };
  const writes = [];
  const page = editor({
    activeProject: 'demo', document: { getElementById: () => ({}) },
    setSlugField() {}, setTimeout() {}, showToast() {},
    fetch: async (url, options) => {
      if (options) writes.push(JSON.parse(options.body));
      return { ok: true, json: () => data };
    },
  });
  await page.loadScenes();
  page.panorama.elements[0].px = 0.5;
  await page.saveScenes();
  assert.equal(writes[0].scenes.subtitle, 'Intro');
  assert.equal(writes[0].scenes.panorama.elements[0].px, 0.5);
  assert.equal(writes[0].panorama.elements[0].x, 50);
  assert.deepEqual(writes[0].scenes.scenes[0].elements, [{ src: 'first' }, { src: 'second' }]);
});
