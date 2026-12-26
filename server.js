const { pipeline } = require('node:stream');
const express  = require('express');
const multer   = require('multer');
const fs       = require('fs');
const path     = require('path');
const https    = require('https');
const http     = require('http');
const { spawn } = require('child_process');

// Load .env if present (no dotenv dependency needed)
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8')
    .split('\n').forEach(line => {
      const m = line.match(/^([A-Z_]+)\s*=\s*(.+)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
    });
} catch (_) {}

const app  = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;

const ADMIN_USER = process.env.ADMIN_USER || 'timelineAdmin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'hwbUNWHqR9N4mT';

function basicAuth(req, res, next) {
  const header = req.headers['authorization'];
  if (!header || !header.startsWith('Basic ')) {
    res.set('WWW-Authenticate', 'Basic realm="Timeline Admin"');
    return res.status(401).send('Unauthorized');
  }
  const [user, pass] = Buffer.from(header.slice(6), 'base64').toString().split(':');
  if (user === ADMIN_USER && pass === ADMIN_PASS) return next();
  res.set('WWW-Authenticate', 'Basic realm="Timeline Admin"');
  return res.status(401).send('Unauthorized');
}
const SCENES_FILE = path.join(ROOT, 'scenes.json');
const PANORAMA_FILE = path.join(ROOT, 'panorama.json');
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const THUMBS_DIR  = path.join(ROOT, 'thumbs');

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR);
if (!fs.existsSync(THUMBS_DIR))  fs.mkdirSync(THUMBS_DIR);

// ── Middleware ──────────────────────────────────────────────
app.use(express.json({ limit: '20mb' }));
app.use(express.static(ROOT));
app.use('/uploads', express.static(UPLOADS_DIR));
app.use('/thumbs',  express.static(THUMBS_DIR));

// ── Thumbnail generation (Pillow) ───────────────────────────
const THUMB_PY = `
import sys, os
from PIL import Image
src, dst, size = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    img = Image.open(src)
    img.thumbnail((size, size * 4), Image.LANCZOS)
    img.save(dst, 'WEBP', quality=72, method=4)
except Exception as e:
    sys.exit(1)
`;

function thumbName(filePath) {
  return filePath.replace(/[^a-zA-Z0-9._-]/g, '_') + '.webp';
}

const LIBRARY_ROOT = path.join(ROOT, 'christmas-nativity-vector-illustrations');

function* libraryImages(dir = LIBRARY_ROOT, prefix = '') {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) {
      yield* libraryImages(path.join(dir, entry.name), relative + '/');
    } else if (entry.isFile() && /\.png$/i.test(entry.name) && relative.includes('/PNG/')) {
      yield relative;
    }
  }
}

// Pre-generate missing thumbnails in background after startup
function pregenAllThumbs() {
  const files = Array.from(libraryImages(), file => path.join(LIBRARY_ROOT, file));
  try { fs.readdirSync(UPLOADS_DIR).filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f)) // skip svg
    .forEach(f => files.push(path.join(UPLOADS_DIR, f))); } catch {}

  let i = 0;
  let unavailable = false;
  function next() {
    while (!unavailable && i < files.length) {
      const file = files[i++];
      const dest = path.join(THUMBS_DIR, thumbName(file));
      if (fs.existsSync(dest)) continue;
      const proc = spawn('python3', ['-c', THUMB_PY, file, dest, '140']);
      proc.once('error', () => {
        if (!unavailable) console.error('Cannot start Python thumbnail worker');
        unavailable = true;
      });
      proc.once('close', next);
      return;
    }
  }
  // Run 4 workers in parallel
  for (let w = 0; w < 4; w++) next();
}
setTimeout(pregenAllThumbs, 3000);

// ── Multer (file uploads) ───────────────────────────────────
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename:    (_req, file, cb) => {
    const safe = file.originalname.replace(/[^\w.-]/g, '_');
    cb(null, Date.now() + '_' + safe);
  },
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

// ── API: scenes ─────────────────────────────────────────────
// Default project shown at root URL (no ?p= param)
const HOME_PROJECT = process.env.HOME_PROJECT || 'spiritual';

function objectList(value) {
  return Array.isArray(value) && value.every(item => item && typeof item === 'object' && !Array.isArray(item));
}

function validScenes(data) {
  return objectList(data?.scenes) && data.scenes.every(scene =>
    ['elements', 'mid', 'fg'].every(key => scene[key] == null || objectList(scene[key])));
}

function validPanorama(data) {
  return data && typeof data === 'object' && !Array.isArray(data)
    && ['background', 'bg', 'elements', 'clickAreas'].some(key => key in data)
    && ['elements', 'clickAreas'].every(key => data[key] === undefined || objectList(data[key]));
}

app.get('/api/scenes', (_req, res) => {
  try {
    res.json(JSON.parse(fs.readFileSync(SCENES_FILE, 'utf8')));
  } catch (e) {
    if (e.code === 'ENOENT') return res.json({ scenes: [] });
    res.status(500).json({ error: 'Cannot read scenes' });
  }
});

// Public config (home project name etc.)
app.get('/api/config', (_req, res) => {
  res.json({ homeProject: HOME_PROJECT });
});

// Read-only: scenes for a specific preset (doesn't change active)
app.get('/api/scenes/:name', (req, res) => {
  const name = req.params.name.replace(/[^a-z0-9_-]/gi, '');
  const file = path.join(ROOT, `scenes.${name}.json`);
  try {
    res.json(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    res.status(404).json({ error: 'Project not found', name });
  }
});

app.put('/api/scenes', basicAuth, (req, res) => {
  if (!validScenes(req.body)) return res.status(400).json({ error: 'Invalid scenes document' });
  try {
    fs.writeFileSync(SCENES_FILE, JSON.stringify(req.body, null, 2), 'utf8');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── API: panorama ───────────────────────────────────────────
const emptyPanorama = { name: '', background: '', elements: [], clickAreas: [] };

app.get('/api/panorama', (_req, res) => {
  try {
    res.json(JSON.parse(fs.readFileSync(PANORAMA_FILE, 'utf8')));
  } catch (e) {
    if (e.code === 'ENOENT') return res.json(emptyPanorama);
    res.status(500).json({ error: 'Cannot read panorama' });
  }
});

// Read-only: panorama for a specific preset
app.get('/api/panorama/:name', (req, res) => {
  const name = req.params.name.replace(/[^a-z0-9_-]/gi, '');
  const file = path.join(ROOT, `panorama.${name}.json`);
  try {
    res.json(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) {
    if (e.code === 'ENOENT') return res.json(emptyPanorama);
    res.status(500).json({ error: 'Cannot read panorama' });
  }
});

app.put('/api/panorama', basicAuth, (req, res) => {
  if (!validPanorama(req.body)) return res.status(400).json({ error: 'Invalid panorama document' });
  try {
    fs.writeFileSync(PANORAMA_FILE, JSON.stringify(req.body, null, 2), 'utf8');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── API: upload image ───────────────────────────────────────
app.post('/api/upload', basicAuth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  res.json({ path: '/uploads/' + req.file.filename, name: req.file.originalname });
});

// ── API: browse library ─────────────────────────────────────
app.get('/api/library', (_req, res) => {
  const results = Array.from(libraryImages(), relative => {
    const [category, subcat] = relative.split('/');
    return {
      name: path.basename(relative),
      path: 'christmas-nativity-vector-illustrations/' + relative,
      category, subcat,
    };
  });

  // Also include uploaded files
  try {
    const uploads = fs.readdirSync(UPLOADS_DIR)
      .filter(f => /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(f))
      .map(f => ({ name: f, path: '/uploads/' + f, category: 'Загруженные', subcat: '' }));
    results.push(...uploads);
  } catch {}

  // Attach thumb paths (use pre-generated if available)
  const thumbnails = new Set(fs.readdirSync(THUMBS_DIR));
  const withThumbs = results.map(item => {
    const absPath = path.join(ROOT, item.path.replace(/^\//, ''));
    const tFile   = thumbName(absPath);
    const thumb   = thumbnails.has(tFile) ? '/thumbs/' + tFile : null;
    return { ...item, thumb };
  });

  res.json(withThumbs);
});

// ── API: presets (scenes.*.json files) ──────────────────────
// Helper: generate a URL-safe slug from a string
function toSlug(str) {
  return str.toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    || 'project';
}

app.get('/api/presets', (_req, res) => {
  const files = fs.readdirSync(ROOT)
    .filter(f => /^scenes\..+\.json$/.test(f))
    .map(f => {
      const name = f.replace(/^scenes\./, '').replace(/\.json$/, '');
      let title = name, sceneCount = 0, thumb = null, slug = name;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
        if (data.name) title = data.name;
        if (data.slug) slug = data.slug;
        if (Array.isArray(data.scenes)) {
          sceneCount = data.scenes.length;
          const firstBg = data.scenes.find(s => s.bg && !s.bg_video);
          if (firstBg) thumb = firstBg.bg;
        }
      } catch {}
      return { name, file: f, title, sceneCount, thumb, slug };
    });
  res.json(files);
});

function findProject(slug, exclude) {
  const files = fs.readdirSync(ROOT).filter(f => /^scenes\..+\.json$/.test(f));
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
      const name = f.replace(/^scenes\./, '').replace(/\.json$/, '');
      const fileSlug = data.slug || name;
      if (name !== exclude && (fileSlug === slug || name === slug)) {
        return { preset: name, slug: fileSlug, title: data.name || name };
      }
    } catch {}
  }
  return null;
}

app.get('/api/resolve-slug/:slug', (req, res) => {
  const slug = req.params.slug.replace(/[^a-z0-9_-]/gi, '-').toLowerCase();
  const project = findProject(slug, null);
  if (project) return res.json(project);
  res.status(404).json({ error: 'Not found', slug });
});

// Set a custom slug for a preset
app.post('/api/presets/:name/set-slug', basicAuth, (req, res) => {
  const safeName = req.params.name.replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
  if (typeof req.body?.slug !== 'string') return res.status(400).json({ error: 'Invalid slug' });
  const raw = req.body.slug.trim();
  const slug = raw ? toSlug(raw) : safeName;
  if (findProject(slug, safeName)) return res.status(409).json({ error: 'Public URL in use' });
  const file = path.join(ROOT, `scenes.${safeName}.json`);
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.slug = slug;
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    res.json({ ok: true, slug });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// The public URL belongs to the destination, independently of the working copy.
function snapshotScenes(destination, active = JSON.parse(fs.readFileSync(SCENES_FILE, 'utf8'))) {
  if (!validScenes(active)) throw new Error('Invalid scenes document');
  delete active.slug;
  if (fs.existsSync(destination)) {
    const saved = JSON.parse(fs.readFileSync(destination, 'utf8'));
    if (saved.slug) active.slug = saved.slug;
  }
  fs.writeFileSync(destination, JSON.stringify(active, null, 2));
}

app.post('/api/presets/:name/load', basicAuth, (req, res) => {
  const scenesFile = path.join(ROOT, `scenes.${req.params.name}.json`);
  if (!fs.existsSync(scenesFile)) return res.status(404).json({ error: 'Not found' });
  try {
    const panoFile = path.join(ROOT, `panorama.${req.params.name}.json`);
    const scenes = JSON.parse(fs.readFileSync(scenesFile, 'utf8'));
    const panorama = fs.existsSync(panoFile) ? JSON.parse(fs.readFileSync(panoFile, 'utf8')) : emptyPanorama;
    if (!validScenes(scenes) || !validPanorama(panorama)) {
      return res.status(422).json({ error: 'Invalid project data' });
    }
    // Auto-save the previous project before switching (if provided)
    const prev = (req.body && req.body.prev || '').replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
    if (prev && prev !== req.params.name) {
      const prevScenes = path.join(ROOT, `scenes.${prev}.json`);
      const prevPano   = path.join(ROOT, `panorama.${prev}.json`);
      if (fs.existsSync(SCENES_FILE))   snapshotScenes(prevScenes);
      if (fs.existsSync(PANORAMA_FILE)) fs.copyFileSync(PANORAMA_FILE, prevPano);
    }
    fs.writeFileSync(SCENES_FILE, JSON.stringify(scenes, null, 2));
    fs.writeFileSync(PANORAMA_FILE, JSON.stringify(panorama, null, 2));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/presets/:name/save', basicAuth, (req, res) => {
  const scenesFile = path.join(ROOT, `scenes.${req.params.name}.json`);
  try {
    // The editor sends both documents together. A bodyless CLI save snapshots the working files.
    const fromEditor = req.body && Object.keys(req.body).length > 0;
    if (fromEditor && !fs.existsSync(scenesFile)) {
      return res.status(404).json({ error: 'Project no longer exists' });
    }
    if (!fromEditor && !fs.existsSync(scenesFile) && findProject(req.params.name, null)) {
      return res.status(409).json({ error: 'Public URL in use' });
    }
    const scenes = fromEditor ? req.body.scenes : JSON.parse(fs.readFileSync(SCENES_FILE, 'utf8'));
    const panorama = fromEditor ? req.body.panorama : JSON.parse(fs.readFileSync(PANORAMA_FILE, 'utf8'));
    if (!validScenes(scenes) || !validPanorama(panorama)) {
      return res.status(422).json({ error: 'Invalid project data' });
    }
    snapshotScenes(scenesFile, scenes);
    const panoFile = path.join(ROOT, `panorama.${req.params.name}.json`);
    fs.writeFileSync(panoFile, JSON.stringify(panorama, null, 2));
    if (fromEditor) {
      fs.copyFileSync(scenesFile, SCENES_FILE);
      fs.copyFileSync(panoFile, PANORAMA_FILE);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Save only panorama to a named preset file
app.post('/api/presets/:name/save-panorama', basicAuth, (req, res) => {
  const safeName = req.params.name.replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
  const destFile = path.join(ROOT, `panorama.${safeName}.json`);
  try {
    fs.copyFileSync(PANORAMA_FILE, destFile);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/presets/:name/create', basicAuth, (req, res) => {
  const safeName = req.params.name.replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
  if (!safeName) return res.status(400).json({ error: 'Invalid name' });
  const scenesFile = path.join(ROOT, `scenes.${safeName}.json`);
  const panoFile = path.join(ROOT, `panorama.${safeName}.json`);
  if (fs.existsSync(scenesFile) || fs.existsSync(panoFile) || findProject(safeName, null)) {
    return res.status(409).json({ error: 'Project already exists' });
  }
  try {
    // Copy current scenes.json as the new preset (or create blank)
    if (fs.existsSync(SCENES_FILE)) {
      snapshotScenes(scenesFile);
    } else {
      fs.writeFileSync(scenesFile, JSON.stringify({ name: req.params.name, scenes: [] }));
    }
    if (fs.existsSync(PANORAMA_FILE)) {
      fs.copyFileSync(PANORAMA_FILE, panoFile);
    }
    res.json({ ok: true, name: safeName });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/presets/:name', basicAuth, (req, res) => {
  const safeName = req.params.name.replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
  try {
    const sf = path.join(ROOT, `scenes.${safeName}.json`);
    const pf = path.join(ROOT, `panorama.${safeName}.json`);
    if (fs.existsSync(sf)) fs.unlinkSync(sf);
    if (fs.existsSync(pf)) fs.unlinkSync(pf);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Public project URLs (/p/:slug) ──────────────────────────
app.get('/p/:slug', (_req, res) => {
  res.sendFile(path.join(ROOT, 'index.html'));
});

// ── Admin panel ─────────────────────────────────────────────
// /admin → project picker; /admin/editor → editor
app.get('/admin', basicAuth, (_req, res) => {
  res.sendFile(path.join(ROOT, 'projects.html'));
});
app.get('/admin/editor', basicAuth, (_req, res) => {
  res.sendFile(path.join(ROOT, 'admin.html'));
});

// ── API: remove background (AI) ────────────────────────────
app.post('/api/remove-bg', basicAuth, (req, res) => {
  const { src, model = 'u2net', points, rect } = req.body;
  if (!src) return res.status(400).json({ error: 'src required' });

  const inputPath = path.join(ROOT, src.replace(/^\//, ''));
  if (!fs.existsSync(inputPath)) return res.status(404).json({ error: 'File not found: ' + src });

  const base    = path.basename(inputPath, path.extname(inputPath)).replace(/_no_bg.*$/, '');
  const outName = base + '_no_bg_' + Date.now() + '.webp';
  const outPath = path.join(UPLOADS_DIR, outName);

  const args = [path.join(ROOT, 'remove_bg.py'), inputPath, '--output', outPath, '--model', model];
  if (points) points.split(';').filter(Boolean).forEach(p => args.push('--point', p.trim()));
  if (rect)   args.push('--rect', rect.trim());

  let stderr = '';
  const proc = spawn('python3', args, { cwd: ROOT });
  let failedToStart = false;
  proc.once('error', () => {
    failedToStart = true;
    res.status(503).json({ error: 'Cannot start background removal worker' });
  });
  proc.stderr.on('data', d => { stderr += d; });
  proc.once('close', code => {
    if (failedToStart) return;
    if (code !== 0 || !fs.existsSync(outPath))
      return res.status(500).json({ error: stderr.split('\n').filter(Boolean).pop() || 'Failed' });
    res.json({ ok: true, path: '/uploads/' + outName });
  });
});

// ── API: image search (Pexels / Pixabay proxy) ─────────────
app.get('/api/image-search', (_req, res) => {
  const { q: term, source: provider, limit: count, per_page, page: number, image_type } = _req.query;
  if ([term, provider, count, per_page, number, image_type].some(v => v !== undefined && typeof v !== 'string')) {
    return res.status(400).json({ error: 'Expected single search parameters' });
  }
  const q = String(term || '').trim();
  const source = String(provider || 'pexels').toLowerCase();
  const limit = Number(count ?? per_page ?? 80);
  const page = Number(number ?? 1);
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(page) || page < 1) {
    return res.status(400).json({ error: 'Expected positive page and limit' });
  }
  if (!['pexels', 'pixabay'].includes(source)) {
    return res.status(400).json({ error: 'Unknown search source' });
  }
  if (!q) return res.status(400).json({ error: 'q required' });

  if (source === 'pixabay') {
    const key = process.env.PIXABAY_API_KEY;
    if (!key) return res.status(503).json({ error: 'PIXABAY_API_KEY not set' });
    const imgType = ['all','photo','illustration','vector'].includes(String(image_type)) ? image_type : 'all';
    const url = `https://pixabay.com/api/?key=${key}&q=${encodeURIComponent(q)}&image_type=${imgType}&per_page=${Math.min(limit, 80)}&page=${page}&safesearch=true`;
    _httpsGet(url, {}, (err, data) => {
      if (err) return res.status(502).json({ error: err });
      const hits = (data.hits || []).map(h => ({
        id: h.id, src: h.largeImageURL, url: h.largeImageURL, thumb: h.webformatURL,
        width: h.imageWidth, height: h.imageHeight,
        description: h.tags, author: h.user, source: 'pixabay', page_url: h.pageURL,
      }));
      res.json({ source: 'pixabay', query: q, results: hits });
    });

  } else {
    const key = process.env.PEXELS_API_KEY;
    if (!key) return res.status(503).json({ error: 'PEXELS_API_KEY not set' });
    const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(q)}&per_page=${Math.min(limit, 80)}&page=${page}`;
    _httpsGet(url, { Authorization: key }, (err, data) => {
      if (err) return res.status(502).json({ error: err });
      const photos = (data.photos || []).map(p => ({
        id: p.id, url: p.src.large2x || p.src.large || p.src.original,
        thumb: p.src.medium, width: p.width, height: p.height,
        description: p.alt || '', author: p.photographer,
        source: 'pexels', page_url: p.url,
      }));
      res.json({ source: 'pexels', query: q, results: photos });
    });
  }
});

function _httpsGet(url, headers, cb) {
  const mod = url.startsWith('https') ? https : http;
  const opts = Object.assign(require('url').parse(url), { headers });
  let raw = '';
  mod.get(opts, r => {
    r.on('data', c => raw += c);
    r.on('end', () => {
      try { cb(null, JSON.parse(raw)); }
      catch(e) { cb('Invalid JSON from upstream'); }
    });
  }).on('error', e => cb(e.message));
}

// ── API: fetch remote image → uploads ──────────────────────
app.post('/api/image-fetch', basicAuth, (req, res) => {
  const { url, filename } = req.body;
  if (typeof url !== 'string' || (filename != null && typeof filename !== 'string')) {
    return res.status(400).json({ error: 'Invalid image request' });
  }

  function download(address, redirects = 0) {
    if (redirects > 5) return res.status(502).json({ error: 'Too many redirects' });
    const parsed = new URL(address);
    const transport = parsed.protocol === 'https:' ? https : http;
    let received = false;
    const request = transport.get(parsed, response => {
      received = true;
      const status = response.statusCode;
      if (status !== 200) {
        response.resume();
        if (status >= 300 && status < 400 && response.headers.location) {
          try {
            return download(new URL(response.headers.location, parsed), redirects + 1);
          } catch {
            return res.status(502).json({ error: 'Invalid redirect' });
          }
        }
        return res.status(502).json({ error: `Upstream returned ${status}` });
      }
      const ext = parsed.pathname.match(/\.(jpg|jpeg|png|webp|gif)$/i)?.[0].toLowerCase() || '.jpg';
      const safe = (filename || path.basename(parsed.pathname)).replace(/[^\w.-]/g, '_').replace(/\.[^.]+$/, '');
      const outName = Date.now() + '_' + safe + ext;
      const outPath = path.join(UPLOADS_DIR, outName);
      pipeline(response, fs.createWriteStream(outPath), error => {
        if (error) {
          fs.unlink(outPath, () => {});
          return res.status(502).json({ error: 'Image download failed' });
        }
        res.json({ ok: true, path: '/uploads/' + outName });
      });
    });
    function requestError() {
      if (!received) res.status(502).json({ error: 'Image request failed' });
    }
    request.once('error', requestError);
  }
  try {
    download(url);
  } catch {
    res.status(400).json({ error: 'Invalid image URL' });
  }
});

// ── API: name image with Azure OpenAI vision ────────────────
app.post('/api/name-image', basicAuth, async (req, res) => {
  const { imageBase64 } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'No image' });

  const AZURE_KEY      = process.env.AZURE_API_KEY;
  const AZURE_BASE     = process.env.AZURE_BASE_URL;
  const AZURE_MODEL    = process.env.AZURE_MODEL;

  const payload = JSON.stringify({
    model: AZURE_MODEL,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this image in 3-5 English words suitable as a filename. Only output the words, lowercase, separated by underscores. No punctuation. Examples: angel_in_light, warrior_with_sword, nativity_scene_star.' },
        { type: 'image_url', image_url: { url: imageBase64 } }
      ]
    }],
    max_tokens: 30
  });

  try {
    const url = new URL(AZURE_BASE + '/chat/completions');
    const result = await new Promise((resolve, reject) => {
      const options = {
        hostname: url.hostname,
        path:     url.pathname + url.search,
        method:   'POST',
        headers:  {
          'Content-Type':   'application/json',
          'api-key':        AZURE_KEY,
          'Authorization':  'Bearer ' + AZURE_KEY,
          'Content-Length': Buffer.byteLength(payload),
        },
      };
      const r = https.request(options, resp => {
        let body = '';
        resp.on('data', c => body += c);
        resp.on('end', () => resolve({ status: resp.statusCode, body }));
      });
      r.on('error', reject);
      r.write(payload);
      r.end();
    });
    const data = JSON.parse(result.body);
    const raw  = (data.choices?.[0]?.message?.content || '').trim();
    const name = raw.replace(/[^a-z0-9_]/gi, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').toLowerCase() || 'edited_image';
    res.json({ name });
  } catch (e) {
    res.json({ name: 'edited_image' });
  }
});

// ── API: AI Image Generation (MAI-Image-2 via Azure) ────────
app.post('/api/generate-image', basicAuth, async (req, res) => {
  const { prompt, size = '1024x1024', n = 1 } = req.body;
  if (!prompt) return res.status(400).json({ error: 'prompt required' });

  const apiKey = process.env.AZURE_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'AZURE_API_KEY not set' });

  const body = JSON.stringify({ prompt, size, n, model: 'MAI-Image-2' });

  const options = {
    hostname: 'dmytropopravkin-0944-resource.openai.azure.com',
    path: '/openai/v1/images/generations',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey,
      'Content-Length': Buffer.byteLength(body),
    },
  };

  const request = https.request(options, (response) => {
    let data = '';
    response.on('data', chunk => data += chunk);
    response.on('end', () => {
      try {
        const json = JSON.parse(data);
        if (json.error) return res.status(502).json({ error: json.error.message });

        const item = json.data?.[0];
        if (!item) return res.status(502).json({ error: 'No image in response' });

        if (item.b64_json) {
          // Save to uploads and return URL
          const filename = `ai_${Date.now()}.png`;
          const filepath = path.join(UPLOADS_DIR, filename);
          fs.writeFileSync(filepath, Buffer.from(item.b64_json, 'base64'));
          res.json({ url: `/uploads/${filename}`, filename });
        } else if (item.url) {
          res.json({ url: item.url });
        } else {
          res.status(502).json({ error: 'Unknown response format', raw: json });
        }
      } catch (e) {
        res.status(502).json({ error: 'Parse error', raw: data.slice(0, 200) });
      }
    });
  });

  request.on('error', e => res.status(502).json({ error: e.message }));
  request.write(body);
  request.end();
});

// ── API: delete uploaded file ────────────────────────────
app.post('/api/delete-upload', basicAuth, (req, res) => {
  const { path: filePath } = req.body;
  if (!filePath) return res.status(400).json({ error: 'path required' });
  // Only allow deleting from /uploads/
  const safeName = path.basename(filePath);
  const absPath = path.join(UPLOADS_DIR, safeName);
  if (!absPath.startsWith(UPLOADS_DIR + path.sep) && absPath !== UPLOADS_DIR) {
    return res.status(400).json({ error: 'invalid path' });
  }
  try {
    if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
    // Also remove thumb if exists
    const tFile = path.join(THUMBS_DIR, thumbName(absPath));
    if (fs.existsSync(tFile)) fs.unlinkSync(tFile);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── API: save recolored SVG ─────────────────────────────
app.post('/api/save-svg', basicAuth, (req, res) => {
  const { content, originalPath } = req.body;
  if (!content) return res.status(400).json({ error: 'content required' });
  const base = path.basename((originalPath || 'image').replace(/\.[^.]+$/, ''));
  const filename = base + '_recolored_' + Date.now() + '.svg';
  const filepath = path.join(UPLOADS_DIR, filename);
  try {
    fs.writeFileSync(filepath, content, 'utf8');
    res.json({ path: '/uploads/' + filename });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`\n✦  Таймлайн:  http://localhost:${PORT}`);
  console.log(`✦  Админка:   http://localhost:${PORT}/admin\n`);
});
