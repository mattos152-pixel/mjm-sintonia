// Sintonia — músicas (Audius) + podcasts (Apple Podcasts / iTunes Search API)
// Tudo roda no navegador, sem servidor. Favoritos e fila ficam no localStorage.
{
const APP = 'sintonia_app';
const AUDIUS = 'https://api.audius.co/v1';
const ITUNES = 'https://itunes.apple.com';
const $ = s => document.querySelector(s);
const view = $('#view'), audio = $('#audio'), player = $('#player');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = s => { s = Math.floor(s || 0); const h = Math.floor(s/3600), m = Math.floor(s%3600/60), x = String(s%60).padStart(2,'0'); return h ? `${h}:${String(m).padStart(2,'0')}:${x}` : `${m}:${x}`; };
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

// ---------- Downloads de podcast (IndexedDB, funciona sem internet) ----------
const DL = {
  db: null, ids: new Set(load('dlIds', [])), busy: {},
  open() {
    return this.db ||= new Promise((res, rej) => {
      const r = indexedDB.open('mjm', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('eps', { keyPath: 'id' });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => { const t = db.transaction('eps', mode); const out = fn(t.objectStore('eps')); t.oncomplete = () => res(out?.result ?? out); t.onerror = () => rej(t.error); });
  },
  has: id => DL.ids.has(id),
  syncIds() { save('dlIds', [...this.ids]); },
  async get(id) { const db = await this.open(); return new Promise(res => { const q = db.transaction('eps').objectStore('eps').get(id); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); },
  async all() { const db = await this.open(); return new Promise(res => { const q = db.transaction('eps').objectStore('eps').getAll(); q.onsuccess = () => res(q.result || []); q.onerror = () => res([]); }); },
  async remove(id) { await this.tx('readwrite', st => st.delete(id)); this.ids.delete(id); this.syncIds(); },
  async download(item, onProgress) {
    let r;
    try { r = await fetch(item.src, { mode: 'cors' }); }
    catch { throw new Error('este podcast não permite baixar pelo app'); }
    if (!r.ok) throw new Error('não consegui baixar (erro ' + r.status + ')');
    const total = +r.headers.get('content-length') || 0, reader = r.body.getReader(), parts = [];
    let got = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onProgress?.(total ? got / total : 0, got); }
    const blob = new Blob(parts, { type: r.headers.get('content-type') || 'audio/mpeg' });
    const { src, ...meta } = item;
    await this.tx('readwrite', st => st.put({ id: item.id, blob, meta: { ...meta, src }, size: blob.size, at: Date.now() }));
    this.ids.add(item.id); this.syncIds();
    try { navigator.storage?.persist?.(); } catch {}
  }
};
let dlUrl = null;
const mb = n => (n / 1048576).toFixed(n > 104857600 ? 0 : 1) + ' MB';

// Imagem que não carrega (ex.: logo de rádio fora do ar) vira o ícone do app
document.addEventListener('error', e => {
  const im = e.target;
  if (im.tagName === 'IMG' && !im.dataset.fb) { im.dataset.fb = 1; im.src = 'icon-192.png'; }
}, true);

// Limpa caches vencidos (buscas, playlists do YouTube, rádios) para o armazenamento nunca encher.
// Se encher, o app pararia de salvar playlists e favoritos sem avisar.
(() => {
  try {
    const ttl = { 'yts:': 864e5, 'ytp:': 864e5, 'rb:': 6 * 36e5 }, now = Date.now();
    for (let k = localStorage.length - 1; k >= 0; k--) {
      const key = localStorage.key(k), pre = Object.keys(ttl).find(p => key?.startsWith(p));
      if (pre) { const c = load(key, null); if (!c || now - c.t > ttl[pre]) localStorage.removeItem(key); }
    }
    const trim = (k, max) => { const o = load(k, null); if (o) { const e = Object.entries(o); if (e.length > max) save(k, Object.fromEntries(e.slice(-max))); } };
    trim('ytmap', 800); trim('pos', 200);
  } catch {}
})();

// ---------- Estado ----------
let favs = load('favs', []);          // itens favoritados (músicas e episódios)
let subs = load('subs', []);          // podcasts seguidos
let queue = load('queue', []);        // fila de reprodução
let idx = load('idx', -1);
let pls = load('playlists', []);       // [{id, name, items:[...]}]
let plId = null;                       // playlist aberta
let tab = 'inicio';
let cache = {};                        // itens renderizados, por id

// ---------- APIs ----------
const memo = new Map();                          // guarda respostas por 15 min durante o uso
const cached = (key, fn, ttl = 9e5) => {
  const m = memo.get(key);
  if (m && Date.now() - m.t < ttl) return m.p;
  const p = fn().catch(e => { memo.delete(key); throw e; });
  memo.set(key, { t: Date.now(), p }); return p;
};
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const audiusTrack = t => ({
  id: 'au:' + t.id, kind: 'music', title: t.title, sub: t.user?.name || '',
  art: t.artwork?.['480x480'] || t.artwork?.['150x150'] || '',
  src: `${AUDIUS}/tracks/${t.id}/stream?app_name=${APP}`,
  dur: t.duration, link: t.permalink ? 'https://audius.co' + t.permalink : ''
});
const auPl = p => ({ apid: p.id, title: p.playlist_name, sub: p.user?.name || 'Audius', art: p.artwork?.['480x480'] || p.artwork?.['150x150'] || 'icon-192.png', n: p.track_count || 0 });
const Audius = {
  playlists: () => getJSON(`${AUDIUS}/playlists/trending?app_name=${APP}`).then(j => (j.data || []).filter(p => !p.is_album).map(auPl))
    .catch(() => getJSON(`${AUDIUS}/playlists/search?query=mix&app_name=${APP}`).then(j => (j.data || []).map(auPl))),
  playlistTracks: id => getJSON(`${AUDIUS}/playlists/${id}/tracks?app_name=${APP}`).then(j => (j.data || []).map(audiusTrack)),
  trending: (genre) => getJSON(`${AUDIUS}/tracks/trending?app_name=${APP}${genre ? '&genre=' + encodeURIComponent(genre) : ''}`).then(j => (j.data || []).slice(0, 30).map(audiusTrack)),
  search: q => getJSON(`${AUDIUS}/tracks/search?query=${encodeURIComponent(q)}&app_name=${APP}`).then(j => (j.data || []).slice(0, 30).map(audiusTrack))
};
const podShow = p => ({ pid: p.collectionId, title: p.collectionName, sub: p.artistName, art: p.artworkUrl600 || p.artworkUrl100, feed: p.feedUrl });
const Pods = {
  search: q => getJSON(`${ITUNES}/search?media=podcast&country=BR&limit=25&term=${encodeURIComponent(q)}`).then(j => j.results.map(podShow)),
  episodes: async pid => {
    const j = await getJSON(`${ITUNES}/lookup?id=${pid}&media=podcast&entity=podcastEpisode&country=BR&limit=50`);
    const show = j.results.find(r => r.wrapperType === 'track' || r.kind === 'podcast');
    const eps = j.results.filter(r => r.wrapperType === 'podcastEpisode' && r.episodeUrl).map(e => ({
      id: 'ep:' + e.trackId, kind: 'episode', title: e.trackName, sub: e.collectionName,
      art: e.artworkUrl600 || e.artworkUrl160 || show?.artworkUrl600, src: e.episodeUrl,
      dur: (e.trackTimeMillis || 0) / 1000, date: e.releaseDate, desc: e.shortDescription || '', link: e.trackViewUrl, pid
    }));
    return { show: show ? podShow(show) : null, eps };
  }
};
// Deezer: paradas do Brasil. Usa JSONP porque a API do Deezer não libera acesso direto do navegador.
// As faixas vêm como prévia de 30 s; a música completa abre no Spotify/YouTube/Deezer.
function jsonp(url, plain) {
  return new Promise((res, rej) => {
    const cb = 'dz' + Math.random().toString(36).slice(2), s = document.createElement('script');
    const clean = () => { clearTimeout(t); delete window[cb]; s.remove(); };
    const t = setTimeout(() => { clean(); rej(new Error('tempo esgotado')); }, 12000);
    window[cb] = d => { clean(); d && d.error ? rej(new Error(d.error.message || 'Deezer')) : res(d); };
    s.onerror = () => { clean(); rej(new Error(/soundcloud/.test(url) ? 'o SoundCloud não liberou esse link' : 'Deezer indisponível')); };
    s.src = url + (url.includes('?') ? '&' : '?') + (plain ? '' : 'output=jsonp&') + 'callback=' + cb;
    document.head.appendChild(s);
  });
}
const DEEZER = 'https://api.deezer.com';
const dzTrack = (t, n) => ({
  id: 'dz:' + t.id, kind: 'preview', rank: n + 1, title: t.title_short || t.title, sub: t.artist?.name || '',
  art: t.album?.cover_big || t.album?.cover_medium || '', src: t.preview, dur: 30, full: t.duration, link: t.link, aid: t.artist?.id
});
// Playlists do Spotify equivalentes, conferidas (título e dono) na página do Spotify em 21/12/2026.
const SPL = {
  sertanejo: 'https://open.spotify.com/playlist/37i9dQZF1DXdSjVZQzv2tl',   // Esquenta Sertanejo (Spotify)
  funk: 'https://open.spotify.com/playlist/37i9dQZF1DWTkIwO2HDifB',        // Funk Hits (Spotify)
  pagode: 'https://open.spotify.com/playlist/05341M5VjVdmig3M7NGTOd',      // Pagode 2027 Atualizado (Ouvir Música)
  gospel: 'https://open.spotify.com/playlist/37i9dQZF1DXcb6CQIjdqKy',      // Top Christian & Gospel (Spotify)
  rock: 'https://open.spotify.com/playlist/3O0kKyRVt6TxYBTU4EYikO',        // Rock Nacional - As Melhores (Vip Music)
  eletronica: 'https://open.spotify.com/playlist/37i9dQZF1DX4dyzvuaRJ0n',  // mint (Spotify)
  flashback: 'https://open.spotify.com/playlist/37i9dQZF1DX4UtSsGT1Sbe',   // All Out 80s (Spotify)
  mundo: 'https://open.spotify.com/playlist/37i9dQZEVXbMDoHDwVN2tF'        // Top 50 - Global (Spotify)
};
// "Top Brasil" (todos os gêneros) tem id fixo; os demais gêneros são achados por busca de playlist editorial.
const CHARTS = [
  { name: 'Top Brasil', id: 1111141961, q: 'Top Brasil', spotify: 'https://open.spotify.com/playlist/37i9dQZEVXbMXbN3EUUhlg' },
  { name: 'Funk', q: 'Top Funk', spotify: SPL.funk }, { name: 'Sertanejo', q: 'Top Sertanejo', spotify: SPL.sertanejo }, { name: 'Pagode', q: 'Pagode Hits', spotify: SPL.pagode },
  { name: 'Rap e Trap', q: 'Rap Brasil' }, { name: 'Pop', q: 'Pop Brasil' }, { name: 'Gospel', q: 'Top Gospel', spotify: SPL.gospel },
  { name: 'Piseiro e Forró', q: 'Piseiro' }, { name: 'MPB', q: 'MPB' }, { name: 'Rock', q: 'Rock Brasil', spotify: SPL.rock },
  { name: 'Mundo', id: 3155776842, q: 'Top Mundo', spotify: SPL.mundo }
];
const Charts = {
  async playlistId(c) {
    if (c.id) return c.id;
    const r = await jsonp(`${DEEZER}/search/playlist?q=${encodeURIComponent(c.q)}&limit=15`);
    const list = r.data || [];
    const p = list.find(p => /deezer/i.test(p.user?.name || '')) || list[0];
    if (!p) throw new Error('playlist não encontrada');
    return (c.id = p.id);
  },
  async tracks(c) {
    let id;
    try { id = await this.playlistId(c); }
    catch (e) { if (!c.q) throw e; delete c.id; id = await this.playlistId({ q: c.q }); }
    const r = await jsonp(`${DEEZER}/playlist/${id}/tracks?limit=50`);
    return (r.data || []).filter(t => t.preview && t.readable !== false).map(dzTrack);
  }
};

// Links para buscar o mesmo conteúdo nas grandes plataformas (abre o app oficial)
const extLinks = q => {
  const e = encodeURIComponent(q);
  return [
    ['Spotify', `https://open.spotify.com/search/${e}`],
    ['YouTube Music', `https://music.youtube.com/search?q=${e}`],
    ['Apple Music', `https://music.apple.com/br/search?term=${e}`],
    ['Deezer', `https://www.deezer.com/search/${e}`]
  ];
};

// ---------- Renderização ----------
const remember = items => { items.forEach(i => cache[i.id] = i); return items; };
const isFav = id => favs.some(f => f.id === id);
const cur = () => queue[idx];

function itemRow(i, list) {
  const now = cur()?.id === i.id ? ' now' : '';
  const meta = i.kind === 'episode'
    ? [i.date ? new Date(i.date).toLocaleDateString('pt-BR') : '', i.dur ? fmt(i.dur) : ''].filter(Boolean).join(' · ')
    : i.kind === 'preview' ? [i.sub, YT_KEY ? (i.full ? fmt(i.full) : '') : 'prévia 30s'].filter(Boolean).join(' · ')
    : i.kind === 'sc' ? [i.sub, 'SoundCloud'].join(' · ')
    : i.kind === 'ytv' ? [i.sub, 'YouTube'].join(' · ')
    : i.kind === 'radio' ? ['● Ao vivo', i.sub].filter(Boolean).join(' · ')
    : [i.sub, i.dur ? fmt(i.dur) : ''].filter(Boolean).join(' · ');
  return `<li class="item${now}">
    ${list !== 'queue' && list !== 'favs' && i.rank ? `<span class="rank">${i.rank}</span>` : ''}
    <img src="${esc(i.art)}" alt="" loading="lazy">
    <div class="t" data-play="${esc(i.id)}" data-list="${esc(list)}"><b>${esc(i.title)}</b><span>${esc(meta)}</span></div>
    ${i.kind === 'episode' ? `<button class="ico dl${DL.has(i.id) ? ' on' : ''}" data-dl="${esc(i.id)}" aria-label="${DL.has(i.id) ? 'Baixado. Tocar para apagar' : 'Baixar para ouvir sem internet'}">${DL.has(i.id) ? '✓' : '⬇'}</button>` : ''}
    <button class="ico${isFav(i.id) ? ' on' : ''}" data-fav="${esc(i.id)}" aria-label="Favoritar">${isFav(i.id) ? '♥' : '♡'}</button>
    ${list === 'pl' ? `<button class="ico" data-plrm="${esc(i.id)}" aria-label="Tirar da playlist">✕</button>` : `<button class="ico" data-add="${esc(i.id)}" aria-label="Adicionar à playlist ou fila">+</button>`}
  </li>`;
}
const lists = {};
function listHTML(name, items) {
  lists[name] = remember(items).map(i => i.id);
  return items.length ? `<ul class="list">${items.map(i => itemRow(i, name)).join('')}</ul>` : '<p class="empty">Nada por aqui ainda.</p>';
}
const showTile = p => `<button class="tile" data-show="${esc(p.pid)}"><img src="${esc(p.art)}" alt="" loading="lazy"><b>${esc(p.title)}</b><span>${esc(p.sub)}</span></button>`;
const loading = () => view.innerHTML = '<p class="empty">Carregando…</p>';
const fail = e => `<div class="err">Não consegui carregar agora (${esc(e.message)}). Verifique a conexão e tente de novo.</div>`;

const GENRES = ['', 'Electronic', 'Hip-Hop/Rap', 'Pop', 'Rock', 'R&B/Soul', 'Lo-Fi', 'Latin', 'Jazz'];
const POD_TOPICS = ['Notícias', 'Tecnologia', 'Humor', 'Negócios', 'Histórias', 'Ciência', 'Esportes', 'True crime'];
let genre = '';

let chart = 0;
const hello = () => { const h = new Date().getHours(); return h >= 5 && h < 12 ? 'Bom dia' : h >= 12 && h < 18 ? 'Boa tarde' : 'Boa noite'; };
const spotifyFor = c => c.spotify || 'https://open.spotify.com/search/' + encodeURIComponent(c.q) + '/playlists';
function heroHTML(t) {
  return `<section class="hero">
    <img src="${esc(t.art)}" alt="">
    <div class="hero-t">
      <span class="hero-k">Nº 1 em ${esc(CHARTS[chart].name)} hoje</span>
      <b>${esc(t.title)}</b><span>${esc(t.sub)}</span>
      <button class="hero-b" data-play="${esc(t.id)}" data-list="top">▶ ${YT_KEY ? 'Tocar completa' : 'Tocar prévia'}</button>
    </div></section>`;
}
const cardHTML = (t, list) => `<button class="card" data-play="${esc(t.id)}" data-list="${list}">
  <span class="cover"><img src="${esc(t.art)}" alt="" loading="lazy"><i>${t.rank ?? ''}</i></span>
  <b>${esc(t.title)}</b><span>${esc(t.sub)}</span></button>`;
// ---------- Sugestão do momento (muda com manhã, tarde e noite) ----------
const SUGESTOES = {
  manha: ['Bom dia', 'Acústico', 'MPB leve', 'Café da manhã', 'Pop animado', 'Gospel'],
  tarde: ['Foco', 'Sertanejo', 'Pagode', 'Hits do momento', 'Rock', 'Treino'],
  noite: ['Relax', 'Romântica', 'Lo-fi', 'Barzinho', 'Jazz', 'Sertanejo apaixonado']
};
const PERIODO_NOME = { manha: 'da manhã', tarde: 'da tarde', noite: 'da noite' };
let sugQ = '';
// ---------- Estações por gênero: mistura de várias playlists editoriais, embaralhada ----------
const STATIONS = [
  { n: 'Rock', q: ['Rock Classics', 'Rock Brasil', 'Rock Hits'], c: '#b3261e', sp: SPL.rock },
  { n: 'Sertanejo', q: ['Top Sertanejo', 'Sertanejo Universitário', 'Modão'], c: '#8a6408', sp: SPL.sertanejo },
  { n: 'Gospel', q: ['Top Gospel', 'Louvor', 'Gospel Hits'], c: '#2e6fd1', sp: SPL.gospel },
  { n: 'Pagode', q: ['Pagode Hits', 'Pagode Anos 90', 'Samba'], c: '#9a4508', sp: SPL.pagode },
  { n: 'Funk', q: ['Top Funk', 'Funk Hits', 'Baile Funk'], c: '#8e24aa', sp: SPL.funk },
  { n: 'MPB', q: ['MPB', 'MPB Clássicos', 'Nova MPB'], c: '#2f8f83' },
  { n: 'Pop', q: ['Pop Brasil', 'Pop Hits', 'Hits do Momento'], c: '#d81b60' },
  { n: 'Eletrônica', q: ['Electronic Hits', 'Dance Hits', 'House'], c: '#3949ab', sp: SPL.eletronica },
  { n: 'Rap e Trap', q: ['Rap Brasil', 'Trap Brasil', 'Hip Hop Hits'], c: '#455a64' },
  { n: 'Forró', q: ['Forró', 'Piseiro', 'Forró das Antigas'], c: '#4f6b12' },
  { n: 'Românticas', q: ['Românticas', 'Love Songs', 'Flashback Romântico'], c: '#ad1457' },
  { n: 'Flashback', q: ['Flashback', 'Anos 80', 'Anos 90'], c: '#5d4037', sp: SPL.flashback }
];
async function playStation(n) {
  const st = STATIONS[n]; toast(`Sintonizando estação ${st.n}…`);
  const pls = await Promise.all(st.q.map(q => jsonp(`${DEEZER}/search/playlist?q=${encodeURIComponent(q)}&limit=5`).then(r => {
    const l = r.data || []; return l.find(p => /deezer/i.test(p.user?.name || '')) || l[0];
  }).catch(() => null)));
  const lists2 = await Promise.all(pls.filter(Boolean).map(p => jsonp(`${DEEZER}/playlist/${p.id}/tracks?limit=60`).then(r => r.data || []).catch(() => [])));
  const seen = new Set(), items = [];
  for (const t of lists2.flat()) if (t.preview && !seen.has(t.id)) { seen.add(t.id); items.push({ ...dzTrack(t, 0), rank: null }); }
  for (let k = items.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [items[k], items[j]] = [items[j], items[k]]; }
  if (!items.length) return toast('Não consegui sintonizar agora');
  setQueue(remember(items), 0, { name: 'Estação ' + st.n, sp: st.sp || spSearch(st.q[0]) }); openFull(true);
  $('#pSub').textContent = `Estação ${st.n} · ${items.length} músicas`;
}
// ---------- Playlists independentes (Audius: completas, só áudio) ----------
async function loadAuPlaylists() {
  const box = $('#aupl'); if (!box) return;
  try {
    const r = (await cached('aupl', () => Audius.playlists())).filter(p => p.n > 2).slice(0, 12);
    if (!r.length || !$('#aupl')) return;
    $('#aupl').innerHTML = `<h2>Playlists independentes</h2><p class="muted">Audius: completas e só áudio, tocam com a tela bloqueada.</p>
      <div class="row">${r.map(p => `<button class="card" data-aupl="${esc(p.apid)}" data-name="${esc(p.title)}"><span class="cover"><img src="${esc(p.art)}" alt="" loading="lazy"></span><b>${esc(p.title)}</b><span>${esc(p.sub)} · ${p.n} faixas</span></button>`).join('')}</div>`;
  } catch {}
}
async function renderAuPlaylist(id, name) {
  loading();
  try {
    const r = await Audius.playlistTracks(id);
    view.innerHTML = `<button class="lnk back" data-tab="inicio">‹ Início</button>
      <div class="plhead"><img src="${esc(r[0]?.art || 'icon.svg')}" alt=""><div><h2>${esc(name)}</h2><span class="muted">Playlist independente · ${r.length} faixas · só áudio</span></div></div>
      <div class="links">${r.length ? '<button class="pall" data-playall="aupl">▶ Tocar</button><button class="chipb" data-shuffle="aupl">⤮ Aleatório</button>' : ''}</div>
      ${listHTML('aupl', r)}`;
  } catch (e) { view.innerHTML = fail(e); }
}

async function loadSugestao(tries = 0) {
  const box = $('#sug'); if (!box) return;
  const per = periodo(), opts = SUGESTOES[per];
  if (!sugQ || !opts.includes(sugQ)) sugQ = opts[Math.floor(Math.random() * opts.length)];
  const q = sugQ;
  try {
    const r = await jsonp(`${DEEZER}/search/playlist?q=${encodeURIComponent(q)}&limit=10`);
    const l = (r.data || []).filter(p => p.nb_tracks >= 15);   // nada de playlist com 1 ou 2 músicas
    const p = l.find(p => /deezer/i.test(p.user?.name || '')) || l.sort((a, b) => b.nb_tracks - a.nb_tracks)[0];
    if (!p) { if (tries >= 3) return $('#sug')?.remove(); const o = SUGESTOES[per].filter(x => x !== q); sugQ = o[Math.floor(Math.random() * o.length)]; return loadSugestao(tries + 1); }
    if (!$('#sug') || q !== sugQ) return;
    $('#sug').innerHTML = `<img src="${esc(p.picture_medium)}" alt="">
      <div class="sug-t"><span>Sugestão ${PERIODO_NOME[per]}</span><b>${esc(p.title)}</b><em>${p.nb_tracks} ${p.nb_tracks === 1 ? 'música' : 'músicas'}</em></div>
      <button class="big" data-sugplay="${p.id}" data-name="${esc(p.title)}" aria-label="Tocar ${esc(p.title)}">▶</button>
      <button class="ico" data-sugnext aria-label="Outra sugestão">↻</button>`;
  } catch { $('#sug')?.remove(); }
}

function continueHTML() {
  const ep = load('lastEp', null); if (!ep) return '';
  const pos = load('pos', {})[ep.id] || 0, d = ep.dur || 0;
  if (!pos || (d && pos > d - 30)) return '';
  cache[ep.id] = ep; lists.cont = [ep.id];
  const pct = d ? Math.min(100, pos / d * 100) : 0;
  return `<h2>Continue ouvindo</h2>
    <button class="cont" data-play="${esc(ep.id)}" data-list="cont"><img src="${esc(ep.art)}" alt="">
    <span class="cont-t"><b>${esc(ep.title)}</b><span class="bar"><i style="width:${pct.toFixed(0)}%"></i></span>
    <span>${d ? 'Faltam ' + Math.ceil((d - pos) / 60) + ' min' : esc(ep.sub)}</span></span></button>`;
}
async function renderInicio() {
  const c = CHARTS[chart];
  view.innerHTML = `
    <div id="hero" class="hero skel"></div>
    <div class="chips">${CHARTS.map((x, n) => `<button data-chart="${n}" class="${n === chart ? 'on' : ''}">${esc(x.name)}</button>`).join('')}</div>
    <div class="hrow"><h2>Mais tocadas</h2><button class="lnk" data-playall="top">Tocar tudo</button></div>
    <div id="top" class="row"><p class="empty">Carregando ${esc(c.name)}…</p></div>
    <a class="spot" href="${esc(spotifyFor(c))}" target="_blank" rel="noopener">Ouvir no Spotify com a tela bloqueada ↗</a>
    <div id="sug" class="sug"><p class="muted">Escolhendo uma sugestão…</p></div>
    <h2>Estações por gênero</h2>
    <p class="muted">Toque e ouça uma mistura sem fim do estilo, com músicas completas.</p>
    <div class="row stations">${STATIONS.map((st, n) => `<button class="station" style="background:${st.c}" data-station="${n}"><b>${esc(st.n)}</b><span>▶ Estação</span></button>`).join('')}</div>
    <div id="aupl"></div>
    ${continueHTML()}
    <div class="hrow"><h2>Independentes · completas</h2><button class="lnk" data-playall="trend">Tocar tudo</button></div>
    <div class="chips">${GENRES.map(g => `<button data-genre="${esc(g)}" class="${g === genre ? 'on' : ''}">${g || 'Tudo'}</button>`).join('')}</div>
    <div id="trend"><p class="empty">Carregando…</p></div>`;
  cached('chart:' + c.name, () => Charts.tracks(c)).then(r => {
    if (CHARTS[chart] !== c) return;
    lists.top = remember(r).map(i => i.id);
    listCtx.top = { name: c.name, sp: spotifyFor(c) };
    $('#hero').outerHTML = r[0] ? heroHTML(r[0]) : '';
    $('#top').innerHTML = r.slice(1).map(t => cardHTML(t, 'top')).join('');
  }).catch(e => { if (CHARTS[chart] === c) { $('#hero').remove(); $('#top').innerHTML = fail(e); } });
  loadTrend();
  loadSugestao();
  loadAuPlaylists();
}
async function loadTrend() {
  const g = genre;
  try { const r = await cached('trend:' + g, () => Audius.trending(g)); if (g === genre && $('#trend')) $('#trend').innerHTML = listHTML('trend', r.slice(0, 15)); }
  catch (e) { if ($('#trend')) $('#trend').innerHTML = fail(e); }
}

let topic = POD_TOPICS[0];
// ---------- Rádios ao vivo (Radio Browser: catálogo aberto, sem chave) ----------
const RB = ['https://de1.api.radio-browser.info', 'https://nl1.api.radio-browser.info', 'https://at1.api.radio-browser.info'];
async function rbGet(path) {
  for (const h of RB) { try { const r = await fetch(h + path); if (r.ok) return { j: await r.json(), h }; } catch {} }
  throw new Error('rádios indisponíveis agora');
}
const radioItem = st => ({
  id: 'rd:' + st.stationuuid, kind: 'radio', uuid: st.stationuuid, title: (st.name || 'Rádio').trim(),
  sub: [st.state, (st.tags || '').split(',').filter(Boolean).slice(0, 2).join(', ')].filter(Boolean).join(' · '),
  art: /^https:/.test(st.favicon || '') ? st.favicon : 'icon-192.png', src: st.url_resolved || st.url, link: st.homepage
});
const RADIO_TAGS = [['', 'Mais ouvidas'], ['sertanejo', 'Sertanejo'], ['gospel', 'Gospel'], ['pop', 'Pop'], ['rock', 'Rock'], ['news', 'Notícias'], ['sports', 'Esportes'], ['mpb', 'MPB'], ['funk', 'Funk'], ['pagode', 'Pagode'], ['forro', 'Forró'], ['jazz', 'Jazz'], ['classical', 'Clássica']];
let rtag = '', rname = '';
const Radios = {
  async list(tag, name) {
    const key = `rb:${tag}:${name}`.toLowerCase(), c = load(key, null);
    if (c && Date.now() - c.t < 6 * 36e5) return c.r;
    const qs = new URLSearchParams({ countrycode: 'BR', hidebroken: 'true', is_https: 'true', order: 'clickcount', reverse: 'true', limit: '80' });
    if (tag) qs.set('tag', tag);
    if (name) qs.set('name', name);
    const { j } = await rbGet('/json/stations/search?' + qs);
    const seen = new Set(), r = [];
    for (const st of j) {                            // só links https (o app é https) e sem nomes repetidos
      const u = st.url_resolved || st.url || '', k = (st.name || '').trim().toLowerCase();
      if (!/^https:/.test(u) || !k || seen.has(k)) continue;
      seen.add(k); r.push(radioItem(st));
    }
    save(key, { t: Date.now(), r: r.slice(0, 50) });
    return r.slice(0, 50);
  },
  click(i) { rbGet('/json/url/' + i.uuid).catch(() => {}); }   // conta o clique no catálogo (ajuda o projeto)
};
function renderRadios() {
  view.innerHTML = `<h2>Rádios ao vivo</h2>
    <form id="rForm" class="sbar" role="search">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-4-4"></path></svg>
      <input id="rq" type="search" enterkeyhint="search" placeholder="Nome da rádio ou cidade" aria-label="Buscar rádio" value="${esc(rname)}" autocomplete="off">
    </form>
    <div class="chips">${RADIO_TAGS.map(([k, n]) => `<button data-rtag="${k}" class="${k === rtag && !rname ? 'on' : ''}">${n}</button>`).join('')}</div>
    <p class="muted">Rádios do Brasil, só áudio: tocam com a tela bloqueada e em segundo plano.</p>
    <div id="rlist"><p class="empty">Sintonizando…</p></div>`;
  $('#rForm').addEventListener('submit', e => { e.preventDefault(); rname = $('#rq').value.trim(); $('#rq').blur(); loadRadios(); });
  loadRadios();
}
async function loadRadios() {
  const box = $('#rlist'); if (!box) return;
  const tag = rname ? '' : rtag, name = rname;
  box.innerHTML = '<p class="empty">Sintonizando…</p>';
  try {
    const r = await Radios.list(tag, name);
    if (!$('#rlist') || tag !== (rname ? '' : rtag) || name !== rname) return;
    box.innerHTML = r.length ? listHTML('radios', r) : '<p class="empty">Nenhuma rádio encontrada. Tente outro nome.</p>';
  } catch (e) { box.innerHTML = fail(e); }
}

async function renderPodcasts() {
  view.innerHTML = `
    ${subs.length ? `<h2>Seguindo</h2><div class="row">${subs.map(showTile).join('')}</div>` : ''}
    <h2>Descobrir podcasts</h2>
    <div class="chips">${POD_TOPICS.map(t => `<button data-topic="${esc(t)}" class="${t === topic ? 'on' : ''}">${t}</button>`).join('')}</div>
    <div id="discover" class="row"><p class="empty">Carregando…</p></div>`;
  try { const r = await Pods.search(topic); $('#discover').innerHTML = r.map(showTile).join('') || '<p class="empty">Nenhum resultado.</p>'; }
  catch (e) { $('#discover').innerHTML = fail(e); }
}

async function renderShow(pid) {
  loading();
  try {
    const { show, eps } = await Pods.episodes(pid);
    const s = show || { pid, title: eps[0]?.sub || 'Podcast', art: eps[0]?.art, sub: '' };
    const following = subs.some(x => String(x.pid) === String(pid));
    view.innerHTML = `
      <div class="pod-head"><img src="${esc(s.art)}" alt=""><div><h2>${esc(s.title)}</h2><span class="muted">${esc(s.sub)}</span>
      <div class="links"><a href="#" data-follow="${esc(pid)}">${following ? '✓ Seguindo' : '+ Seguir'}</a></div></div></div>
      <div class="hrow"><h2>Episódios</h2><button class="pall" data-playall="show">▶ Tocar tudo</button></div>${listHTML('show', eps)}`;
    view.dataset.show = JSON.stringify(s);
  } catch (e) { view.innerHTML = fail(e); }
}

// ---------- Busca ----------
let sq = '', sfilter = 'tudo';
const FILTERS = [['tudo', 'Tudo'], ['youtube', 'YouTube'], ['musicas', 'Músicas'], ['audius', 'Audius'], ['artistas', 'Artistas'], ['podcasts', 'Podcasts']];
const Search = {
  deezer: q => jsonp(`${DEEZER}/search?q=${encodeURIComponent(q)}&limit=25`).then(r => (r.data || []).filter(t => t.preview).map((t, n) => ({ ...dzTrack(t, n), rank: null }))),
  artists: q => jsonp(`${DEEZER}/search/artist?q=${encodeURIComponent(q)}&limit=12`).then(r => (r.data || []).map(a => ({ aid: a.id, name: a.name, art: a.picture_medium, fans: a.nb_fan }))),
  artistTop: id => jsonp(`${DEEZER}/artist/${id}/top?limit=25`).then(r => (r.data || []).filter(t => t.preview).map((t, n) => ({ ...dzTrack(t, n), rank: null })))
};
const srcTag = i => i.kind === 'ytv' ? 'YouTube' : i.kind === 'sc' ? 'SoundCloud' : i.kind === 'preview' ? (YT_KEY ? 'YouTube' : 'prévia') : i.kind === 'music' ? 'Audius' : '';
function renderBusca() {
  const recent = load('recent', []);
  view.innerHTML = `
    <form id="sForm" class="sbar" role="search">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-4-4"></path></svg>
      <input id="sq" type="search" enterkeyhint="search" placeholder="Busque ou cole um link do SoundCloud" aria-label="Buscar" value="${esc(sq)}" autocomplete="off">
    </form>
    <div class="chips">${FILTERS.map(([k, n]) => `<button data-filter="${k}" class="${k === sfilter ? 'on' : ''}">${n}</button>`).join('')}</div>
    <button class="scpaste" data-scpaste><span class="sclogo" aria-hidden="true">☁</span><span><b>Colar link do SoundCloud</b><em>Música, playlist ou set de DJ, completo e sem vídeo</em></span></button>
    <div id="sres">${sq ? '' : recent.length ? `<h2>Buscas recentes</h2><div class="chips wrap">${recent.map(r => `<button data-recent="${esc(r)}">${esc(r)}</button>`).join('')}</div>` : '<p class="empty">Busque qualquer música do Brasil e do mundo. Os sucessos tocam completos pelo YouTube.<br><br>Dica: cole um link do SoundCloud (música, playlist ou DJ) para tocar completo aqui.</p>'}</div>`;
  $('#sForm').addEventListener('submit', e => { e.preventDefault(); const q = $('#sq').value.trim(); if (q) { $('#sq').blur(); doSearch(q); } });
  if (sq) doSearch(sq); else setTimeout(() => $('#sq')?.focus(), 50);
}
async function doSearch(q) {
  if (SC_RE.test(q.trim())) return scSearch(q.trim());
  sq = q;
  const rec = [q, ...load('recent', []).filter(r => r.toLowerCase() !== q.toLowerCase())].slice(0, 8); save('recent', rec);
  const box = $('#sres'); if (!box) return;
  const f = sfilter, want = k => f === 'tudo' || f === k;
  box.innerHTML = '<p class="empty">Buscando…</p>';
  let ytErr = null;
  const [yts, songs, indie, artists, pods] = await Promise.all([
    YT_KEY && want('youtube') ? YTD.search(q).catch(e => { ytErr = e; return { videos: [], playlists: [] }; }) : { videos: [], playlists: [] },
    want('musicas') ? Search.deezer(q).catch(() => []) : [],
    want('musicas') || f === 'audius' ? Audius.search(q).catch(() => []) : [],
    want('artistas') ? Search.artists(q).catch(() => []) : [],
    want('podcasts') ? Pods.search(q).catch(() => []) : []
  ]);
  if (sq !== q || sfilter !== f || !$('#sres')) return;
  const all = f === 'audius' ? indie : [...songs, ...indie.slice(0, f === 'tudo' ? 5 : 20)];
  remember(all); lists.search = all.map(i => i.id);
  const best = all[0];
  let h = '';
  if (best && f === 'tudo') h += `<h2>Melhor resultado</h2>
    <div class="best"><img src="${esc(best.art)}" alt=""><div class="t" data-play="${esc(best.id)}" data-list="search"><b>${esc(best.title)}</b><span>Música · ${esc(best.sub)}</span>${srcTag(best) ? `<em>${YT_KEY && best.kind === 'preview' ? 'Completa · YouTube' : esc(srcTag(best))}</em>` : ''}</div>
    <button class="big" data-play="${esc(best.id)}" data-list="search" aria-label="Tocar ${esc(best.title)}">▶</button></div>`;
  if (yts.playlists.length) h += `<h2>Playlists do YouTube</h2><div class="row">${yts.playlists.map(ytPlTile).join('')}</div>`;
  if (yts.videos.length) { remember(yts.videos); lists.ytv = yts.videos.map(i => i.id); h += `<div class="hrow"><h2>Vídeos do YouTube</h2><button class="lnk" data-playall="ytv">Tocar tudo</button></div><ul class="list">${yts.videos.slice(0, f === 'tudo' ? 6 : 25).map(i => itemRow(i, 'ytv')).join('')}</ul>`; }
  if (ytErr) h += `<p class="muted">YouTube: ${esc(ytErr.message)}.</p>`;
  if (artists.length) h += `<h2>Artistas</h2><div class="row">${artists.slice(0, f === 'tudo' ? 6 : 12).map(a => `<button class="artist" data-artist="${a.aid}" data-name="${esc(a.name)}"><img src="${esc(a.art)}" alt="" loading="lazy"><b>${esc(a.name)}</b></button>`).join('')}</div>`;
  if (all.length) h += `<h2>${f === 'audius' ? 'Audius · completas, só áudio' : 'Músicas'}</h2>${f === 'audius' ? '<p class="muted">Tocam com a tela bloqueada e em segundo plano.</p>' : ''}<ul class="list">${all.slice(f === 'tudo' ? 1 : 0, f === 'tudo' ? 9 : 40).map(i => itemRow(i, 'search')).join('')}</ul>`;
  if (pods.length) h += `<h2>Podcasts</h2><div class="row">${pods.slice(0, 12).map(showTile).join('')}</div>`;
  h += `<h2>Ouvir “${esc(q)}” em outros apps</h2><div class="links">${extLinks(q).map(([n, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener">${n} ↗</a>`).join('')}</div>`;
  box.innerHTML = (best || artists.length || pods.length || yts.videos.length || yts.playlists.length) ? h : '<p class="empty">Nada encontrado. Tente outro nome.</p>' + h;
}
function pasteSheet() {
  openSheet(`<h2 id="sheetT">Colar link do SoundCloud</h2>
    <p class="muted">No app do SoundCloud: Compartilhar › Copiar link. Depois cole aqui.</p>
    <form id="scForm" class="plform"><input id="scLink" inputmode="url" placeholder="https://soundcloud.com/..." aria-label="Link do SoundCloud"><button class="pall">Tocar</button></form>`);
}
document.addEventListener('submit', e => {
  if (e.target.id !== 'scForm') return;
  e.preventDefault();
  const v = $('#scLink').value.trim(); closeSheet();
  if (!SC_RE.test(v)) return toast('Isso não parece um link do SoundCloud');
  if (tab !== 'busca') { tab = 'busca'; setTabs(); render(); }
  $('#sq').value = v; scSearch(v);
});
async function scSearch(q) {
  const box = $('#sres'); if (!box) return;
  box.innerHTML = '<p class="empty">Abrindo link do SoundCloud…</p>';
  try {
    const i = await scResolve(q);
    remember([i]); lists.search = [i.id];
    const saved = load('scSaved', []);
    if (!saved.some(x => x.id === i.id)) save('scSaved', [i, ...saved].slice(0, 30));
    box.innerHTML = `<h2>SoundCloud</h2>
      <div class="best"><img src="${esc(i.art || 'icon-192.png')}" alt=""><div class="t" data-play="${esc(i.id)}" data-list="search"><b>${esc(i.title)}</b><span>${esc(i.sub)}</span><em>Completa · SoundCloud</em></div>
      <button class="big" data-play="${esc(i.id)}" data-list="search" aria-label="Tocar ${esc(i.title)}">▶</button></div>
      <p class="muted">${i.guessed ? 'O SoundCloud não mandou os detalhes desse link. Toque no ▶: o nome e a capa aparecem quando começar a tocar. ' : ''}Salvo em Biblioteca › SoundCloud. Use o + para pôr numa playlist.</p>
      <ul class="list">${itemRow(i, 'search')}</ul>`;
  } catch (e) { box.innerHTML = fail(e); }
}
async function renderArtist(id, name) {
  loading();
  try {
    const r = await Search.artistTop(id);
    listCtx.artist = { name: name, sp: spSearch(name, 'artists'), kind: 'artista' };
    view.innerHTML = `<button class="lnk back" data-tab="busca">‹ Voltar</button>
      <div class="hrow"><h2>${esc(name)}</h2><button class="pall" data-playall="artist">▶ Tocar tudo</button></div>${listHTML('artist', r)}`;
  } catch (e) { view.innerHTML = fail(e); }
}

// ---------- Playlists ----------
const savePls = () => save('playlists', pls);
const getPl = id => pls.find(p => p.id === id);
const plCover = p => p.items.find(i => i.art)?.art || 'icon.svg';
function newPl(name, first) {
  const p = { id: 'pl' + Date.now().toString(36), name: name.trim() || 'Minha playlist', items: first ? [first] : [] };
  pls.unshift(p); savePls(); return p;
}
function addToPl(p, item) {
  if (!item) return false;
  if (p.items.some(i => i.id === item.id)) return false;
  p.items.push(item); savePls(); return true;
}
function openSheet(html) { $('#sheetBody').innerHTML = html; $('#sheet').hidden = false; setTimeout(() => $('#sheetBody input')?.focus(), 60); }
function closeSheet() { $('#sheet').hidden = true; $('#sheetBody').innerHTML = ''; }
let addItem = null, nameOk = null;
function addSheet(item) {
  addItem = item; nameOk = null;
  openSheet(`<h2 id="sheetT">Adicionar “${esc(item.title)}”</h2>
    <button class="opt" data-addq>Tocar em seguida <span>fila</span></button>
    ${pls.map(p => `<button class="opt" data-addpl="${esc(p.id)}"><img src="${esc(plCover(p))}" alt="">${esc(p.name)} <span>${p.items.length}</span></button>`).join('')}
    <form id="plForm" class="plform"><input id="plName" maxlength="40" placeholder="Nova playlist" aria-label="Nome da nova playlist"><button class="pall">Criar</button></form>`);
}
function nameSheet(title, value, onOk) {
  openSheet(`<h2 id="sheetT">${esc(title)}</h2><form id="plForm" class="plform"><input id="plName" maxlength="40" value="${esc(value)}" aria-label="Nome da playlist"><button class="pall">Salvar</button></form>`);
  nameOk = onOk;
}
function toast(msg) { const t = $('#toast') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'toast' })); t.textContent = msg; t.className = 'show'; clearTimeout(toast.t); toast.t = setTimeout(() => t.className = '', 1800); }
function renderPlaylist(id) {
  const p = getPl(id); if (!p) { tab = 'biblioteca'; return render(); }
  plId = id; tab = 'playlist';
  view.innerHTML = `<button class="lnk back" data-tab="biblioteca">‹ Biblioteca</button>
    <div class="plhead"><img src="${esc(plCover(p))}" alt=""><div><h2>${esc(p.name)}</h2><span class="muted">${p.items.length} ${p.items.length === 1 ? 'música' : 'músicas'}</span></div></div>
    <div class="links">
      ${p.items.length ? '<button class="pall" data-playall="pl">▶ Tocar</button><button class="chipb" data-shuffle="pl">⤮ Aleatório</button>' : ''}
      <button class="chipb" data-plrename>Renomear</button><button class="chipb" data-pldel>Excluir</button>
    </div>
    ${p.items.length ? listHTML('pl', p.items) : '<p class="empty">Playlist vazia. Toque no + ao lado de qualquer música para adicionar aqui.</p>'}`;
}

function renderBiblioteca() {
  view.innerHTML = `${queue.length ? `<div class="hrow"><h2>Tocando agora · fila</h2><a href="#" class="lnk" data-clear>Limpar</a></div><ul class="list">${(lists.queue = remember(queue).map(i => i.id), queue.slice(Math.max(0, idx), idx + 6).map(i => itemRow(i, 'queue')).join(''))}</ul>` : ''}<div class="hrow"><h2>Minhas playlists</h2><button class="lnk" data-plnew>+ Nova</button></div>
    ${pls.length ? `<div class="row">${pls.map(p => `<button class="card" data-pl="${esc(p.id)}"><span class="cover"><img src="${esc(plCover(p))}" alt="" loading="lazy"></span><b>${esc(p.name)}</b><span>${p.items.length} músicas</span></button>`).join('')}</div>` : '<p class="muted">Crie sua primeira playlist com o + ao lado de qualquer música.</p>'}
    <div class="hrow"><h2>Favoritos</h2>${favs.length ? '<button class="pall" data-playall="favs">▶ Tocar tudo</button>' : ''}</div>${listHTML('favs', favs)}
    ${DL.ids.size ? '<h2>Baixados · sem internet</h2><div id="dls"><p class="muted">Carregando…</p></div>' : ''}
    ${(() => { const sv = load('scSaved', []); return sv.length ? `<h2>SoundCloud</h2>${listHTML('scs', sv)}` : ''; })()}
    ${subs.length ? `<h2>Podcasts seguidos</h2><div class="row">${subs.map(showTile).join('')}</div>` : ''}`;
}
async function loadDownloads() {
  const box = $('#dls'); if (!box) return;
  const all = (await DL.all()).sort((a, b) => b.at - a.at);
  const total = all.reduce((n, r) => n + (r.size || 0), 0);
  box.innerHTML = `<p class="muted">${all.length} ${all.length === 1 ? 'episódio' : 'episódios'} · ${mb(total)} no aparelho</p>${listHTML('dls', all.map(r => r.meta))}`;
}
function renderFila() {
  view.innerHTML = `<h2>Fila</h2>${queue.length ? `<p class="muted">${queue.length} itens · <a href="#" data-clear>limpar fila</a></p>` : ''}${listHTML('queue', queue)}`;
}

function render() {
  delete view.dataset.show;
  ({ inicio: renderInicio, busca: renderBusca, playlist: () => renderPlaylist(plId), biblioteca: () => { renderBiblioteca(); loadDownloads(); }, radios: renderRadios, podcasts: renderPodcasts, fila: renderFila }[tab] || renderInicio)();
  scrollTo(0, 0);
}
function setTabs() { const t = tab === 'playlist' ? 'biblioteca' : tab; document.querySelectorAll('.tabs button[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === t)); }

// ---------- Player ----------
const spSearch = (q, type = 'playlists') => `https://open.spotify.com/search/${encodeURIComponent(q)}/${type}`;
const listCtx = {};                               // de onde vem cada lista: nome + link equivalente no Spotify
let qctx = load('qctx', null);
function setQueue(items, start, ctx) { queue = items.slice(); idx = start; qctx = ctx || null; save('qctx', qctx); persist(); playCurrent(); }
function persist() { save('queue', queue); save('idx', idx); }

// ---------- YouTube (música completa das paradas) ----------
const YT_KEY = (window.MJM_CONFIG || {}).youtubeKey || '';
let ytReady = null, yt = null, eng = 'audio', ytTimer = 0;
const loadYT = () => ytReady ||= new Promise(res => {
  window.onYouTubeIframeAPIReady = res;
  const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s);
});
// Busca no YouTube: vídeos e playlists numa só chamada (gasta 1 das ~100 buscas grátis do dia).
// Resultados ficam guardados 24 h no aparelho para economizar.
const unent = t => { const x = document.createElement('textarea'); x.innerHTML = t || ''; return x.value; };
const ytThumb = sn => sn?.thumbnails?.high?.url || sn?.thumbnails?.medium?.url || sn?.thumbnails?.default?.url || '';
const ytVideo = (vid, sn) => ({ id: 'yt:' + vid, kind: 'ytv', vid, title: unent(sn.title), sub: unent(sn.videoOwnerChannelTitle || sn.channelTitle || 'YouTube'), art: ytThumb(sn), link: 'https://www.youtube.com/watch?v=' + vid });
const YTAPI = 'https://www.googleapis.com/youtube/v3';
async function ytGet(url) {                  // explica o motivo exato quando o YouTube recusa
  const r = await fetch(url);
  if (r.ok) return r.json();
  let reason = '';
  try { const j = await r.json(); reason = j.error?.errors?.[0]?.reason || j.error?.details?.[0]?.reason || j.error?.status || ''; } catch {}
  if (/quota|rateLimit/i.test(reason)) throw new Error('limite diário do YouTube atingido, volta amanhã de manhã');
  if (/REFERRER|referer|forbidden|PERMISSION|blocked/i.test(reason) || r.status === 403) throw new Error('a chave do YouTube não liberou este endereço (' + location.host + ') no Google Cloud');
  if (/keyInvalid|API_KEY_INVALID/i.test(reason) || r.status === 400) throw new Error('a chave do YouTube está inválida');
  throw new Error('YouTube indisponível agora');
}
const YTD = {
  async search(q) {
    const key = 'yts:' + q.toLowerCase(), c = load(key, null);
    if (c && Date.now() - c.t < 864e5) return c.r;
    const j = await ytGet(`${YTAPI}/search?part=snippet&type=video,playlist&maxResults=25&regionCode=BR&relevanceLanguage=pt&q=${encodeURIComponent(q)}&key=${YT_KEY}`);
    const r = { videos: [], playlists: [] };
    for (const it of j.items || []) {
      if (it.id.videoId) r.videos.push(ytVideo(it.id.videoId, it.snippet));
      else if (it.id.playlistId) r.playlists.push({ plid: it.id.playlistId, title: unent(it.snippet.title), sub: unent(it.snippet.channelTitle), art: ytThumb(it.snippet) });
    }
    save(key, { t: Date.now(), r });
    return r;
  },
  async playlist(plid) {
    const key = 'ytp:' + plid, c = load(key, null);
    if (c && Date.now() - c.t < 864e5) return c.r;
    let items = [], page = '';
    for (let n = 0; n < 4; n++) {          // até 200 vídeos; cada página custa 1 unidade só
      const j = await ytGet(`${YTAPI}/playlistItems?part=snippet&maxResults=50&playlistId=${plid}${page ? '&pageToken=' + page : ''}&key=${YT_KEY}`);
      items = items.concat((j.items || []).filter(it => it.snippet?.resourceId?.videoId && !/^(Private|Deleted) video$/.test(it.snippet.title)).map(it => ytVideo(it.snippet.resourceId.videoId, it.snippet)));
      if (!(page = j.nextPageToken)) break;
    }
    save(key, { t: Date.now(), r: items });
    return items;
  }
};
const ytPlTile = p => `<button class="card" data-ytpl="${esc(p.plid)}" data-name="${esc(p.title)}"><span class="cover wide"><img src="${esc(p.art)}" alt="" loading="lazy"><i class="pl-badge">Playlist</i></span><b>${esc(p.title)}</b><span>${esc(p.sub)}</span></button>`;
async function renderYtPlaylist(plid, name) {
  loading();
  try {
    const r = await YTD.playlist(plid);
    listCtx.ytpl = { name, sp: spSearch(name) };
    view.innerHTML = `<button class="lnk back" data-tab="busca">‹ Voltar</button>
      <div class="plhead"><img src="${esc(r[0]?.art || 'icon.svg')}" alt=""><div><h2>${esc(name)}</h2><span class="muted">Playlist do YouTube · ${r.length} vídeos</span></div></div>
      <div class="links">${r.length ? '<button class="pall" data-playall="ytpl">▶ Tocar</button><button class="chipb" data-shuffle="ytpl">⤮ Aleatório</button><button class="chipb" data-ytsave>Salvar nas minhas playlists</button>' : ''}</div>
      ${listHTML('ytpl', r)}`;
    view.dataset.ytname = name;
  } catch (e) { view.innerHTML = fail(e); }
}

let ytWarned = false;
async function ytFind(i) {
  const map = load('ytmap', {});
  const have = map[i.id];
  if (Array.isArray(have) && have.length) return have[0];
  if (typeof have === 'string') return have;
  const q = `${i.title} ${i.sub}`;
  const j = await ytGet(`https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&videoCategoryId=10&regionCode=BR&maxResults=3&q=${encodeURIComponent(q)}&key=${YT_KEY}`);
  const vs = (j.items || []).map(x => x.id?.videoId).filter(Boolean);
  if (!vs.length) throw new Error('não encontrado no YouTube');
  map[i.id] = vs; save('ytmap', map);
  return vs[0];
}
async function ytPlay(vid) {
  await loadYT();
  eng = 'yt'; player.classList.add('video'); document.body.classList.add('vid');
  if (!yt) {
    yt = await new Promise(res => {
      const p = new YT.Player('yt', {
        width: '100%', height: '100%', videoId: vid,
        playerVars: { autoplay: 1, playsinline: 1, rel: 0 },
        events: { onReady: () => res(p), onStateChange: ytState, onError: ytErr }
      });
    });
    yt.playVideo();
  } else yt.loadVideoById(vid);
  clearInterval(ytTimer);
  ytTimer = setInterval(() => eng === 'yt' && tick(yt.getCurrentTime?.() || 0, yt.getDuration?.() || 0), 500);
}
function ytState(e) {
  if (eng !== 'yt') return;
  if (e.data === 1) errRun = 0;
  if (e.data === 0) autoNext();                  // terminou: próxima (ou para, se o timer pedir)
  $('#play').textContent = e.data === 1 ? '⏸' : '▶';
}
function ytErr() {                               // vídeo bloqueado para incorporar: toca a prévia
  const i = cur(); if (!i || eng !== 'yt') return;
  if (i.kind === 'ytv') { $('#pSub').textContent = 'Vídeo indisponível aqui. Pulando…'; return setTimeout(() => go(1), 1200); }
  const m = load('ytmap', {}), l = Array.isArray(m[i.id]) ? m[i.id].slice(1) : [];
  if (l.length) { m[i.id] = l; save('ytmap', m); return ytPlay(l[0]); }   // tenta o próximo vídeo, sem nova busca
  delete m[i.id]; save('ytmap', m);
  playAudio(i, true, `${i.sub} · vídeo indisponível, prévia 30s`);
}
function stopAll() {
  audio.pause();
  if (yt?.stopVideo) yt.stopVideo();
  if (sc && eng === 'sc') sc.pause();
  clearInterval(ytTimer);
  eng = 'audio'; player.classList.remove('video', 'sc'); document.body.classList.remove('vid');
}

// ---------- SoundCloud (cole um link: música, playlist ou perfil) ----------
const SC_RE = /^(https?:\/\/)?((www|m|on)\.)?soundcloud\.com\/\S+/i;
const scUrl = u => (/^https?:/i.test(u) ? u : 'https://' + u).replace('//m.soundcloud.com', '//soundcloud.com').split('?')[0];
function scGuess(url) {                          // nome provisório a partir do próprio link
  const parts = new URL(url).pathname.split('/').filter(Boolean).map(p => decodeURIComponent(p));
  const nice = t => t.replace(/^.*:/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim();
  const title = nice(parts[parts.length - 1] || 'SoundCloud');
  const by = parts[0] === 'discover' ? 'SoundCloud · Descobrir' : nice(parts[0] || 'SoundCloud');
  return { title, by };
}
async function scResolve(raw) {
  const url = scUrl(raw.trim());
  const base = { id: 'sc:' + url, kind: 'sc', src: url, link: url };
  try {
    const o = await jsonp(`https://soundcloud.com/oembed?format=js&url=${encodeURIComponent(url)}`, true);
    if (o && o.title) {
      const [title, by] = o.title.split(/ by (?=[^]*$)/);
      return { ...base, title: title || o.title, sub: o.author_name || by || 'SoundCloud', art: o.thumbnail_url || '' };
    }
  } catch {}
  const g = scGuess(url);                        // sem informações: toca mesmo assim, e o player completa nome e capa
  return { ...base, title: g.title, sub: g.by, art: '', guessed: true };
}
function scMeta() {                               // atualiza nome/capa com o que está tocando no SoundCloud
  sc.getCurrentSound(snd => {
    const i = cur(); if (!snd || !i || i.kind !== 'sc') return;
    const art = (snd.artwork_url || snd.user?.avatar_url || '').replace('-large', '-t500x500');
    $('#pTitle').textContent = snd.title || i.title;
    $('#pSub').textContent = (snd.user?.username || i.sub) + ' · SoundCloud';
    if (art) $('#pArt').src = art;
    if (i.guessed) {                              // guarda os dados certos para a Biblioteca
      i.title = snd.title || i.title; i.sub = snd.user?.username || i.sub; i.art = art || i.art; i.guessed = false;
      const sv = load('scSaved', []).map(x => x.id === i.id ? { ...x, title: i.title, sub: i.sub, art: i.art, guessed: false } : x);
      save('scSaved', sv); persist();
    }
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: snd.title || i.title, artist: snd.user?.username || i.sub, artwork: art ? [{ src: art, sizes: '500x500' }] : [] });
  });
}
let scReady = null, sc = null, scFrame = null, scInfo = { pos: 0, dur: 0, playing: false };
const loadSC = () => scReady ||= new Promise((res, rej) => {
  const s = document.createElement('script'); s.src = 'https://w.soundcloud.com/player/api.js';
  s.onload = res; s.onerror = () => rej(new Error('SoundCloud indisponível')); document.head.appendChild(s);
});
const scSrc = url => `https://w.soundcloud.com/player/?url=${encodeURIComponent(url)}&auto_play=true&visual=false&show_comments=false&hide_related=true&color=%23ff4f8b`;
async function scPlay(i) {
  await loadSC();
  eng = 'sc'; player.classList.add('sc'); document.body.classList.add('vid');
  scInfo = { pos: 0, dur: 0, playing: false };
  if (!sc) {
    scFrame = document.createElement('iframe');
    scFrame.allow = 'autoplay'; scFrame.title = 'Player do SoundCloud';
    scFrame.src = scSrc(i.src); $('#scBox').appendChild(scFrame);
    sc = SC.Widget(scFrame);
    const E = SC.Widget.Events;
    sc.bind(E.READY, () => { if (eng === 'sc') sc.play(); });
    sc.bind(E.PLAY, () => { if (eng !== 'sc') return; errRun = 0; scInfo.playing = true; $('#play').textContent = '⏸'; sc.getDuration(d => scInfo.dur = d / 1000); scMeta(); });
    sc.bind(E.PAUSE, () => { if (eng === 'sc') { scInfo.playing = false; $('#play').textContent = '▶'; } });
    sc.bind(E.PLAY_PROGRESS, e => { if (eng !== 'sc') return; scInfo.pos = e.currentPosition / 1000; tick(scInfo.pos, scInfo.dur); });
    sc.bind(E.FINISH, () => {               // numa playlist do SoundCloud, só passa adiante na última faixa
      if (eng !== 'sc') return;
      sc.getSounds(list => sc.getCurrentSoundIndex(k => { if (!list || k >= list.length - 1) autoNext(); }));
    });
    sc.bind(E.ERROR, () => { if (eng === 'sc') { $('#pSub').textContent = 'Não foi possível tocar no SoundCloud. Pulando…'; setTimeout(() => go(1), 1500); } });
  } else sc.load(i.src, { auto_play: true, visual: false, show_comments: false, hide_related: true, color: '#ff4f8b' });
}


function playAudio(i, autoplay, note) {
  stopAll();
  if (i.kind === 'radio' && autoplay) Radios.click(i);
  if (i.kind === 'episode') save('lastEp', i);
  if (dlUrl) { URL.revokeObjectURL(dlUrl); dlUrl = null; }
  if (i.kind === 'episode' && DL.has(i.id)) {          // baixado: toca direto do aparelho, sem internet
    return DL.get(i.id).then(rec => {
      if (cur()?.id !== i.id) return;
      if (rec) { dlUrl = URL.createObjectURL(rec.blob); audio.src = dlUrl; } else audio.src = i.src;
      audio.currentTime = load('pos', {})[i.id] || 0; audio.playbackRate = rate;
      if (autoplay) audio.play().catch(() => {});
      if (note) $('#pSub').textContent = note;
    });
  }
  audio.src = i.src;
  const pos = load('pos', {})[i.id];
  if (pos && i.kind === 'episode') audio.currentTime = pos;   // retoma episódios de onde parou
  audio.playbackRate = i.kind === 'episode' ? rate : 1;
  if (autoplay) audio.play().catch(() => {});
  if (note) $('#pSub').textContent = note;
}
async function playCurrent(autoplay = true) {
  const i = cur(); if (!i) return;
  showPlayer(i);
  document.querySelectorAll('.item').forEach(li => li.classList.toggle('now', li.querySelector('[data-play]')?.dataset.play === i.id));
  if (i.kind === 'sc') { if (!autoplay) return; stopAll(); return scPlay(i); }
  if (i.kind === 'ytv') { if (!autoplay) return; stopAll(); $('#pSub').textContent = `${i.sub} · YouTube`; return ytPlay(i.vid); }
  if (i.kind === 'preview' && YT_KEY && !autoplay) return;  // ao abrir o app, espera o play
  if (i.kind === 'preview' && YT_KEY) {
    stopAll();
    $('#pSub').textContent = `${i.sub} · buscando no YouTube…`;
    try {
      const vid = await ytFind(i);
      if (cur() !== i) return;                   // usuário já trocou de música
      $('#pSub').textContent = `${i.sub} · YouTube`;
      return ytPlay(vid);
    } catch (e) {
      if (cur() !== i) return;
      if (!ytWarned) { ytWarned = true; toast('Prévia de 30s: ' + e.message); setTimeout(() => toast('Prévia de 30s: ' + e.message), 2200); }
      return playAudio(i, true, `${i.sub} · prévia 30s (${e.message})`);
    }
  }
  playAudio(i, autoplay);
}
function showPlayer(i) {
  $('#player').hidden = false;
  $('#pArt').src = i.art || 'icon.svg';
  $('#pTitle').textContent = i.title;
  $('#pSub').textContent = i.kind === 'preview' && !YT_KEY ? `${i.sub} · prévia 30s` : i.sub;
  $('#pFav').textContent = isFav(i.id) ? '♥' : '♡';
  $('#pFav').classList.toggle('on', isFav(i.id));

  ['back', 'fwd', 'rate'].forEach(b => $('#' + b).style.display = i.kind === 'episode' ? '' : 'none');
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: i.title, artist: i.sub, artwork: i.art ? [{ src: i.art, sizes: '480x480' }] : [] });
  }
}
let radio = load('radio', true);   // rádio automática: ao acabar a fila, continua com músicas parecidas
let radioBusy = false;
async function radioMore() {
  if (radioBusy) return false;
  radioBusy = true;
  try {
    const seed = [...queue].reverse().find(i => i.kind !== 'episode' && i.kind !== 'radio');
    if (!seed) return false;
    let aid = seed.aid;
    if (!aid) {                                   // YouTube/SoundCloud/Audius: acha o artista pelo nome
      const q = seed.kind === 'ytv' ? seed.title.replace(/\(.*?\)|\[.*?\]|official|video|clipe|ao vivo|lyric[s]?/gi, ' ') : `${seed.title} ${seed.sub}`;
      const r = await jsonp(`${DEEZER}/search?q=${encodeURIComponent(q.trim())}&limit=1`);
      aid = r.data?.[0]?.artist?.id;
    }
    if (!aid) return false;
    const r = await jsonp(`${DEEZER}/artist/${aid}/radio?limit=40`);
    const have = new Set(queue.map(i => i.id));
    const add = (r.data || []).filter(t => t.preview && !have.has('dz:' + t.id)).slice(0, 20).map((t, n) => ({ ...dzTrack(t, n), rank: null, radio: true }));
    if (!add.length) return false;
    queue.push(...remember(add)); persist();
    return true;
  } catch { return false; } finally { radioBusy = false; }
}
const go = async d => {
  if (d > 0 && idx + d >= queue.length && radio) {
    $('#pSub').textContent = 'Buscando músicas parecidas…';
    if (await radioMore()) toast('Rádio: mais músicas parecidas na fila');
  }
  if (idx + d >= 0 && idx + d < queue.length) { idx += d; persist(); playCurrent(); }
};
function setRadioBtn() { const b = $('#radio'); b.classList.toggle('on', radio); b.setAttribute('aria-pressed', radio); b.title = radio ? 'Rádio automática ligada' : 'Rádio automática desligada'; }
$('#radio').onclick = () => { radio = !radio; save('radio', radio); setRadioBtn(); toast(radio ? 'Rádio automática ligada: ao acabar, toca músicas parecidas' : 'Rádio automática desligada'); };
setRadioBtn();
let rate = load('rate', 1);
$('#rate').textContent = rate + '×';

audio.addEventListener('play', () => $('#play').textContent = '⏸');
audio.addEventListener('pause', () => $('#play').textContent = '▶');
audio.addEventListener('ended', () => eng === 'audio' && autoNext());
let errRun = 0;                                       // erros seguidos; zera quando algo toca
audio.addEventListener('playing', () => errRun = 0);
audio.addEventListener('error', () => {
  if (eng !== 'audio' || !audio.getAttribute('src')) return;
  if (++errRun >= 3) { errRun = 0; $('#pSub').textContent = navigator.onLine ? 'Vários itens indisponíveis. Parei de pular.' : 'Sem internet. Ouça seus podcasts baixados.'; return toast('Parei de pular: ' + (navigator.onLine ? 'itens indisponíveis' : 'sem internet')); }
  $('#pSub').textContent = cur()?.kind === 'radio' ? 'Rádio fora do ar agora. Pulando…' : 'Não foi possível tocar este item. Pulando…';
  setTimeout(() => go(1), 1500);
});
let lastSave = 0;
function tick(t, d) {
  $('#tCur').textContent = fmt(t);
  if (cur()?.kind === 'radio') { $('#tDur').textContent = '● AO VIVO'; $('#seek').value = 1000; return; }
  $('#tDur').textContent = fmt(d);
  if (!seeking && d) $('#seek').value = t / d * 1000;
}
audio.addEventListener('timeupdate', () => {
  if (eng !== 'audio') return;
  tick(audio.currentTime, audio.duration || cur()?.dur || 0);
  const i = cur();
  if (i?.kind === 'episode' && Date.now() - lastSave > 5000) {
    lastSave = Date.now(); const p = load('pos', {}); p[i.id] = audio.currentTime; save('pos', p);
  }
});
let seeking = false;
$('#seek').addEventListener('input', () => seeking = true);
$('#seek').addEventListener('change', e => {
  const f = e.target.value / 1000;
  if (cur()?.kind === 'radio') { seeking = false; e.target.value = 1000; return; }
  if (eng === 'yt') { const d = yt.getDuration?.() || 0; if (d) yt.seekTo(f * d, true); }
  else if (eng === 'sc') { if (scInfo.dur) sc.seekTo(f * scInfo.dur * 1000); }
  else { const d = audio.duration || 0; if (d) audio.currentTime = f * d; }
  seeking = false;
});
function playPause(want) {                         // want: true = tocar, false = pausar, undefined = alternar
  if (eng === 'yt') { const on = yt.getPlayerState?.() === 1; if (want === undefined ? on : !want) yt.pauseVideo(); else yt.playVideo(); return; }
  if (eng === 'sc') { if (want === undefined) sc.toggle(); else want ? sc.play() : sc.pause(); return; }
  if (want !== false && (cur()?.kind === 'sc' || cur()?.kind === 'ytv' || (cur()?.kind === 'preview' && YT_KEY && !audio.getAttribute('src')) || (!audio.getAttribute('src') && cur()))) return playCurrent();
  if (want === undefined ? audio.paused : want) audio.play().catch(() => {}); else audio.pause();
}
$('#play').onclick = () => playPause();
$('#prev').onclick = () => {
  const t = eng === 'yt' ? (yt.getCurrentTime?.() || 0) : eng === 'sc' ? scInfo.pos : audio.currentTime;
  if (t > 5) eng === 'yt' ? yt.seekTo(0, true) : eng === 'sc' ? sc.seekTo(0) : audio.currentTime = 0; else go(-1);
};
$('#next').onclick = () => go(1);
$('#back').onclick = () => audio.currentTime = Math.max(0, audio.currentTime - 15);
$('#fwd').onclick = () => audio.currentTime += 30;
$('#rate').onclick = () => { const r = [1, 1.25, 1.5, 1.75, 2, 0.75]; rate = r[(r.indexOf(rate) + 1) % r.length]; audio.playbackRate = rate; save('rate', rate); $('#rate').textContent = rate + '×'; };
$('#pFav').onclick = () => { const i = cur(); if (i) toggleFav(i); showPlayer(i); };
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => playPause(true));
  ms.setActionHandler('pause', () => playPause(false));
  ms.setActionHandler('previoustrack', () => $('#prev').click());
  ms.setActionHandler('nexttrack', () => go(1));
  const jump = s => { if (eng === 'yt') yt.seekTo(Math.max(0, (yt.getCurrentTime?.() || 0) + s), true); else if (eng === 'sc') sc.seekTo(Math.max(0, scInfo.pos + s) * 1000); else if (cur()?.kind !== 'radio') audio.currentTime = Math.max(0, audio.currentTime + s); };
  try { ms.setActionHandler('seekbackward', () => jump(-15)); ms.setActionHandler('seekforward', () => jump(30)); } catch {}
}

function toggleFav(i) {
  favs = isFav(i.id) ? favs.filter(f => f.id !== i.id) : [i, ...favs];
  save('favs', favs);
}

// ---------- Eventos ----------
document.addEventListener('click', e => {
  const t = e.target.closest('[data-play],[data-fav],[data-add],[data-station],[data-aupl],[data-rtag],[data-scpaste],[data-dl],[data-dldel],[data-sugplay],[data-sugnext],[data-ytpl],[data-ytsave],[data-addq],[data-addpl],[data-pl],[data-plnew],[data-plrm],[data-plrename],[data-pldel],[data-shuffle],[data-sheetclose],[data-show],[data-filter],[data-recent],[data-artist],[data-playall],[data-chart],[data-genre],[data-topic],[data-follow],[data-clear],[data-tab]');
  if (!t) return;
  const d = t.dataset;
  if (d.play) {
    const ids = lists[d.list] || [d.play];
    setQueue(ids.map(id => cache[id]).filter(Boolean), ids.indexOf(d.play), listCtx[d.list]);
  } else if (d.fav) {
    toggleFav(cache[d.fav]); t.classList.toggle('on'); t.textContent = isFav(d.fav) ? '♥' : '♡';
    if (cur()?.id === d.fav) showPlayer(cur());
  } else if (d.station !== undefined) {
    playStation(+d.station);
  } else if (d.aupl) {
    renderAuPlaylist(d.aupl, d.name); scrollTo(0, 0);
  } else if (d.rtag !== undefined) {
    rtag = d.rtag; rname = ''; $('#rq').value = '';
    t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t)); loadRadios();
  } else if (d.scpaste !== undefined) {
    const go2 = txt => { const m = (txt || '').match(/https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\/\S+/i); if (m) { $('#sq').value = m[0]; scSearch(m[0]); } else pasteSheet(); };
    if (navigator.clipboard?.readText) navigator.clipboard.readText().then(go2, () => pasteSheet()); else pasteSheet();
  } else if (d.dl) {
    const i = cache[d.dl]; if (!i) return;
    if (DL.has(i.id)) {
      openSheet(`<h2 id="sheetT">Apagar o download?</h2><p class="muted">“${esc(i.title)}” continua disponível online.</p>
        <div class="links"><button class="pall danger" data-dldel="${esc(i.id)}">Apagar</button><button class="chipb" data-sheetclose>Cancelar</button></div>`);
    } else if (!DL.busy[i.id]) {
      DL.busy[i.id] = 1; t.classList.add('busy'); t.textContent = '0%';
      DL.download(i, f => { if (f) t.textContent = Math.floor(f * 100) + '%'; })
        .then(() => { t.textContent = '✓'; t.classList.add('on'); toast('Baixado: dá para ouvir sem internet'); })
        .catch(e => { t.textContent = '⬇'; toast(e.message); })
        .finally(() => { delete DL.busy[i.id]; t.classList.remove('busy'); });
    }
  } else if (d.dldel) {
    DL.remove(d.dldel).then(() => { closeSheet(); toast('Download apagado'); if (tab === 'biblioteca') render(); else document.querySelectorAll(`[data-dl="${CSS.escape(d.dldel)}"]`).forEach(b => { b.textContent = '⬇'; b.classList.remove('on'); }); });
  } else if (d.sugplay) {
    jsonp(`${DEEZER}/playlist/${d.sugplay}/tracks?limit=60`).then(r => {
      const items = remember((r.data || []).filter(t => t.preview).map((t, n) => ({ ...dzTrack(t, n), rank: null })));
      for (let k = items.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [items[k], items[j]] = [items[j], items[k]]; }
      if (items.length) { setQueue(items, 0, { name: d.name, sp: spSearch(d.name) }); openFull(true); }
    }).catch(() => toast('Não consegui abrir a sugestão'));
  } else if (d.sugnext !== undefined) {
    const opts = SUGESTOES[periodo()].filter(x => x !== sugQ); sugQ = opts[Math.floor(Math.random() * opts.length)]; loadSugestao();
  } else if (d.ytpl) {
    renderYtPlaylist(d.ytpl, d.name); scrollTo(0, 0);
  } else if (d.ytsave !== undefined) {
    const items = (lists.ytpl || []).map(id => cache[id]).filter(Boolean);
    const p = newPl(view.dataset.ytname || 'Playlist do YouTube'); p.items = items; savePls(); toast(`Salva: ${p.name}`);
  } else if (d.add) {
    if (cache[d.add]) addSheet(cache[d.add]);
  } else if (d.addq !== undefined) {
    if (addItem) { queue.splice(idx + 1, 0, addItem); if (idx < 0) { idx = 0; playCurrent(); } persist(); }
    closeSheet(); toast('Vai tocar em seguida');
  } else if (d.addpl) {
    const p = getPl(d.addpl); const ok = p && addToPl(p, addItem);
    closeSheet(); toast(ok ? `Adicionada a ${p.name}` : 'Já está nessa playlist');
  } else if (d.sheetclose !== undefined) {
    closeSheet();
  } else if (d.plnew !== undefined) {
    addItem = null; nameSheet('Nova playlist', '', n => { const p = newPl(n); renderPlaylist(p.id); });
  } else if (d.pl) {
    renderPlaylist(d.pl); setTabs(); scrollTo(0, 0);
  } else if (d.plrm) {
    const p = getPl(plId); if (p) { p.items = p.items.filter(i => i.id !== d.plrm); savePls(); renderPlaylist(plId); }
  } else if (d.plrename !== undefined) {
    const p = getPl(plId); if (p) nameSheet('Renomear playlist', p.name, n => { p.name = n.trim() || p.name; savePls(); renderPlaylist(p.id); });
  } else if (d.pldel !== undefined) {
    const p = getPl(plId);
    if (p) openSheet(`<h2 id="sheetT">Excluir “${esc(p.name)}”?</h2><p class="muted">As músicas continuam no app. Só a playlist é apagada.</p>
      <div class="links"><button class="pall danger" data-plconfirm>Excluir</button><button class="chipb" data-sheetclose>Cancelar</button></div>`);
  } else if (d.shuffle) {
    const items = (lists[d.shuffle] || []).map(id => cache[id]).filter(Boolean);
    for (let k = items.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [items[k], items[j]] = [items[j], items[k]]; }
    if (items.length) { setQueue(items, 0, listCtx[d.shuffle]); openFull(true); }
  } else if (d.show) {
    renderShow(d.show); scrollTo(0, 0);
  } else if (d.filter) {
    sfilter = d.filter; t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t));
    if (sq) doSearch(sq);
  } else if (d.recent) {
    $('#sq').value = d.recent; doSearch(d.recent);
  } else if (d.artist) {
    renderArtist(d.artist, d.name); scrollTo(0, 0);
  } else if (d.playall) {
    const items = (lists[d.playall] || []).map(id => cache[id]).filter(Boolean);
    if (items.length) { setQueue(items, 0, listCtx[d.playall]); openFull(true); }
  } else if (d.chart !== undefined) {
    chart = +d.chart; renderInicio();
  } else if (d.genre !== undefined) {
    genre = d.genre;
    t.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t));
    $('#trend').innerHTML = '<p class="empty">Carregando…</p>'; loadTrend();
  } else if (d.topic) {
    topic = d.topic; renderPodcasts();
  } else if (d.follow) {
    e.preventDefault();
    const s = JSON.parse(view.dataset.show || 'null');
    if (subs.some(x => String(x.pid) === d.follow)) subs = subs.filter(x => String(x.pid) !== d.follow);
    else if (s) subs = [s, ...subs];
    save('subs', subs);
    t.textContent = subs.some(x => String(x.pid) === d.follow) ? '✓ Seguindo' : '+ Seguir';
  } else if (d.clear !== undefined) {
    e.preventDefault(); audio.pause(); queue = []; idx = -1; persist(); $('#player').hidden = true; render();
  } else if (d.tab) {
    tab = d.tab; setTabs(); render();
  }
});

// ---------- Player em tela cheia ----------
function openFull(on) {
  player.classList.toggle('full', on);
  document.body.classList.toggle('noscroll', on);
}
$('.ptop img').addEventListener('click', () => openFull(true));
$('.pinfo').addEventListener('click', () => openFull(!player.classList.contains('full')));
$('#pClose').onclick = () => openFull(false);
addEventListener('keydown', e => { if (e.key === 'Escape') openFull(false); });

document.addEventListener('click', e => {
  if (!e.target.closest('[data-plconfirm]')) return;
  pls = pls.filter(p => p.id !== plId); savePls(); closeSheet(); tab = 'biblioteca'; setTabs(); render(); toast('Playlist excluída');
});
document.addEventListener('submit', e => {
  if (e.target.id !== 'plForm') return;
  e.preventDefault();
  const n = $('#plName').value;
  if (nameOk) { const f = nameOk; nameOk = null; closeSheet(); return f(n); }
  if (!n.trim()) return;
  const p = newPl(n, addItem); closeSheet(); toast(`Criada: ${p.name}`);
  if (tab === 'biblioteca') render();
});
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });
$('#pAdd').onclick = () => cur() && addSheet(cur());

// ---------- ↗ Ouvir em outro app: esta música ou a playlist inteira ----------
$('#ext').onclick = () => {
  const i = cur(); if (!i) return;
  const a = (href, title, sub) => `<a class="opt" href="${esc(href)}" target="_blank" rel="noopener" data-sheetclose>${title}<span>${sub}</span></a>`;
  let h = '';
  if (i.kind === 'radio') h = i.link ? a(i.link, 'Site da rádio', '↗') : '';
  else if (i.kind === 'episode') h = i.link ? a(i.link, 'Abrir no Apple Podcasts', '↗') : '';
  else {
    const q = `${i.title} ${i.sub}`.replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s+/g, ' ').trim();
    h = a(spSearch(q, 'tracks'), 'Esta música no Spotify', esc(i.title));
    if (qctx?.sp) h += a(qctx.sp, qctx.kind === 'artista' ? 'O artista no Spotify' : /\/playlist\//.test(qctx.sp) ? 'A playlist inteira no Spotify' : 'Buscar playlists parecidas no Spotify', esc(qctx.name || ''));
    else if (queue.length > 1) h += `<p class="muted">A playlist inteira no Spotify aparece quando você toca o Top Brasil, um gênero, uma Estação, a Sugestão, um artista ou uma playlist do YouTube.</p>`;
    h += a(`https://music.youtube.com/search?q=${encodeURIComponent(q)}`, 'Esta música no YouTube Music', '↗');
  }
  openSheet(`<h2 id="sheetT">Ouvir em outro app</h2>${h || '<p class="muted">Nada para abrir aqui.</p>'}<p class="muted">No Spotify toca sem vídeo e com a tela bloqueada.</p>`);
};

// ---------- ⏾ Timer para dormir ----------
let sleepT = 0, sleepEnd = 0, sleepTrack = false, sleepTick = 0;
function setSleep(min) {
  clearTimeout(sleepT); clearInterval(sleepTick); sleepT = 0; sleepEnd = 0; sleepTrack = false;
  if (min === 'track') sleepTrack = true;
  else if (min > 0) {
    sleepEnd = Date.now() + min * 60000;
    sleepT = setTimeout(() => sleepNow(), min * 60000);
    sleepTick = setInterval(sleepLabel, 20000);
  }
  sleepLabel();
  toast(min === 'track' ? 'Timer: para no fim desta música' : min > 0 ? `Timer: para em ${min} min` : 'Timer desligado');
}
function sleepNow() {
  playPause(false); setSleep(0); toast('Boa noite! A música foi pausada pelo timer.');
}
function sleepLabel() {
  const b = $('#sleep'), on = sleepTrack || sleepEnd;
  b.classList.toggle('on', !!on);
  b.textContent = sleepEnd ? Math.max(1, Math.ceil((sleepEnd - Date.now()) / 60000)) + "'" : sleepTrack ? '⏾1' : '⏾';
  b.setAttribute('aria-label', on ? (sleepEnd ? `Timer: ${b.textContent.replace("'", ' min')} restantes` : 'Timer: no fim da música') : 'Timer para dormir');
}
$('#sleep').onclick = () => {
  const o = (v, t) => `<button class="opt" data-sleep="${v}">${t}</button>`;
  openSheet(`<h2 id="sheetT">Timer para dormir</h2>
    ${sleepEnd || sleepTrack ? `<p class="muted">${sleepEnd ? 'Para em ' + Math.ceil((sleepEnd - Date.now()) / 60000) + ' min.' : 'Para no fim desta música.'}</p>` : ''}
    ${o(15, '15 minutos')}${o(30, '30 minutos')}${o(45, '45 minutos')}${o(60, '1 hora')}${o('track', 'No fim desta música')}
    ${sleepEnd || sleepTrack ? o(0, 'Desligar timer') : ''}`);
};
document.addEventListener('click', e => { const b = e.target.closest('[data-sleep]'); if (!b) return; closeSheet(); const v = b.dataset.sleep; setSleep(v === 'track' ? 'track' : +v); });
// fim natural de uma música: respeita o timer "no fim desta música"
function autoNext() { if (sleepTrack) return sleepNow(); go(1); }

// ---------- Frase do momento ----------
const FRASES = {
  manha: [
    'Café na mão e trilha sonora no ponto.',
    'Hoje é dia de fazer acontecer.',
    'Começa leve, termina gigante.',
    'Um passo de cada vez, no ritmo certo.',
    'Bom dia é música boa logo cedo.',
    'Acorda o sorriso, o resto vem junto.',
    'Novo dia, nova playlist, nova chance.',
    'Quem planta cedo colhe refrão.',
    'Seu melhor ainda está por vir.',
    'Energia boa entra pelos ouvidos.'
  ],
  tarde: [
    'Metade do dia feita. Segue no ritmo.',
    'Respira fundo e aumenta o volume.',
    'O cansaço passa, a conquista fica.',
    'Uma música boa muda a tarde inteira.',
    'Foco no que importa, som no talo.',
    'Você está mais perto do que imagina.',
    'Pausa pro café e pro refrão favorito.',
    'Pequenos avanços também são vitória.',
    'Bota uma pra animar e bora terminar.',
    'Persistência é o hit que nunca sai de moda.'
  ],
  noite: [
    'Missão cumprida. Agora é relaxar.',
    'A noite pede uma trilha especial.',
    'Descansa: amanhã tem mais.',
    'Gratidão pelo dia, paz pra noite.',
    'Desacelera e deixa a música cuidar.',
    'Hoje valeu. Amanhã vale mais.',
    'Luz baixa, som bom, mente leve.',
    'Quem sonha alto dorme sorrindo.',
    'Fecha o dia com sua música favorita.',
    'Você foi longe hoje. Orgulho disso.'
  ]
};
const periodo = () => { const h = new Date().getHours(); return h >= 5 && h < 12 ? 'manha' : h >= 12 && h < 18 ? 'tarde' : 'noite'; };
let lastFrase = '';
function novaFrase() {
  const l = FRASES[periodo()].filter(f => f !== lastFrase);
  lastFrase = l[Math.floor(Math.random() * l.length)];
  $('#mood').textContent = lastFrase;
}

// ---------- Início ----------
$('#hello').textContent = hello();
novaFrase();
$('#mood').onclick = novaFrase;
document.addEventListener('visibilitychange', () => { if (!document.hidden) { $('#hello').textContent = hello(); novaFrase(); } });
if (cur()) playCurrent(false);
render();
// ---------- Atualização automática ----------
// Quando há versão nova no site, mostra um aviso; ao voltar para o app, confere de novo.
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  const hadCtrl = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then(reg => {
    const check = () => reg.update().catch(() => {});
    setInterval(check, 30 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadCtrl || document.getElementById('upd')) return;
    const b = document.createElement('button');
    b.id = 'upd'; b.innerHTML = '<b>Nova versão do app</b><span>Atualizar</span>';
    b.onclick = () => location.reload();
    document.body.appendChild(b);
  });
}
}
