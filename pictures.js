// "Find pictures": searches the places the catalogue's covers came from and returns possible covers for an item.
// The page shows them; picking one goes through /api/fetch-image like any picture from the web.
'use strict';
const fs = require('fs');
const path = require('path');
// Node tries each address of a site for only 250 ms before moving on; some sites (TVmaze) take longer than that here.
require('net').setDefaultAutoSelectFamilyAttemptTimeout(2500);

const UA = { 'User-Agent': 'Mozilla/5.0 (collection planner)', Accept: 'application/json' };

async function getJson(url, ms = 9000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

const words = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N} ]+/gu, ' ').split(/\s+/).filter(w => w.length > 1);
/** 0–1: how many of the search words the title (plus who made it) has. */
function closeness(q, title, by) {
  const want = words(q), have = new Set(words(title + ' ' + (by || '')));
  return want.length ? want.filter(w => have.has(w)).length / want.length : 0;
}

const sources = {
  async Audible(q) {
    const d = await getJson('https://api.audible.com.au/1.0/catalog/products?' + new URLSearchParams({
      keywords: q, num_results: 10, products_sort_by: 'Relevance', image_sizes: '500', response_groups: 'media,contributors' }));
    return (d.products || []).map(p => ({ title: p.title, by: (p.authors || []).map(a => a.name).join(', '),
      url: Object.values(p.product_images || {})[0] })).filter(x => x.url);
  },
  async Apple(q, kind) {
    const media = kind === 'music' ? { media: 'music', entity: 'album' } : kind === 'podcast' ? { media: 'podcast' }
      : kind === 'movie' ? { media: 'movie' } : kind === 'tv' ? { media: 'tvShow', entity: 'tvSeason' } : { media: 'audiobook' };
    const d = await getJson('https://itunes.apple.com/search?' + new URLSearchParams({ term: q, limit: 10, country: 'AU', ...media }));
    return (d.results || []).map(x => ({ title: x.collectionName || x.trackName, by: x.artistName,
      url: (x.artworkUrl100 || '').replace('100x100bb', '600x600bb') })).filter(x => x.url);
  },
  async 'Open Library'(q) {
    const d = await getJson('https://openlibrary.org/search.json?' + new URLSearchParams({ q, limit: 10, fields: 'title,author_name,cover_i' }));
    return (d.docs || []).filter(x => x.cover_i).map(x => ({ title: x.title, by: (x.author_name || []).slice(0, 2).join(', '),
      url: `https://covers.openlibrary.org/b/id/${x.cover_i}-L.jpg` }));
  },
  async Deezer(q) {
    const d = await getJson('https://api.deezer.com/search/album?q=' + encodeURIComponent(q));
    return (d.data || []).slice(0, 10).map(x => ({ title: x.title, by: x.artist && x.artist.name, url: x.cover_xl })).filter(x => x.url);
  },
  async TVmaze(q) {
    const d = await getJson('https://api.tvmaze.com/search/shows?q=' + encodeURIComponent(q));
    return (d || []).slice(0, 6).map(r => ({ title: r.show.name, url: r.show.image && r.show.image.original })).filter(x => x.url);
  },
  async Tonies(q) {
    const d = await getJson('https://us.tonies.com/search/suggest.json?' + new URLSearchParams({ q, 'resources[type]': 'product', 'resources[limit]': 8 }));
    return ((((d.resources || {}).results || {}).products) || []).map(p => ({ title: p.title, url: p.image || (p.featured_image || {}).url })).filter(x => x.url);
  },
  async Yoto(q) {
    const list = await yotoShop();
    return list.map(p => ({ ...p, c: closeness(q, p.title) })).filter(p => p.c >= 0.6)
      .sort((a, b) => b.c - a.c).slice(0, 8).map(({ c, ...p }) => p);
  },
};

// The Yoto shops can't be searched, so their whole card list is read (a few pages) and kept for a week.
let yotoList = null, yotoLoading = null;
function yotoShop() {
  if (yotoList) return Promise.resolve(yotoList);
  return yotoLoading || (yotoLoading = (async () => {
    const file = path.join(module.exports.DATA || '.', 'cache', 'yoto-shop.json');
    try {
      const st = fs.statSync(file);
      if (Date.now() - st.mtimeMs < 7 * 864e5) return (yotoList = JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch { }
    const seen = new Map();
    for (const region of ['au', 'uk', 'us']) {
      for (let page = 1; page <= 12; page++) {
        let d;
        try { d = await getJson(`https://${region}.yotoplay.com/products.json?limit=250&page=${page}`, 15000); } catch { break; }
        if (!d.products || !d.products.length) break;
        for (const p of d.products) {
          const img = (p.images || [])[0];
          const title = p.title.replace(/\s*\((Digital|Card)\)\s*$/i, '');
          if (img && !seen.has(title.toLowerCase())) seen.set(title.toLowerCase(), { title, url: img.src });
        }
      }
    }
    yotoList = [...seen.values()];
    if (yotoList.length) {
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(yotoList)); } catch { }
    }
    return yotoList;
  })().finally(() => { yotoLoading = null; }));
}

// Best places first for each kind of item
const ORDER = {
  book: ['Audible', 'Yoto', 'Apple', 'Open Library', 'Tonies'],
  tonie: ['Tonies', 'Yoto', 'Audible', 'Apple', 'Deezer'],
  music: ['Deezer', 'Apple', 'Yoto', 'Audible'],
  podcast: ['Apple', 'Audible', 'Deezer'],
  tv: ['TVmaze', 'Apple', 'Audible', 'Yoto', 'Deezer'],
  movie: ['Apple', 'TVmaze', 'Deezer', 'Audible', 'Yoto'],
  radio: ['Apple', 'Deezer'],
};

/** Possible covers for a search: [{ url, title, by, source }], the closest matches from the best sources first. */
async function find(q, kind) {
  q = String(q || '').trim().slice(0, 150);
  if (!q) return [];
  const names = ORDER[kind] || ORDER.book;
  const got = await Promise.all(names.map(n => sources[n](q, kind).then(r => r.map(x => ({ ...x, source: n }))).catch(() => [])));
  const seen = new Set(), out = [];
  got.forEach((list, si) => list.forEach((x, i) => {
    if (seen.has(x.url)) return;
    seen.add(x.url);
    out.push({ ...x, rank: closeness(q, x.title, x.by) * 2 - si * 0.15 - i * 0.05 });
  }));
  return out.sort((a, b) => b.rank - a.rank).slice(0, 30).map(({ rank, ...x }) => x);
}

module.exports = { find, DATA: '' };
