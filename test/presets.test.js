const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the registered handlers with isolated project files and no listening socket.
function fixture(t, modules = {}) {
  const startup = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const routes = new Map();
  const app = { use() {}, listen() {} };
  for (const method of ['get', 'put', 'post', 'delete']) {
    app[method] = (url, ...handlers) => routes.set(method + ' ' + url, handlers.at(-1));
  }
  const express = Object.assign(() => app, { json() {}, static() {} });
  vm.runInNewContext(fs.readFileSync(require.resolve('../server'), 'utf8'), {
    __dirname: root, URL, process: { env: {} }, setTimeout(fn) { startup.push(fn); },
    require: id => id === 'express' ? express : modules[id] || require(id),
  });
  return {
    startup,
    write: (file, data) => fs.writeFileSync(path.join(root, file), JSON.stringify(data)),
    read: file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')),
    call(route, name, body = {}, done = () => {}) {
      const res = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(data) { this.data = data; done(); },
      };
      routes.get(route)({ params: { name, slug: name }, body, query: body }, res);
      return res;
    },
  };
}

test('creating a normalized duplicate preserves both project files', t => {
  const { write, read, call } = fixture(t);
  write('scenes.json', { scenes: [] });
  write('panorama.json', { elements: [] });
  write('panorama.a_b.json', { background: 'original' });
  assert.equal(call('post /api/presets/:name/create', 'A B').code, 409);
  assert.equal(read('panorama.a_b.json').background, 'original');
  write('scenes.a_b.json', { name: 'original' });
  assert.equal(call('post /api/presets/:name/create', 'a_b').code, 409);
  assert.equal(read('scenes.a_b.json').name, 'original');
  assert.equal(call('post /api/presets/:name/create', 'new').code, 200);
  assert.deepEqual(read('panorama.new.json'), { elements: [] });
});

test('public URLs belong to the preset through save, clone and switch', t => {
  const { write, read, call } = fixture(t);
  write('scenes.json', { scenes: [], slug: 'old' });
  write('panorama.json', { elements: [] });
  write('scenes.demo.json', { scenes: [] });
  call('post /api/presets/:name/set-slug', 'demo', { slug: 'public' });
  assert.equal(call('post /api/presets/:name/save', 'demo').code, 200);
  assert.equal(read('scenes.demo.json').slug, 'public');
  assert.equal(call('post /api/presets/:name/create', 'copy').code, 200);
  assert.equal(read('scenes.copy.json').slug, undefined);
  assert.equal(call('post /api/presets/:name/load', 'copy', { prev: 'demo' }).code, 200);
  assert.equal(read('scenes.demo.json').slug, 'public');
  assert.equal(call('get /api/resolve-slug/:slug', 'public').data.preset, 'demo');
});

test('a project without panorama never uses the previous background', t => {
  const { write, read, call } = fixture(t);
  write('scenes.demo.json', { scenes: [] });
  write('panorama.json', { background: 'other' });
  const result = call('get /api/panorama/:name', 'demo');
  assert.equal(result.data.background, '');
  assert.equal(read('panorama.json').background, 'other');
  assert.equal(call('post /api/presets/:name/load', 'demo').code, 200);
  assert.deepEqual(read('panorama.json'), { name: '', background: '', elements: [], clickAreas: [] });
  write('panorama.demo.json', { background: 'correct' });
  assert.equal(call('post /api/presets/:name/load', 'demo').code, 200);
  assert.equal(read('panorama.json').background, 'correct');
});

test('image search rejects ambiguous parameters before contacting a provider', t => {
  const { call } = fixture(t);
  const search = query => call('get /api/image-search', '', { q: 'sky', ...query }).code;
  for (const bad of [{ q: ['one', 'two'] }, { source: {} }, { source: 'other' },
    { page: '0' }, { limit: '-5' }, { per_page: '2.5' }, { image_type: ['photo'] }]) {
    assert.equal(search(bad), 400);
  }
  // With no provider configured a valid query reaches the configuration check.
  assert.equal(search({ source: 'Pixabay', per_page: '12' }), 503);
});

test('invalid replacement documents leave existing scenes and panorama untouched', t => {
  const { call, write, read } = fixture(t);
  write('scenes.json', { scenes: [{ id: 1 }] });
  write('panorama.json', { background: 'original' });
  for (const data of [{}, [], { scenes: [null] }, { scenes: [{ elements: 'invalid' }] }]) {
    assert.equal(call('put /api/scenes', '', data).code, 400);
  }
  for (const data of [{}, [], { elements: {} }, { clickAreas: [null] }]) {
    assert.equal(call('put /api/panorama', '', data).code, 400);
  }
  write('scenes.bad.json', { scenes: [] });
  write('panorama.bad.json', { clickAreas: false });
  assert.equal(call('post /api/presets/:name/load', 'bad').code, 422);
  assert.deepEqual(read('scenes.json'), { scenes: [{ id: 1 }] });
  assert.deepEqual(read('panorama.json'), { background: 'original' });
  assert.equal(call('put /api/scenes', '', { scenes: [{ mid: [], fg: [] }] }).code, 200);
  assert.equal(call('put /api/panorama', '', { background: '' }).code, 200);
});

test('named saves take both documents from the same tab and reject deleted targets', t => {
  const { call, write, read } = fixture(t);
  const save = 'post /api/presets/:name/save';
  write('scenes.demo.json', { scenes: [], slug: 'public' });
  write('scenes.json', { name: 'other', scenes: [] });
  write('panorama.json', { background: 'other' });
  const doc = { scenes: { scenes: [{ id: 8 }] }, panorama: { background: 'new' } };
  assert.equal(call(save, 'deleted', doc).code, 404);
  assert.equal(call(save, 'demo', { scenes: doc.scenes }).code, 422);
  assert.equal(read('scenes.json').name, 'other');
  assert.equal(call(save, 'demo', doc).code, 200);
  assert.deepEqual(read('scenes.demo.json'), { scenes: [{ id: 8 }], slug: 'public' });
  assert.deepEqual(read('panorama.demo.json'), { background: 'new' });
  assert.deepEqual(read('panorama.json'), read('panorama.demo.json'));
  assert.deepEqual(read('scenes.json'), read('scenes.demo.json'));
});

test('project names and custom public URLs share one namespace', t => {
  const { call, write, read } = fixture(t);
  write('scenes.a.json', { scenes: [], slug: 'public-url' });
  write('scenes.b.json', { scenes: [] });
  const set = 'post /api/presets/:name/set-slug';
  assert.equal(call(set, 'b', { slug: 'Public URL' }).code, 409);
  assert.equal(call(set, 'b', { slug: 'a' }).code, 409);
  assert.equal(call(set, 'a', { slug: 'public-url' }).code, 200);
  assert.equal(call('post /api/presets/:name/create', 'public-url').code, 409);
  assert.equal(call('post /api/presets/:name/save', 'public-url').code, 409);
  assert.equal(read('scenes.b.json').slug, undefined);
  assert.equal(call(set, 'b', { slug: 'Available URL' }).data.slug, 'available-url');
});

test('missing Python workers do not crash the server or respond twice', t => {
  const { EventEmitter } = require('node:events');
  const workers = [];
  const { startup, write, call } = fixture(t, {
    child_process: { spawn() {
      const proc = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
      workers.push(proc);
      return proc;
    } },
  });
  write('uploads/sample.png', {});
  startup[0]();
  const response = call('post /api/remove-bg', '', { src: '/uploads/sample.png' });
  assert.equal(workers.length, 2);
  for (const worker of workers) {
    worker.emit('error', new Error('spawn failed'));
    worker.emit('close', -2);
  }
  assert.equal(response.code, 503);
});

test('large cached thumbnail queues skip existing files without recursive calls', t => {
  let checks = 0;
  const { startup } = fixture(t, {
    fs: {
      ...fs,
      existsSync() { checks++; return true; },
      readdirSync(dir) {
        return dir.endsWith('uploads') ? Array.from({ length: 15000 }, (_, i) => i + '.png') : [];
      },
    },
  });
  checks = 0;
  startup[0]();
  assert.equal(checks, 15000);
});

test('library scans thumbnails once and keeps PNG categories and uploads', t => {
  let lookups = 0;
  let scans = 0;
  const entry = (name, dir = false) => ({ name, isDirectory: () => dir, isFile: () => !dir });
  const { call } = fixture(t, {
    fs: {
      ...fs,
      existsSync() { lookups++; return true; },
      readdirSync(dir) {
        switch (path.basename(dir)) {
          case 'uploads': return ['photo.jpg', 'ignore.txt'];
          case 'thumbs': {
            scans++;
            const src = path.join(path.dirname(dir), 'uploads', 'photo.jpg');
            return [src.replace(/[^a-zA-Z0-9._-]/g, '_') + '.webp'];
          }
          case 'art': return [entry('PNG', true), entry('ignore.png')];
          case 'PNG': return [entry('star.PNG'), entry('ignore.txt')];
          default: return [entry('art', true)];
        }
      },
    },
  });
  lookups = 0;
  const items = call('get /api/library', '').data;
  assert.equal(lookups, 0);
  assert.equal(scans, 1);
  assert.equal(items.length, 2);
  assert.equal(items[0].category, 'art');
  assert.equal(items[0].subcat, 'PNG');
  assert.equal(items[0].thumb, null);
  assert.equal(items[1].path, '/uploads/photo.jpg');
  assert.match(items[1].thumb, /^\/thumbs\//);
});

test('redirected downloads keep their extension and appear in the library', async t => {
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const { call } = fixture(t, {
    https: { get(url, callback) {
      const redirect = url.pathname === '/start';
      const response = Object.assign(Readable.from(['image']), {
        statusCode: redirect ? 302 : 200, headers: redirect ? { location: '/photo.PNG?q=1' } : {},
      });
      callback(response);
      return new EventEmitter();
    } },
  });
  const result = await new Promise(resolve => {
    const res = call('post /api/image-fetch', '', {
      url: 'https://example.invalid/start', filename: 'custom',
    }, () => resolve(res));
  });
  assert.equal(result.code, 200);
  assert.match(result.data.path, /_custom\.png$/);
  assert.equal(call('get /api/library', '').data[0].path, result.data.path);
});

test('failed upstream responses leave no library entry', t => {
  const { EventEmitter } = require('node:events');
  const { call } = fixture(t, {
    https: { get(url, callback) {
      callback({ statusCode: 404, resume() {} });
      return new EventEmitter();
    } },
  });
  assert.equal(call('post /api/image-fetch', '', { url: 'https://example.invalid/a.png' }).code, 502);
  assert.equal(call('get /api/library', '').data.length, 0);
});
