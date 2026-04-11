'use strict';

/**
 * Letterboxd → Stremio Addon v4
 * Puppeteer ile Cloudflare bypass + TMDB poster/metadata
 */

const express  = require('express');
const cors     = require('cors');
const https    = require('https');
const puppeteer = require('puppeteer');

const app  = express();
const PORT = process.env.PORT || 7000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Puppeteer browser singleton ──────────────────────────────────────────────

let browser = null;

async function getBrowser() {
  if (browser && browser.connected) return browser;
  console.log('[Browser] Puppeteer başlatılıyor...');
  const opts = {
    headless: 'new',
    args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-gpu','--single-process'],
  };
  if (process.env.PUPPETEER_EXECUTABLE_PATH) opts.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  browser = await puppeteer.launch(opts);
  console.log('[Browser] Hazır.');
  return browser;
}

// Letterboxd sayfasını Puppeteer ile çek (Cloudflare bypass)
async function fetchPage(url, timeoutMs = 30000) {
  const b    = await getBrowser();
  const page = await b.newPage();
  try {
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36');
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });

    // Görseller ve fontları yükleme — sadece HTML lazım
    await page.setRequestInterception(true);
    page.on('request', req => {
      const rt = req.resourceType();
      if (['image', 'font', 'stylesheet', 'media'].includes(rt)) {
        req.abort();
      } else {
        req.continue();
      }
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

    // Cloudflare challenge bekleme (gerekirse)
    await page.waitForFunction(
      () => !document.title.includes('Just a moment'),
      { timeout: 15000 }
    ).catch(() => {}); // timeout olursa devam et

    const html = await page.content();
    return html;
  } finally {
    await page.close();
  }
}

// ─── Letterboxd HTML parser ────────────────────────────────────────────────────

function parseListPage(html) {
  const films = [];

  // Letterboxd şu an data-item-slug ve data-item-name kullanıyor
  // Örnek: data-item-name="Wuthering Heights (2026)" data-item-slug="wuthering-heights-2026" data-film-id="1196911"
  const re = /data-item-name="([^"]+)"[^>]*data-item-slug="([^"]+)"[^>]*data-film-id="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const rawName = m[1];
    const slug    = m[2];
    const filmId  = m[3];

    // İsim ve yılı ayır: "Wuthering Heights (2026)" → name: "Wuthering Heights", year: 2026
    const yearMatch = rawName.match(/\((\d{4})\)$/);
    const year = yearMatch ? parseInt(yearMatch[1]) : null;
    const name = yearMatch ? rawName.slice(0, rawName.lastIndexOf('(')).trim() : rawName;

    // HTML entity decode
    const cleanName = name
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');

    if (slug && cleanName) {
      films.push({ slug, letterboxdId: filmId, name: cleanName, year });
    }
  }

  // Duplicate temizle
  const seen = new Set();
  const unique = films.filter(f => {
    if (seen.has(f.slug)) return false;
    seen.add(f.slug);
    return true;
  });

  // Sonraki sayfa var mı?
  const hasNext = html.includes('class="next"') || html.includes('rel="next"');

  // Liste başlığı
  const titleMatch = html.match(/data-object-name="list"[^>]*>[\s\S]*?<h1[^>]*>([^<]+)</);
  const listTitle  = titleMatch
    ? titleMatch[1].trim()
    : (html.split('<title>')[1]?.split('•')[0]?.trim() || 'Letterboxd List');

  console.log(`[Parser] ${unique.length} film bulundu, hasNext=${hasNext}`);
  if (unique.length > 0) {
    console.log(`[Parser] İlk film: "${unique[0].name}" (${unique[0].year}) slug=${unique[0].slug}`);
  }

  return { films: unique, hasNext, listTitle };
}

// Tüm sayfaları çek
async function scrapeList(listUrl) {
  let url = listUrl.trim().replace(/\/+$/, '');
  const allFilms = [];
  let listTitle  = 'Letterboxd List';
  let page       = 1;

  while (page <= 20) {
    const pageUrl = page === 1 ? url + '/' : url + `/page/${page}/`;
    console.log(`[Scraper] Sayfa ${page}: ${pageUrl}`);

    const html = await fetchPage(pageUrl);

    // 404 kontrolü
    if (html.includes("can't find the page") || html.includes('Not Found')) {
      console.log(`[Scraper] Sayfa bulunamadı: ${pageUrl}`);
      break;
    }

    const result = parseListPage(html);
    if (page === 1) listTitle = result.listTitle;

    if (result.films.length === 0) {
      console.log(`[Scraper] Sayfa ${page}'de film yok, duruluyor`);
      break;
    }

    allFilms.push(...result.films);
    console.log(`[Scraper] Sayfa ${page}: ${result.films.length} film (toplam: ${allFilms.length})`);

    if (!result.hasNext) break;
    page++;

    //礼貌 bekleme
    await new Promise(r => setTimeout(r, 1500));
  }

  // Duplicate temizle
  const seen = new Set();
  const unique = allFilms.filter(f => {
    if (seen.has(f.slug)) return false;
    seen.add(f.slug);
    return true;
  });

  console.log(`[Scraper] Tamamlandı: ${unique.length} film, "${listTitle}"`);
  return { films: unique, listTitle };
}

// ─── TMDB ──────────────────────────────────────────────────────────────────────

function tmdbFetch(path, apiKey) {
  const isBearer = apiKey && apiKey.startsWith('eyJ');
  const url = `https://api.themoviedb.org/3${path}` +
    (path.includes('?') ? '&' : '?') +
    (isBearer ? 'language=en-US' : `api_key=${apiKey}&language=en-US`);

  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        'Accept': 'application/json',
        ...(isBearer ? { 'Authorization': `Bearer ${apiKey}` } : {}),
      },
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
    }).on('error', reject)
      .on('timeout', function () { this.destroy(); reject(new Error('TMDB timeout')); });
  });
}

async function tmdbSearch(title, year, apiKey) {
  const q   = encodeURIComponent(title);
  const yr  = year ? `&year=${year}` : '';
  const res = await tmdbFetch(`/search/movie?query=${q}${yr}&include_adult=false`, apiKey);
  const results = res.results || [];
  if (!results.length) return null;
  const match = year
    ? results.find(r => r.release_date?.startsWith(String(year))) || results[0]
    : results[0];
  return match;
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
    id:          imdbId || `tmdb:${tmdbId}`,
    imdbId,
    tmdbId:      d.id,
    type:        'movie',
    name:        d.title,
    year:        d.release_date ? parseInt(d.release_date.slice(0, 4)) : null,
    releaseInfo: d.release_date ? d.release_date.slice(0, 4) : '',
    poster:      d.poster_path   ? `https://image.tmdb.org/t/p/w500${d.poster_path}`   : null,
    background:  d.backdrop_path ? `https://image.tmdb.org/t/p/w1280${d.backdrop_path}` : null,
    description: d.overview || '',
    runtime:     d.runtime ? `${d.runtime} min` : null,
    genres, cast,
    director:    directors,
    imdbRating:  d.vote_average ? (Math.round(d.vote_average * 10) / 10).toFixed(1) : null,
    trailerStreams: trailer ? [{ title: 'Trailer', ytId: trailer.key }] : [],
  };
}

async function enrichFilm(film, apiKey) {
  if (!apiKey) return film;
  try {
    const result = await tmdbSearch(film.name, film.year, apiKey);
    if (!result) return film;
    const details = await tmdbGetDetails(result.id, apiKey);
    console.log(`[TMDB] ✓ ${details.name} → ${details.id} poster=${!!details.poster}`);
    return { ...details, slug: film.slug };
  } catch (e) {
    if (e.message === 'TMDB_AUTH_FAILED') throw e;
    console.warn(`[TMDB] "${film.name}" başarısız: ${e.message}`);
    return film;
  }
}

// ─── Cache ────────────────────────────────────────────────────────────────────

const listCache  = new Map(); // url → { films, listTitle, cachedAt }
const movieCache = new Map(); // slug → enriched film

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function enrichInBackground(listUrl, rawFilms, apiKey) {
  if (!apiKey) return;
  console.log(`[Enricher] ${rawFilms.length} film için TMDB başlatılıyor...`);

  for (let i = 0; i < rawFilms.length; i++) {
    const film = rawFilms[i];
    if (movieCache.has(film.slug)) {
      rawFilms[i] = movieCache.get(film.slug);
      continue;
    }
    try {
      const enriched = await enrichFilm(film, apiKey);
      movieCache.set(film.slug, enriched);
      rawFilms[i] = enriched;
    } catch (e) {
      if (e.message === 'TMDB_AUTH_FAILED') {
        console.error('[Enricher] TMDB key geçersiz!');
        return;
      }
    }
    await sleep(260);

    if ((i + 1) % 5 === 0 || i === rawFilms.length - 1) {
      const cached = listCache.get(listUrl);
      if (cached) {
        cached.films = [...rawFilms];
        console.log(`[Enricher] ${i + 1}/${rawFilms.length} tamamlandı`);
      }
    }
  }
  console.log(`[Enricher] Bitti: ${listUrl}`);
}

async function getCatalog(listUrl, apiKey, ttlMs) {
  const cached = listCache.get(listUrl);
  const now    = Date.now();

  if (cached && (now - cached.cachedAt) < ttlMs) {
    return cached;
  }

  console.log(`[Resolver] Scraping: ${listUrl}`);
  const { films: rawFilms, listTitle } = await scrapeList(listUrl);

  // En son eklenen film en başta görünsün — listeyi tersine çevir
  rawFilms.reverse();

  // Cache'deki zenginleştirilmiş filmlerle eşleştir
  const films = rawFilms.map(f => movieCache.has(f.slug) ? movieCache.get(f.slug) : f);

  const data = { films, listTitle, cachedAt: now };
  listCache.set(listUrl, data);

  setImmediate(() => enrichInBackground(listUrl, films, apiKey).catch(console.error));

  return data;
}

// ─── Config ───────────────────────────────────────────────────────────────────

function encodeConfig(cfg) {
  return Buffer.from(JSON.stringify(cfg)).toString('base64url');
}
function decodeConfig(str) {
  try { return JSON.parse(Buffer.from(str, 'base64url').toString()); }
  catch { return null; }
}

function buildManifest(config) {
  const catalogs = (config.lists || []).map((l, i) => ({
    id:    `lbd_${i}`,
    type:  'movie',
    name:  l.name || `Letterboxd List ${i + 1}`,
    extra: [{ name: 'skip', isRequired: false }],
  }));
  return {
    id:          'tr.community.letterboxd-lists',
    version:     '4.0.0',
    name:        'Letterboxd Lists',
    description: "Letterboxd listelerini Stremio'da göster",
    logo:        'https://a.ltrbxd.com/logos/letterboxd-mac-icon.png',
    resources:   ['catalog', 'meta'],
    types:       ['movie'],
    catalogs,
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

// ─── Routes ───────────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.send(getConfigPage()));

app.post('/configure', (req, res) => {
  const tmdbKey  = (req.body.tmdbKey || '').trim();
  const interval = parseInt(req.body.refreshInterval) || 60;
  const rawLists = Array.isArray(req.body.lists) ? req.body.lists : [req.body.lists];
  const lists = rawLists
    .map((url, i) => ({ url: (url || '').trim(), name: (req.body[`name_${i}`] || '').trim() || `List ${i + 1}` }))
    .filter(l => l.url.startsWith('http'));
  if (!lists.length) return res.redirect('/?error=1');
  const cfg     = { lists, tmdbKey, refreshInterval: interval };
  const token   = encodeConfig(cfg);
  const proto   = req.headers['x-forwarded-proto'] || req.protocol;
  const host    = req.get('host');
  const manifest = `${proto}://${host}/${token}/manifest.json`;
  const stremio  = `stremio://${host}/${token}/manifest.json`;
  res.send(getSuccessPage(manifest, stremio, lists));
});

app.get('/:config/manifest.json', (req, res) => {
  const cfg = decodeConfig(req.params.config);
  if (!cfg) return res.status(400).json({ error: 'invalid config' });
  console.log('[Manifest] İstendi. Liste sayısı:', cfg.lists?.length);
  res.json(buildManifest(cfg));
});

app.get('/:config/catalog/:type/:id.json', async (req, res) => {
  const cfg = decodeConfig(req.params.config);
  if (!cfg) return res.status(400).json({ error: 'invalid config' });
  const { type, id } = req.params;
  if (type !== 'movie') return res.json({ metas: [] });

  const idx = parseInt(id.replace('lbd_', ''));
  if (isNaN(idx)) return res.json({ metas: [] });
  const listCfg = cfg.lists?.[idx];
  if (!listCfg) return res.json({ metas: [] });

  const skip  = parseInt(req.query.skip) || 0;
  const ttlMs = (cfg.refreshInterval || 60) * 60 * 1000;

  console.log(`[Catalog] ${listCfg.name} (skip=${skip})`);

  // 25 saniye timeout — Puppeteer yavaş olabilir
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 25000));

  try {
    const data  = await Promise.race([getCatalog(listCfg.url, cfg.tmdbKey, ttlMs), timeout]);
    const films = (data.films || []).slice(skip, skip + 30).map(toMeta);
    console.log(`[Catalog] ${films.length} film döndürüldü (toplam: ${data.films.length})`);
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
  res.json({ meta: { id, type: 'movie', name: id } });
});

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), lists: listCache.size, movies: movieCache.size });
});

// ─── HTML sayfalar ────────────────────────────────────────────────────────────

function getConfigPage() {
  return `<!DOCTYPE html><html lang="tr"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Letterboxd → Stremio</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{--bg:#0d0d14;--card:#161622;--border:#2a2a3d;--green:#00c853;--text:#e0e0f0;--muted:#7070a0}
body{background:var(--bg);color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:2rem}
.wrap{width:100%;max-width:600px}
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
</style></head><body>
<div class="wrap">
  <h1>Letterboxd → Stremio</h1>
  <p class="sub">Letterboxd listelerini Stremio'da kataloğa ekle</p>
  <form method="POST" action="/configure">
    <div class="card">
      <div class="card-label">Letterboxd Listeleri</div>
      <div id="lists">
        <div class="row">
          <input name="lists" placeholder="https://letterboxd.com/kullanici/list/liste-adi/" required>
          <input name="name_0" placeholder="Katalog adı (opsiyonel)">
          <button type="button" class="btn-rm" onclick="rm(this)">✕</button>
        </div>
      </div>
      <button type="button" class="btn-add" onclick="add()">+ Liste ekle</button>
    </div>
    <div class="card">
      <div class="card-label">Ayarlar</div>
      <div style="margin-bottom:1rem">
        <label>TMDB API Key <span style="color:#ff9800;font-size:.8em">(poster için gerekli)</span></label>
        <input name="tmdbKey" placeholder="Kısa hex key — themoviedb.org → Settings → API → API Key (v3 auth)">
        <div class="hint">Ücretsiz: <a href="https://www.themoviedb.org/settings/api" target="_blank">themoviedb.org/settings/api</a></div>
      </div>
      <hr>
      <div>
        <label>Yenileme aralığı</label>
        <select name="refreshInterval">
          <option value="30">30 dakika</option>
          <option value="60" selected>1 saat</option>
          <option value="180">3 saat</option>
          <option value="720">12 saat</option>
        </select>
      </div>
    </div>
    <button type="submit" class="btn-go">Kurulum Linki Oluştur →</button>
  </form>
  <footer>Letterboxd veya TMDB ile resmi ilişkisi yoktur</footer>
</div>
<script>
let n=1;
function add(){const d=document.createElement('div');d.className='row';d.innerHTML=\`<input name="lists" placeholder="https://letterboxd.com/..."><input name="name_\${n}" placeholder="Katalog adı"><button type="button" class="btn-rm" onclick="rm(this)">✕</button>\`;document.getElementById('lists').appendChild(d);n++;}
function rm(b){const rows=document.querySelectorAll('.row');if(rows.length>1)b.closest('.row').remove();}
</script>
</body></html>`;
}

function getSuccessPage(manifestUrl, stremioUrl, lists) {
  return `<!DOCTYPE html><html lang="tr"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kurulum Hazır</title>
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
  <div class="tick">✓</div>
  <h1>Hazır!</h1>
  <p class="sub">Stremio'ya kur:</p>
  <div class="card">
    <div class="card-label">Stremio Uygulaması</div>
    <a href="${stremioUrl}" class="btn-big">📺 Stremio'da Aç & Kur</a>
  </div>
  <div class="card">
    <div class="card-label">Stremio Web / Manuel</div>
    <div class="step"><div class="step-n">1</div><div>web.stremio.com → Addons → Community Addons</div></div>
    <div class="step"><div class="step-n">2</div><div>"Add addon" → URL yapıştır</div></div>
    <div class="urlbox">
      <span class="urltext" id="mu">${manifestUrl}</span>
      <button class="btn-copy" onclick="copy()">Kopyala</button>
    </div>
  </div>
  <div class="card">
    <div class="card-label">Listeler (${lists.length})</div>
    <ul style="list-style:none">
      ${lists.map(l => `<li><span>${l.name}</span> — ${l.url}</li>`).join('')}
    </ul>
  </div>
  <a href="/" class="back">← Tekrar yapılandır</a>
</div>
<script>function copy(){navigator.clipboard.writeText(document.getElementById('mu').textContent).then(()=>{const b=document.querySelector('.btn-copy');b.textContent='Kopyalandı!';b.style.background='var(--green)';b.style.color='#000';setTimeout(()=>{b.textContent='Kopyala';b.style.background='';b.style.color='';},2000);});}</script>
</body></html>`;
}


app.get('/debug/html', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.send('?url= parametresi gerekli');
  try {
    const html = await fetchPage(url);
    const slugMatches = (html.match(/data-film-slug="([^"]+)"/g) || []).slice(0, 10);
    const posterContainers = (html.match(/poster-container/g) || []).length;
    const filmPosters = (html.match(/class="film-poster"/g) || []).length;
    res.json({
      htmlLength: html.length,
      title: html.split('<title>')[1]?.split('</title>')[0] || '',
      slugMatches,
      posterContainers,
      filmPosters,
      snippet: html.slice(Math.max(0, html.indexOf('poster')), html.indexOf('poster') + 1000),
    });
  } catch (e) {
    res.json({ error: e.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

// Browser'ı önceden başlat
getBrowser().catch(e => console.error('[Browser] Başlatma hatası:', e.message));

app.listen(PORT, () => {
  console.log('');
  console.log('  ┌─────────────────────────────────────────┐');
  console.log(`  │  Letterboxd → Stremio  :${PORT}            │`);
  console.log(`  │  Aç: http://localhost:${PORT}              │`);
  console.log(`  │  Test: http://localhost:${PORT}/health      │`);
  console.log('  └─────────────────────────────────────────┘');
  console.log('');
});
