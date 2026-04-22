# 🎬 Letterboxd + TMDB for Stremio

A Stremio addon that brings your favorite Letterboxd lists and TMDB catalogs directly into Stremio. The most recently added film always appears first in Letterboxd lists.

---

## ✨ Features

- 📋 Add multiple Letterboxd lists as Stremio catalogs
- 🔝 Most recently added films appear first in Letterboxd lists
- 🎥 TMDB discovery catalogs: Popular, Trending, Top Rated, Now Playing
- 🖼️ Full posters, ratings, cast, and descriptions via TMDB
- 🔄 Auto-refresh at configurable intervals (30 min → 12 hours)
- 📺 Works on Stremio desktop app and web.stremio.com
- ☁️ Deploy once on Railway — works 24/7 without your computer

---

## 🚀 Quick Deploy (Recommended)

The easiest way — deploy your own instance to Railway for free:

### Step 1 — Fork this repository
Click **Fork** at the top right of this page.

### Step 2 — Deploy to Railway
1. Go to [railway.app](https://railway.app) and sign in with GitHub
2. Click **New Project** → **Deploy from GitHub repo**
3. Select your forked repo
4. Wait 2-3 minutes for the build to complete
5. Go to **Settings** → **Networking** → **Generate Domain**
6. Copy your URL (e.g. `https://your-app.up.railway.app`)

### Step 3 — Configure the addon
1. Open your Railway URL in a browser
2. Select which TMDB catalogs you want (Popular, Trending, Top Rated, Now Playing)
3. Add your Letterboxd list URLs (optional)
4. Add your TMDB API key (free — see below)
5. Choose a refresh interval
6. Click **Generate Install Link**

### Step 4 — Install in Stremio
- **Desktop app:** Click "Open in Stremio" button
- **Web (web.stremio.com):** Copy the manifest URL → Addons → Add addon → paste URL

---

## 🎥 TMDB Catalogs

When a TMDB API key is provided, the following discovery catalogs are available:

| Catalog | Description |
|---------|-------------|
| **Popular Movies** | Most popular movies right now |
| **Trending This Week** | Movies trending this week |
| **Top Rated** | All-time highest rated movies |
| **Now Playing** | Currently in theaters |

TMDB catalogs appear at the top of your Stremio library, followed by your Letterboxd lists.

---

## 🔑 TMDB API Key (Free)

Required for posters, ratings, and TMDB catalogs.

1. Create a free account at [themoviedb.org](https://www.themoviedb.org)
2. Go to **Settings → API → Create → Developer**
3. Copy the **API Key (v3 auth)** — the short hex string

---

## 💻 Run Locally

If you prefer to run it on your own machine:

```bash
# Clone the repo
git clone https://github.com/fxqd/letterboxd-stremio.git
cd letterboxd-stremio

# Install dependencies (includes Puppeteer/Chrome — may take a few minutes)
npm install

# Start the server
npm start
```

Open `http://localhost:7000` in your browser to configure.

---

## 📋 Supported Letterboxd List URL Formats

Any public Letterboxd list works:

```
https://letterboxd.com/{username}/list/{list-name}/
```

**Examples:**
```
https://letterboxd.com/dave/list/official-top-250-narrative-feature-films/
https://letterboxd.com/jack/list/official-top-250-documentary-films/
https://letterboxd.com/yourname/list/my-watchlist/
```

> ⚠️ Only **public** lists are supported. Private lists cannot be accessed.

---

## ⚙️ How It Works

1. **TMDB Catalogs** — Fetched directly from TMDB API, no scraping needed
2. **Letterboxd Scraping** — Puppeteer (headless Chrome) opens each list page and extracts film data, bypassing Cloudflare protection
3. **Enrichment** — Film metadata (posters, ratings, cast, trailers) is fetched from TMDB in the background
4. **Caching** — Results are cached in memory; lists refresh automatically at your chosen interval
5. **Stremio protocol** — The addon serves standard Stremio catalog and meta endpoints

The first load of a Letterboxd list may take 20-30 seconds while the list is scraped. Subsequent loads are instant from cache. TMDB catalogs load much faster.

---

## 🛠️ Tech Stack

- **Node.js** + **Express** — addon server
- **Puppeteer** — headless Chrome for Cloudflare bypass (Letterboxd)
- **TMDB API** — movie metadata, posters, and discovery catalogs
- **Railway** — deployment platform

---

## ❓ FAQ

**Q: Does this work with private Letterboxd lists?**  
A: No. Only public lists are accessible.

**Q: How many lists can I add?**  
A: As many as you want. Each list becomes a separate catalog in Stremio.

**Q: Will posters show up immediately?**  
A: TMDB catalog posters appear instantly. Letterboxd list posters load in the background within 1-2 minutes.

**Q: Is this affiliated with Letterboxd or TMDB?**  
A: No. This is an unofficial community addon. Film data is sourced from TMDB.

**Q: Railway free plan limitations?**  
A: Railway's free tier includes 500 hours/month which is more than enough for personal use.

---

## 📄 License

MIT License

Copyright (c) 2025

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

> **Disclaimer:** The code provided here was created to test whether these two platforms (Stremio and Letterboxd) are connected. To avoid any issues related to licensing or copyright, we recommend that you test this code within the legal framework and then remove it.

---

*Not affiliated with Letterboxd Limited or The Movie Database (TMDB).*
