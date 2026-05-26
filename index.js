'use strict';

/**
 * Letterboxd -> Stremio Addon v5
 * - Letterboxd listeleri (Puppeteer ile Cloudflare bypass)
 * - TMDB kataloglari (Popular, Top Rated, Now Playing, Trending)
 */

const express   = require('express');
const cors      = require('cors');
const https     = require('https');
const puppeteer = require('puppeteer');

const app  = express();
const PORT = process.env.PORT || 7000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Puppeteer ─────────────────────────────────────────────────────────────────

let browser = null;

async function getBrowser() {
  if (browser && browser.connected) return browser;
  console.log('[Browser] Puppeteer baslatiliyor...');
  const opts = {
    headless: 'new',
    args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-gpu','--single-process'],
  };
  if (process.env.PUPPETEER_EXECUTABLE_PATH) opts.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  browser = await puppeteer.launch(opts);
  console.log('[Browser] Hazir.');
  return browser;
}

async function fetchPage(url, timeoutMs = 30000) {
  const b    = await getBrowser();
  const page = await b.newPage();
  try {
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36');
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    await page.setRequestInterception(true);
    page.on('request', req => {
      if (['image','font','stylesheet','media'].includes(req.resourceType())) req.abort();
      else req.continue();
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => !document.title.includes('Just a moment'), { timeout: 15000 }).catch(() => {});
    return await page.content();
  } finally {
    await page.close();
  }
}

// ── Letterboxd Parser ─────────────────────────────────────────────────────────

function parseListPage(html) {
  const films = [];
  const re = /data-item-name="([^"]+)"[^>]*data-item-slug="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const rawName   = m[1];
    const slug      = m[2];
    const yearMatch = rawName.match(/\((\d{4})\)$/);
    const year      = yearMatch ? parseInt(yearMatch[1]) : null;
    const name      = (yearMatch ? rawName.slice(0, rawName.lastIndexOf('(')).trim() : rawName)
      .replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#039;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>');
    if (slug && name) films.push({ slug, name, year });
  }
  const seen = new Set();
  const unique = films.filter(f => { if (seen.has(f.slug)) return false; seen.add(f.slug); return true; });
  const hasNext  = html.includes('class="next"') || html.includes('rel="next"');
  const listTitle = html.split('<title>')[1]?.split('•')[0]?.trim() || 'Letterboxd List';
  console.log(`[Parser] ${unique.length} film, hasNext=${hasNext}`);
  if (unique.length > 0) console.log(`[Parser] Ilk: "${unique[0].name}" (${unique[0].year})`);
  return { films: unique, hasNext, listTitle };
}

async function scrapeList(listUrl) {
  const url = listUrl.trim().replace(/\/+$/, '');
  const allFilms = [];
  let listTitle = 'Letterboxd List';

  for (let page = 1; page <= 20; page++) {
    const pageUrl = page === 1 ? url + '/' : url + `/page/${page}/`;
    console.log(`[Scraper] Sayfa ${page}: ${pageUrl}`);
    const html = await fetchPage(pageUrl);
    if (html.includes("can't find the page") || html.includes('Not Found')) break;
    const result = parseListPage(html);
    if (page === 1) listTitle = result.listTitle;
    if (result.films.length === 0) break;
    allFilms.push(...result.films);
    console.log(`[Scraper] Sayfa ${page}: ${result.films.length} film (toplam: ${allFilms.length})`);
    if (!result.hasNext) break;
    await new Promise(r => setTimeout(r, 1500));
  }

  const seen = new Set();
  const unique = allFilms.filter(f => { if (seen.has(f.slug)) return false; seen.add(f.slug); return true; });
  console.log(`[Scraper] Tamamlandi: ${unique.length} film, "${listTitle}"`);
  return { films: unique, listTitle };
}

// ── TMDB ──────────────────────────────────────────────────────────────────────

function tmdbFetch(path, apiKey) {
  const isBearer = apiKey && apiKey.startsWith('eyJ');
  const url = `https://api.themoviedb.org/3${path}` +
    (path.includes('?') ? '&' : '?') +
    (isBearer ? 'language=en-US' : `api_key=${apiKey}&language=en-US`);
  return new Promise((resolve, reject) => {
    const opts = {
      headers: { 'Accept': 'application/json', ...(isBearer ? { 'Authorization': `Bearer ${apiKey}` } : {}) },
      timeout: 10000,
    };
    https.get(url, opts, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          if (res.statusCode === 401) return reject(new Error('TMDB_AUTH_FAILED'));
          if (res.statusCode >= 400) return reject(new Error(`TMDB ${res.statusCode}`));
          resolve(body);
        } catch (e) { reject(e); }
      });
      res.on('error', reject);
    }).on('error', reject).on('timeout', function() { this.destroy(); reject(new Error('TMDB timeout')); });
  });
}

async function tmdbSearch(title, year, apiKey) {
  const res = await tmdbFetch(`/search/movie?query=${encodeURIComponent(title)}${year ? `&year=${year}` : ''}&include_adult=false`, apiKey);
  const results = res.results || [];
  if (!results.length) return null;
  return year ? results.find(r => r.release_date?.startsWith(String(year))) || results[0] : results[0];
}

async function letterboxdScrapeImdbId(slug) {
  const url = `https://letterboxd.com/film/${slug}/`;
  console.log(`[Letterboxd] Scraping IMDB ID for slug: ${slug}`);
  const html = await fetchPage(url, 15000);
  const m = html.match(/imdb\.com\/title\/(tt\d+)/);
  return m ? m[1] : null;
}

async function tmdbGetDetails(tmdbId, apiKey) {
  const [d, ext] = await Promise.all([
    tmdbFetch(`/movie/${tmdbId}?append_to_response=credits,videos`, apiKey),
    tmdbFetch(`/movie/${tmdbId}/external_ids`, apiKey),
  ]);
  const imdbId    = ext.imdb_id || null;
  const genres    = (d.genres || []).map(g => g.name);
  const cast      = (d.credits?.cast || []).slice(0, 10).map(c => c.name);
  const directors = (d.credits?.crew || []).filter(c => c.job === 'Director').map(c => c.name);
  const trailer   = (d.videos?.results || []).find(v => v.type === 'Trailer' && v.site === 'YouTube');
  return {
    id: imdbId || `tmdb:${tmdbId}`, imdbId, tmdbId: d.id, type: 'movie',
    name: d.title,
    year: d.release_date ? parseInt(d.release_date.slice(0, 4)) : null,
    releaseInfo: d.release_date ? d.release_date.slice(0, 4) : '',
    poster:      d.poster_path   ? `https://image.tmdb.org/t/p/w500${d.poster_path}`   : null,
    background:  d.backdrop_path ? `https://image.tmdb.org/t/p/w1280${d.backdrop_path}` : null,
    description: d.overview || '',
    runtime:     d.runtime ? `${d.runtime} min` : null,
    genres, cast, director: directors,
    imdbRating: d.vote_average ? (Math.round(d.vote_average * 10) / 10).toFixed(1) : null,
    trailerStreams: trailer ? [{ title: 'Trailer', ytId: trailer.key }] : [],
  };
}

async function enrichFilm(film, apiKey) {
  if (!apiKey) return film;
  try {
    // Try with year first, then without year if no match
    let result = await tmdbSearch(film.name, film.year, apiKey);
    if (!result && film.year) {
      console.log(`[TMDB] "${film.name}" year=${film.year} failed, retrying without year`);
      result = await tmdbSearch(film.name, null, apiKey);
    }
    if (result) {
      const details = await tmdbGetDetails(result.id, apiKey);
      console.log(`[TMDB] OK ${details.name} -> ${details.id} poster=${!!details.poster}`);
      return { ...details, slug: film.slug };
    }
    // TMDB gave nothing — scrape IMDB ID directly from Letterboxd film page
    console.log(`[TMDB] "${film.name}" not found, scraping Letterboxd for IMDB ID...`);
    const imdbId = await letterboxdScrapeImdbId(film.slug);
    if (imdbId) {
      console.log(`[Letterboxd] Got IMDB ID ${imdbId} for "${film.name}"`);
      return { ...film, id: imdbId, imdbId };
    }
    console.warn(`[Enrich] "${film.name}" — no TMDB match, no IMDB ID found`);
    return film;
  } catch (e) {
    if (e.message === 'TMDB_AUTH_FAILED') throw e;
    console.warn(`[TMDB] "${film.name}" basarisiz: ${e.message}`);
    return film;
  }
}

// TMDB discovery kataloglari icin direkt film listesi cek
const TMDB_CATALOGS = {
  'tmdb_popular':     { path: '/movie/popular',         name: 'TMDB - Popular Movies' },
  'tmdb_trending':    { path: '/trending/movie/week',   name: 'TMDB - Trending This Week' },
  'tmdb_top_rated':   { path: '/movie/top_rated',       name: 'TMDB - Top Rated Movies' },
  'tmdb_now_playing': { path: '/movie/now_playing',     name: 'TMDB - Now Playing' },
};

async function getTmdbCatalog(catalogId, apiKey, page = 1) {
  const cat = TMDB_CATALOGS[catalogId];
  if (!cat || !apiKey) return [];
  const res = await tmdbFetch(`${cat.path}?page=${page}`, apiKey);
  const results = res.results || [];
  const films = [];
  for (const movie of results.slice(0, 20)) {
    try {
      const details = await tmdbGetDetails(movie.id, apiKey);
      films.push(details);
    } catch (e) {
      console.warn(`[TMDB Catalog] ${movie.title} basarisiz: ${e.message}`);
    }
    await new Promise(r => setTimeout(r, 200));
  }
  return films;
}

// ── Cache ─────────────────────────────────────────────────────────────────────

const listCache  = new Map();
const movieCache = new Map();
const tmdbCatalogCache = new Map();

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function enrichInBackground(listUrl, rawFilms, apiKey) {
  if (!apiKey) return;
  console.log(`[Enricher] ${rawFilms.length} film icin TMDB baslatiliyor...`);
  for (let i = 0; i < rawFilms.length; i++) {
    const film = rawFilms[i];
    if (movieCache.has(film.slug)) { rawFilms[i] = movieCache.get(film.slug); continue; }
    try {
      const enriched = await enrichFilm(film, apiKey);
      movieCache.set(film.slug, enriched);
      rawFilms[i] = enriched;
    } catch (e) {
      if (e.message === 'TMDB_AUTH_FAILED') { console.error('[Enricher] TMDB key gecersiz!'); return; }
    }
    await sleep(260);
    if ((i + 1) % 5 === 0 || i === rawFilms.length - 1) {
      const cached = listCache.get(listUrl);
      if (cached) { cached.films = [...rawFilms]; console.log(`[Enricher] ${i + 1}/${rawFilms.length} tamamlandi`); }
    }
  }
  console.log(`[Enricher] Bitti: ${listUrl}`);
}

async function getCatalog(listUrl, apiKey, ttlMs) {
  const cached = listCache.get(listUrl);
  const now    = Date.now();
  if (cached && (now - cached.cachedAt) < ttlMs) return cached;

  console.log(`[Resolver] Scraping: ${listUrl}`);
  const { films: rawFilms, listTitle } = await scrapeList(listUrl);
  rawFilms.reverse(); // en son eklenen en basta
  const films = rawFilms.map(f => movieCache.has(f.slug) ? movieCache.get(f.slug) : f);
  const data  = { films, listTitle, cachedAt: now };
  listCache.set(listUrl, data);
  setImmediate(() => enrichInBackground(listUrl, films, apiKey).catch(console.error));
  return data;
}

async function getTmdbCatalogCached(catalogId, apiKey, ttlMs, skip = 0) {
  const key    = `${catalogId}:${Math.floor(skip / 20) + 1}`;
  const cached = tmdbCatalogCache.get(key);
  const now    = Date.now();
  if (cached && (now - cached.cachedAt) < ttlMs) return cached.films;

  const page  = Math.floor(skip / 20) + 1;
  console.log(`[TMDB Catalog] ${catalogId} sayfa ${page} cekiliyor...`);
  const films = await getTmdbCatalog(catalogId, apiKey, page);
  tmdbCatalogCache.set(key, { films, cachedAt: now });
  return films;
}

// ── Config & Manifest ─────────────────────────────────────────────────────────

function encodeConfig(cfg) { return Buffer.from(JSON.stringify(cfg)).toString('base64url'); }
function decodeConfig(str) {
  try { return JSON.parse(Buffer.from(str, 'base64url').toString()); } catch { return null; }
}

function buildManifest(config) {
  // Letterboxd listeleri
  const lbdCatalogs = (config.lists || []).map((l, i) => ({
    id:    `lbd_${i}`,
    type:  'movie',
    name:  l.name || `Letterboxd List ${i + 1}`,
    extra: [{ name: 'skip', isRequired: false }],
  }));

  // TMDB kataloglari (sadece secilmisler)
  const tmdbCatalogs = (config.tmdbCatalogs || []).map(id => ({
    id,
    type:  'movie',
    name:  TMDB_CATALOGS[id]?.name || id,
    extra: [{ name: 'skip', isRequired: false }],
  }));

  return {
    id:          'community.letterboxd-stremio-v5',
    version:     '5.0.0',
    name:        'Letterboxd + TMDB',
    description: 'Letterboxd listeleri ve TMDB kataloglari',
    logo:        'https://a.ltrbxd.com/logos/letterboxd-mac-icon.png',
    resources:   ['catalog', 'meta'],
    types:       ['movie'],
    catalogs:    [...tmdbCatalogs, ...lbdCatalogs],
    behaviorHints: { adult: false, configurable: true },
  };
}

function toMeta(film) {
  return {
    id:          film.id || `lbd:${film.slug}`,
    type:        'movie',
    name:        film.name,
    poster:      film.poster      || undefined,
    background:  film.background  || undefined,
    description: film.description || undefined,
    releaseInfo: film.releaseInfo || (film.year ? String(film.year) : undefined),
    imdbRating:  film.imdbRating  || undefined,
    genres:      film.genres?.length   ? film.genres   : undefined,
    cast:        film.cast?.length     ? film.cast     : undefined,
    director:    film.director?.length ? film.director : undefined,
    runtime:     film.runtime     || undefined,
    trailerStreams: film.trailerStreams?.length ? film.trailerStreams : undefined,
    behaviorHints: film.id?.startsWith('tt') ? { defaultVideoId: film.id } : undefined,
  };
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.send(getConfigPage()));

app.post('/configure', (req, res) => {
  const tmdbKey      = (req.body.tmdbKey || '').trim();
  const interval     = parseInt(req.body.refreshInterval) || 60;
  const rawLists     = Array.isArray(req.body.lists) ? req.body.lists : [req.body.lists];
  const lists        = rawLists
    .map((url, i) => ({ url: (url||'').trim(), name: (req.body[`name_${i}`]||'').trim() || `List ${i+1}` }))
    .filter(l => l.url.startsWith('http'));

  // Secilen TMDB kataloglari
  const rawTmdb = req.body.tmdbCatalogs || [];
  const tmdbCatalogs = Array.isArray(rawTmdb) ? rawTmdb : [rawTmdb];

  const cfg      = { lists, tmdbKey, refreshInterval: interval, tmdbCatalogs };
  const token    = encodeConfig(cfg);
  const proto    = req.headers['x-forwarded-proto'] || req.protocol;
  const host     = req.get('host');
  const manifest = `${proto}://${host}/${token}/manifest.json`;
  const stremio  = `stremio://${host}/${token}/manifest.json`;
  res.send(getSuccessPage(manifest, stremio, lists, tmdbCatalogs));
});

app.get('/:config/manifest.json', (req, res) => {
  const cfg = decodeConfig(req.params.config);
  if (!cfg) return res.status(400).json({ error: 'invalid config' });
  res.json(buildManifest(cfg));
});

app.get('/:config/catalog/:type/:id.json', async (req, res) => {
  const cfg = decodeConfig(req.params.config);
  if (!cfg) return res.status(400).json({ error: 'invalid config' });
  const { type, id } = req.params;
  if (type !== 'movie') return res.json({ metas: [] });

  const skip  = parseInt(req.query.skip) || 0;
  const ttlMs = (cfg.refreshInterval || 60) * 60 * 1000;

  // TMDB katalog mu?
  if (id.startsWith('tmdb_')) {
    if (!cfg.tmdbKey) return res.json({ metas: [] });
    try {
      const films = await getTmdbCatalogCached(id, cfg.tmdbKey, ttlMs, skip);
      console.log(`[Catalog] ${id}: ${films.length} film`);
      res.set('Cache-Control', 'max-age=300');
      return res.json({ metas: films.map(toMeta) });
    } catch (e) {
      console.error('[Catalog TMDB] HATA:', e.message);
      return res.json({ metas: [] });
    }
  }

  // Letterboxd listesi
  const idx = parseInt(id.replace('lbd_', ''));
  if (isNaN(idx)) return res.json({ metas: [] });
  const listCfg = cfg.lists?.[idx];
  if (!listCfg) return res.json({ metas: [] });

  console.log(`[Catalog] ${listCfg.name} (skip=${skip})`);
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 25000));
  try {
    const data  = await Promise.race([getCatalog(listCfg.url, cfg.tmdbKey, ttlMs), timeout]);
    const films = (data.films || []).slice(skip, skip + 30).map(toMeta);
    console.log(`[Catalog] ${films.length} film donduruldu (toplam: ${data.films.length})`);
    res.set('Cache-Control', 'max-age=120');
    res.json({ metas: films });
  } catch (err) {
    console.error('[Catalog] HATA:', err.message);
    res.set('Cache-Control', 'max-age=10');
    res.json({ metas: [] });
  }
});

app.get('/:config/meta/:type/:id.json', (req, res) => {
  const { id, type } = req.params;
  if (type !== 'movie') return res.json({ meta: null });
  for (const [, data] of listCache) {
    const film = (data.films || []).find(f => (f.id || `lbd:${f.slug}`) === id);
    if (film) return res.json({ meta: toMeta(film) });
  }
  for (const [, data] of tmdbCatalogCache) {
    const film = (data.films || []).find(f => f.id === id);
    if (film) return res.json({ meta: toMeta(film) });
  }
  res.json({ meta: { id, type: 'movie', name: id } });
});

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), lists: listCache.size, movies: movieCache.size });
});

app.get('/debug/html', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.send('?url= parametresi gerekli');
  try {
    const html = await fetchPage(url);
    const itemMatches = (html.match(/data-item-name="([^"]+)"/g) || []).slice(0, 5);
    res.json({
      htmlLength: html.length,
      title: html.split('<title>')[1]?.split('</title>')[0] || '',
      itemMatches,
      snippet: html.slice(Math.max(0, html.indexOf('data-item-name')), html.indexOf('data-item-name') + 500),
    });
  } catch (e) {
    res.json({ error: e.message });
  }
});

// ── HTML Pages ────────────────────────────────────────────────────────────────

function getConfigPage() {
  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Letterboxd + TMDB -> Stremio</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#0d0d14;--card:#161622;--border:#2a2a3d;--green:#00c853;--text:#e0e0f0;--muted:#7070a0}
body{background:var(--bg);color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:2rem}
.wrap{width:100%;max-width:640px}
h1{font-size:2rem;font-weight:700;margin-bottom:.5rem;background:linear-gradient(135deg,#fff,var(--green));-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;text-align:center}
.sub{text-align:center;color:var(--muted);margin-bottom:2.5rem;font-size:.95rem}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:1.75rem;margin-bottom:1.25rem}
.card-label{font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-bottom:1rem}
label{display:block;font-size:.85rem;font-weight:600;margin-bottom:.35rem}
input,select{width:100%;background:#0a0a12;border:1px solid var(--border);border-radius:8px;color:var(--text);font-size:.9rem;padding:.6rem .85rem;outline:none;font-family:inherit}
input:focus,select:focus{border-color:var(--green);box-shadow:0 0 0 3px rgba(0,200,83,.1)}
.hint{font-size:.78rem;color:var(--muted);margin-top:.3rem}.hint a{color:var(--green);text-decoration:none}
.row{display:grid;grid-template-columns:1fr 1fr auto;gap:.5rem;margin-bottom:.65rem;align-items:end}
.btn-rm{background:transparent;border:1px solid var(--border);border-radius:8px;color:var(--muted);cursor:pointer;font-size:1rem;padding:.55rem .7rem;transition:all .2s}
.btn-rm:hover{border-color:#f44;color:#f44}
.btn-add{background:transparent;border:1px dashed var(--border);border-radius:8px;color:var(--green);cursor:pointer;font-size:.85rem;font-weight:600;padding:.55rem 1rem;width:100%;transition:all .2s;margin-top:.25rem}
.btn-add:hover{border-color:var(--green);background:rgba(0,200,83,.05)}
.btn-go{background:var(--green);border:none;border-radius:10px;color:#000;cursor:pointer;font-size:1rem;font-weight:700;padding:.9rem;width:100%;transition:all .2s;margin-top:.5rem}
.btn-go:hover{filter:brightness(1.1);transform:translateY(-1px)}
hr{border:none;border-top:1px solid var(--border);margin:1.25rem 0}
footer{text-align:center;color:var(--muted);font-size:.78rem;margin-top:1.5rem}
.tmdb-grid{display:grid;grid-template-columns:1fr 1fr;gap:.6rem;margin-top:.5rem}
.tmdb-opt{display:flex;align-items:center;gap:.5rem;background:#0a0a12;border:1px solid var(--border);border-radius:8px;padding:.6rem .85rem;cursor:pointer;transition:all .2s}
.tmdb-opt:hover{border-color:var(--green)}
.tmdb-opt input[type=checkbox]{accent-color:var(--green);width:16px;height:16px;cursor:pointer}
.tmdb-opt span{font-size:.85rem;color:var(--text)}
</style></head><body>
<div class="wrap">
  <h1>Letterboxd + TMDB</h1>
  <p class="sub">Movie catalogs for Stremio</p>
  <form method="POST" action="/configure">

    <div class="card">
      <div class="card-label">TMDB Catalogs</div>
      <p style="font-size:.82rem;color:var(--muted);margin-bottom:.75rem">Select catalogs to add. Requires a TMDB API key.</p>
      <div class="tmdb-grid">
        <label class="tmdb-opt">
          <input type="checkbox" name="tmdbCatalogs" value="tmdb_popular" checked>
          <span>Popular Movies</span>
        </label>
        <label class="tmdb-opt">
          <input type="checkbox" name="tmdbCatalogs" value="tmdb_trending" checked>
          <span>Trending This Week</span>
        </label>
        <label class="tmdb-opt">
          <input type="checkbox" name="tmdbCatalogs" value="tmdb_top_rated">
          <span>Top Rated</span>
        </label>
        <label class="tmdb-opt">
          <input type="checkbox" name="tmdbCatalogs" value="tmdb_now_playing">
          <span>Now Playing</span>
        </label>
      </div>
    </div>

    <div class="card">
      <div class="card-label">Letterboxd Lists</div>
      <div id="lists">
        <div class="row">
          <input name="lists" placeholder="https://letterboxd.com/username/list/list-name/">
          <input name="name_0" placeholder="Catalog name (optional)">
          <button type="button" class="btn-rm" onclick="rm(this)">x</button>
        </div>
      </div>
      <button type="button" class="btn-add" onclick="add()">+ Add list</button>
    </div>

    <div class="card">
      <div class="card-label">Settings</div>
      <div style="margin-bottom:1rem">
        <label>TMDB API Key <span style="color:#ff9800;font-size:.8em">(required for posters and TMDB catalogs)</span></label>
        <input name="tmdbKey" placeholder="Short hex key — themoviedb.org > Settings > API > API Key (v3 auth)">
        <div class="hint">Free at: <a href="https://www.themoviedb.org/settings/api" target="_blank">themoviedb.org/settings/api</a></div>
      </div>
      <hr>
      <div>
        <label>Refresh interval</label>
        <select name="refreshInterval">
          <option value="30">Every 30 minutes</option>
          <option value="60" selected>Every hour</option>
          <option value="180">Every 3 hours</option>
          <option value="720">Every 12 hours</option>
        </select>
      </div>
    </div>

    <button type="submit" class="btn-go">Generate Install Link &rarr;</button>
  </form>
  <footer>Not affiliated with Letterboxd Limited or The Movie Database (TMDB).</footer>
</div>
<script>
let n=1;
function add(){const d=document.createElement('div');d.className='row';d.innerHTML=\`<input name="lists" placeholder="https://letterboxd.com/username/list/list-name/"><input name="name_\${n}" placeholder="Catalog name"><button type="button" class="btn-rm" onclick="rm(this)">x</button>\`;document.getElementById('lists').appendChild(d);n++;}
function rm(b){const rows=document.querySelectorAll('.row');if(rows.length>1)b.closest('.row').remove();}
</script>
</body></html>`;
}

function getSuccessPage(manifestUrl, stremioUrl, lists, tmdbCatalogs) {
  return `<!DOCTYPE html><html lang="tr"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kurulum Hazir</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#0d0d14;--card:#161622;--border:#2a2a3d;--green:#00c853;--text:#e0e0f0;--muted:#7070a0}
body{background:var(--bg);color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:2rem}
.wrap{width:100%;max-width:580px}
.tick{width:64px;height:64px;background:var(--green);border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:1.8rem;margin:0 auto 1.5rem;box-shadow:0 0 40px rgba(0,200,83,.3)}
h1{font-size:2rem;text-align:center;margin-bottom:.4rem}
.sub{color:var(--muted);text-align:center;margin-bottom:2rem;font-size:.9rem}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:1.5rem;margin-bottom:1rem}
.card-label{font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-bottom:1rem}
.btn-big{display:block;background:var(--green);border-radius:10px;color:#000;font-weight:700;font-size:1rem;padding:.9rem;text-align:center;text-decoration:none;margin-bottom:.6rem}
.urlbox{display:flex;gap:.5rem;background:#0a0a12;border:1px solid var(--border);border-radius:8px;padding:.55rem .75rem;align-items:center;margin-top:.75rem}
.urltext{flex:1;font-family:monospace;font-size:.75rem;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.btn-copy{background:var(--border);border:none;border-radius:6px;color:var(--text);cursor:pointer;font-size:.8rem;padding:.3rem .7rem;transition:all .2s;white-space:nowrap}
.btn-copy:hover{background:var(--green);color:#000}
.step{display:flex;gap:.75rem;padding:.5rem 0;font-size:.85rem;color:var(--muted)}
.step-n{width:22px;height:22px;border-radius:50%;background:rgba(0,200,83,.15);border:1px solid rgba(0,200,83,.3);display:flex;align-items:center;justify-content:center;font-size:.72rem;font-weight:700;color:var(--green);flex-shrink:0;margin-top:1px}
li{padding:.4rem 0;border-bottom:1px solid var(--border);font-size:.85rem;color:var(--muted)}
li:last-child{border:none}
li span{color:var(--text);font-weight:600}
a.back{display:block;text-align:center;color:var(--muted);font-size:.85rem;margin-top:1.5rem;text-decoration:none}
</style></head><body>
<div class="wrap">
  <div class="tick">OK</div>
  <h1>Hazir!</h1>
  <p class="sub">Install in Stremio:</p>
  <div class="card">
    <div class="card-label">Stremio App</div>
    <a href="${stremioUrl}" class="btn-big">Open in Stremio</a>
  </div>
  <div class="card">
    <div class="card-label">Stremio Web / Manual</div>
    <div class="step"><div class="step-n">1</div><div>web.stremio.com → Addons → Community Addons</div></div>
    <div class="step"><div class="step-n">2</div><div>"Add addon" → paste URL</div></div>
    <div class="urlbox">
      <span class="urltext" id="mu">${manifestUrl}</span>
      <button class="btn-copy" onclick="copy()">Copy</button>
    </div>
  </div>
  ${lists.length > 0 ? `<div class="card">
    <div class="card-label">Letterboxd Lists (${lists.length})</div>
    <ul style="list-style:none">
      ${lists.map(l => `<li><span>${l.name}</span> - ${l.url}</li>`).join('')}
    </ul>
  </div>` : ''}
  ${tmdbCatalogs.length > 0 ? `<div class="card">
    <div class="card-label">TMDB Catalogs (${tmdbCatalogs.length})</div>
    <ul style="list-style:none">
      ${tmdbCatalogs.map(id => `<li><span>${TMDB_CATALOGS[id]?.name || id}</span></li>`).join('')}
    </ul>
  </div>` : ''}
  <a href="/" class="back">← Configure again</a>
</div>
<script>function copy(){navigator.clipboard.writeText(document.getElementById('mu').textContent).then(()=>{const b=document.querySelector('.btn-copy');b.textContent='Copied!';b.style.background='var(--green)';b.style.color='#000';setTimeout(()=>{b.textContent='Kopyala';b.style.background='';b.style.color='';},2000);});}</script>
</body></html>`;
}

// ── Start ─────────────────────────────────────────────────────────────────────

getBrowser().catch(e => console.error('[Browser] Baslatma hatasi:', e.message));

app.listen(PORT, () => {
  console.log('');
  console.log(`  Letterboxd + TMDB -> Stremio  :${PORT}`);
  console.log(`  Ac: http://localhost:${PORT}`);
  console.log(`  Test: http://localhost:${PORT}/health`);
  console.log('');
});
