'use strict';

/* Longform — a personal YouTube client that only shows videos longer than N minutes.
   Everything (API key, channels, cached feed, watched list) lives in this device's localStorage. */

const API = 'https://www.googleapis.com/youtube/v3';
const OAUTH_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const SHORTS_MAX_MIN = 3; // Shorts can be up to 3 minutes, so the cutoff never goes below this
const KEYS = {
  settings: 'lf.settings',
  channels: 'lf.channels',
  feed: 'lf.feed',
  watched: 'lf.watched',
  quota: 'lf.searchQuota',
  oauthState: 'lf.oauthState',
};
const DEFAULT_SETTINGS = {
  apiKey: '',
  clientId: '',
  minMinutes: 5,
  perChannel: 15,
  hideWatched: false,
  autoRefreshMin: 60,
};
const VIEWS = ['feed', 'search', 'channels', 'settings'];
const TITLES = { feed: 'Subscriptions', search: 'Search', channels: 'Channels', settings: 'Settings' };

/* ---------- storage ---------- */

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
  },
  remove(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } },
};

const state = {
  settings: { ...DEFAULT_SETTINGS, ...store.get(KEYS.settings, {}) },
  channels: store.get(KEYS.channels, []),
  feed: store.get(KEYS.feed, null),
  watched: new Set(store.get(KEYS.watched, [])),
  view: 'feed',
  channelFilter: '',
  refreshing: false,
  progress: '',
  search: { q: '', order: 'relevance', length: 'any', all: [], seen: new Set(), next: null, loading: false, searched: false },
  watchId: null,
  watchFromApp: false,
  watchCache: new Map(),
};

/* ---------- small helpers ---------- */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function minSeconds() {
  const m = Number(state.settings.minMinutes);
  return Math.max(SHORTS_MAX_MIN, Number.isFinite(m) ? m : 5) * 60;
}
const passes = v => !v.live && v.duration > minSeconds();

function parseDuration(iso) {
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso || '');
  if (!m) return 0;
  const [, w, d, h, min, s] = m.map(x => Number(x) || 0);
  return w * 604800 + d * 86400 + h * 3600 + min * 60 + Math.floor(s);
}

function fmtDuration(total) {
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
function ago(ms) {
  const diff = (ms - Date.now()) / 1000;
  const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [unit, secs] of units) {
    if (Math.abs(diff) >= secs) return rtf.format(Math.round(diff / secs), unit);
  }
  return 'just now';
}

function pickThumb(t = {}) {
  return (t.medium || t.high || t.standard || t.default || {}).url || '';
}

function uploadsId(channelId) {
  return channelId.startsWith('UC') ? 'UU' + channelId.slice(2) : channelId;
}

async function pool(items, size, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  });
  await Promise.all(workers);
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

function pacificDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}
function searchesToday() {
  const q = store.get(KEYS.quota, {});
  return q.date === pacificDate() ? q.n : 0;
}
function countSearch() {
  store.set(KEYS.quota, { date: pacificDate(), n: searchesToday() + 1 });
}

let toastTimer;
function toast(msg, kind = 'info', ms = 4000) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function saveSettings() { store.set(KEYS.settings, state.settings); }
function saveChannels() { store.set(KEYS.channels, state.channels); }
function saveWatched() { store.set(KEYS.watched, [...state.watched].slice(-5000)); }

/* ---------- YouTube API ---------- */

class ApiError extends Error {
  constructor(message, reasons = [], status = 0) {
    super(message);
    this.reasons = reasons;
    this.status = status;
  }
}

async function yt(path, params = {}, token = null) {
  if (!token && !state.settings.apiKey) throw new ApiError('Add your YouTube API key in Settings first.');
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  else url.searchParams.set('key', state.settings.apiKey);

  const res = await fetch(url, { headers });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const err = data.error || {};
    const reasons = [
      ...(err.errors || []).map(x => x.reason),
      ...(err.details || []).map(x => x.reason),
    ].filter(Boolean);
    throw new ApiError(err.message || `HTTP ${res.status}`, reasons, res.status);
  }
  return data;
}

function friendly(e) {
  const msg = e?.message || '';
  const r = (e?.reasons || []).join(' ');
  if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded|RATE_LIMIT/.test(r)) {
    return 'The YouTube API daily quota is used up. It resets at midnight Pacific time (9am in Paris).';
  }
  if (/API_KEY_INVALID|keyInvalid/.test(r) || /API key not valid/i.test(msg)) return 'The API key is not valid. Check it in Settings.';
  if (/REFERRER|referer/i.test(r + msg)) return `This API key is restricted to other websites. Add ${location.origin}/* to the key's website restrictions in Google Cloud.`;
  if (/accessNotConfigured|SERVICE_DISABLED/.test(r) || /has not been used|is disabled/i.test(msg)) return 'YouTube Data API v3 is not enabled in your Google Cloud project.';
  if (e?.status === 401) return 'Google sign-in expired. Please sign in again.';
  if (e instanceof TypeError) return 'Network error. Check your connection.';
  return msg || 'Something went wrong.';
}

function toVideo(v) {
  const sn = v.snippet || {};
  const live = sn.liveBroadcastContent && sn.liveBroadcastContent !== 'none' ? sn.liveBroadcastContent : null;
  return {
    id: v.id,
    title: sn.title || '(untitled)',
    channelId: sn.channelId || '',
    channelTitle: sn.channelTitle || '',
    publishedAt: sn.publishedAt || '',
    thumb: pickThumb(sn.thumbnails),
    duration: parseDuration(v.contentDetails?.duration),
    live,
    views: v.statistics?.viewCount != null ? Number(v.statistics.viewCount) : null,
    embeddable: v.status?.embeddable !== false,
    description: sn.description || '',
  };
}

async function getVideos(ids) {
  const out = [];
  await pool(chunk(ids, 50), 4, async group => {
    const d = await yt('videos', { part: 'snippet,contentDetails,statistics,status', id: group.join(','), maxResults: 50 });
    for (const v of d.items || []) out.push(toVideo(v));
  });
  return out;
}

async function getChannels(ids) {
  const out = [];
  await pool(chunk(ids, 50), 4, async group => {
    const d = await yt('channels', { part: 'snippet', id: group.join(','), maxResults: 50 });
    for (const c of d.items || []) out.push({ id: c.id, title: c.snippet?.title || c.id, thumb: pickThumb(c.snippet?.thumbnails) });
  });
  return out;
}

/* ---------- feed ---------- */

function setProgress(text) {
  state.progress = text;
  const el = $('#feed-status');
  if (el) el.textContent = text;
}

async function refreshFeed({ silent = false } = {}) {
  if (state.refreshing) return;
  if (!state.settings.apiKey) { if (!silent) toast('Add your API key in Settings first.', 'error'); return; }
  if (!state.channels.length) { if (!silent) toast('Add some channels first.', 'error'); return; }

  state.refreshing = true;
  if (state.view === 'feed') render();
  setProgress(`Checking ${state.channels.length} channels…`);

  const ids = [];
  let fatal = null;
  let empty = 0;
  let done = 0;
  const perChannel = clamp(Number(state.settings.perChannel) || 15, 1, 50);

  try {
    await pool(state.channels, 6, async ch => {
      if (fatal) return;
      try {
        const d = await yt('playlistItems', { part: 'contentDetails', playlistId: uploadsId(ch.id), maxResults: perChannel });
        for (const it of d.items || []) if (it.contentDetails?.videoId) ids.push(it.contentDetails.videoId);
      } catch (e) {
        if (e.status === 404) empty++; else fatal = e;
      }
      done++;
      setProgress(`Checking channels… ${done}/${state.channels.length}`);
    });
    if (fatal) throw fatal;

    setProgress('Loading video details…');
    const videos = (await getVideos([...new Set(ids)]))
      .map(({ description, ...rest }) => rest)
      .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
    state.feed = { fetchedAt: Date.now(), videos };
    if (!store.set(KEYS.feed, state.feed)) {
      // Storage full: keep only what passes the filter.
      store.set(KEYS.feed, { ...state.feed, videos: videos.filter(passes) });
    }
    if (!silent) toast(`Feed updated${empty ? ` (${empty} channel${empty > 1 ? 's' : ''} had no uploads)` : ''}.`);
  } catch (e) {
    toast(friendly(e), 'error', 8000);
  } finally {
    state.refreshing = false;
    setProgress('');
    if (state.view === 'feed') render();
  }
}

/* ---------- search ---------- */

async function runSearch({ more = false } = {}) {
  const s = state.search;
  if (s.loading || !s.q.trim()) return;
  if (!state.settings.apiKey) { toast('Add your API key in Settings first.', 'error'); return; }
  if (!more) { s.all = []; s.seen = new Set(); s.next = null; }
  s.loading = true;
  s.searched = true;
  render();

  try {
    let pages = 0;
    let added = 0;
    do {
      const d = await yt('search', {
        part: 'id',
        type: 'video',
        q: s.q.trim(),
        order: s.order,
        videoDuration: s.length === 'any' ? undefined : s.length,
        maxResults: 50,
        pageToken: s.next || undefined,
      });
      countSearch();
      pages++;
      s.next = d.nextPageToken || null;
      const ids = (d.items || []).map(i => i.id?.videoId).filter(id => id && !s.seen.has(id));
      ids.forEach(id => s.seen.add(id));
      if (ids.length) {
        const byId = new Map((await getVideos(ids)).map(v => [v.id, v]));
        for (const id of ids) {
          const v = byId.get(id);
          if (!v) continue;
          s.all.push(v);
          if (passes(v)) added++;
        }
      }
    } while (added < 12 && s.next && pages < 3);
  } catch (e) {
    toast(friendly(e), 'error', 8000);
  } finally {
    s.loading = false;
    render();
  }
}

/* ---------- channels ---------- */

function mergeChannels(list) {
  const have = new Set(state.channels.map(c => c.id));
  let added = 0;
  for (const c of list) {
    if (!c?.id || have.has(c.id)) continue;
    have.add(c.id);
    state.channels.push({ id: c.id, title: c.title || c.id, thumb: c.thumb || '' });
    added++;
  }
  state.channels.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
  saveChannels();
  return added;
}

async function addChannelFromInput(input) {
  let text = input.trim();
  if (!text) return;
  try { text = decodeURIComponent(text); } catch { /* keep as typed */ }
  const idMatch = /(UC[\w-]{22})/.exec(text);
  const handleMatch = /@([^\s/?#]+)/.exec(text);
  let params;
  if (idMatch) params = { id: idMatch[1] };
  else if (handleMatch) params = { forHandle: '@' + handleMatch[1] };
  else if (/^[^\s/?#]+$/.test(text)) params = { forHandle: '@' + text };
  else throw new Error('Paste a channel link, an @handle, or a channel ID (starts with UC).');

  const d = await yt('channels', { part: 'snippet', ...params });
  const c = d.items?.[0];
  if (!c) throw new Error('Channel not found.');
  const added = mergeChannels([{ id: c.id, title: c.snippet?.title, thumb: pickThumb(c.snippet?.thumbnails) }]);
  return { title: c.snippet?.title || c.id, added };
}

function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function importFile(file) {
  const text = await file.text();
  let list = [];
  if (/^\s*[[{]/.test(text)) {
    const data = JSON.parse(text);
    const arr = Array.isArray(data) ? data : data.channels;
    if (!Array.isArray(arr)) throw new Error('That JSON file has no channel list in it.');
    list = arr.filter(c => /^UC[\w-]{22}$/.test(c?.id || ''));
  } else {
    // Google Takeout subscriptions.csv (headers may be in any language: find the UC… column per row)
    for (const row of parseCSV(text.replace(/^﻿/, ''))) {
      const idx = row.findIndex(cell => /^UC[\w-]{22}$/.test(cell.trim()));
      if (idx === -1) continue;
      const title = (row[idx + 2] ?? row[row.length - 1] ?? '').trim();
      list.push({ id: row[idx].trim(), title: title && !/^https?:/.test(title) ? title : '' });
    }
  }
  if (!list.length) throw new Error('No channels found in that file.');

  // Fill in names and avatars when we have an API key (1 quota unit per 50 channels).
  if (state.settings.apiKey && list.some(c => !c.thumb)) {
    try {
      const info = new Map((await getChannels(list.map(c => c.id))).map(c => [c.id, c]));
      list = list.map(c => ({ ...c, ...(info.get(c.id) || {}) }));
    } catch { /* names from the file are good enough */ }
  }
  return { found: list.length, added: mergeChannels(list) };
}

async function downloadJSON(filename, data) {
  const text = JSON.stringify(data, null, 2);
  // On iPhone the share sheet is the friendliest route (Save to Files, AirDrop, Messages…).
  try {
    const file = new File([text], filename, { type: 'application/json' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] });
      return;
    }
  } catch (e) {
    if (e?.name === 'AbortError') return; // user closed the share sheet
    /* otherwise fall back to a plain download */
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function exportChannels() {
  return downloadJSON('longform-channels.json', { app: 'longform', exportedAt: new Date().toISOString(), channels: state.channels });
}

/* ---------- full backup (settings + channels + watched) ---------- */

const BACKUP_VERSION = 1;

function buildBackup() {
  return {
    app: 'longform',
    kind: 'backup',
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    settings: state.settings,
    channels: state.channels,
    watched: [...state.watched],
  };
}

function exportAllData() {
  return downloadJSON(`longform-backup-${new Date().toISOString().slice(0, 10)}.json`, buildBackup());
}

async function copyAllData() {
  if (!navigator.clipboard?.writeText) throw new Error('This browser can’t copy to the clipboard. Use Export all data instead.');
  await navigator.clipboard.writeText(JSON.stringify(buildBackup()));
}

// Only accept known settings with the right types; anything else keeps its current value.
function sanitizeSettings(raw, current) {
  const out = { ...current };
  if (!raw || typeof raw !== 'object') return out;
  const str = k => { if (typeof raw[k] === 'string') out[k] = raw[k].trim(); };
  const num = (k, lo, hi, round) => {
    const n = Number(raw[k]);
    if (raw[k] !== '' && raw[k] != null && Number.isFinite(n)) out[k] = round ? Math.round(clamp(n, lo, hi)) : clamp(n, lo, hi);
  };
  str('apiKey');
  str('clientId');
  num('minMinutes', SHORTS_MAX_MIN, 600, false);
  num('perChannel', 1, 50, true);
  num('autoRefreshMin', 0, 1440, true);
  if (typeof raw.hideWatched === 'boolean') out.hideWatched = raw.hideWatched;
  return out;
}

function importAllData(text) {
  let data;
  try { data = JSON.parse(String(text).trim()); } catch { throw new Error('That isn’t valid Longform backup data (not JSON).'); }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.app !== 'longform') {
    throw new Error('That doesn’t look like Longform backup data.');
  }
  if (typeof data.version === 'number' && data.version > BACKUP_VERSION) {
    throw new Error('That backup was made by a newer version of Longform. Update the app and try again.');
  }

  const hasSettings = data.settings && typeof data.settings === 'object';
  if (hasSettings) {
    state.settings = sanitizeSettings(data.settings, state.settings);
    saveSettings();
  }

  let channelsAdded = 0;
  if (Array.isArray(data.channels)) {
    channelsAdded = mergeChannels(data.channels.filter(c => /^UC[\w-]{22}$/.test(c?.id || '')));
  }

  let watchedAdded = 0;
  if (Array.isArray(data.watched)) {
    const before = state.watched.size;
    for (const id of data.watched) if (typeof id === 'string' && id) state.watched.add(id);
    watchedAdded = state.watched.size - before;
    saveWatched();
  }

  return { hasSettings, channelsAdded, watchedAdded };
}

/* ---------- Google sign-in (redirect flow, works in home-screen apps) ---------- */

function redirectUri() {
  return location.origin + location.pathname;
}

function startGoogleImport() {
  if (!state.settings.clientId) {
    toast('Add an OAuth client ID in Settings first — or import a Takeout file instead.', 'error', 6000);
    return;
  }
  const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-');
  store.set(KEYS.oauthState, nonce);
  const p = new URLSearchParams({
    client_id: state.settings.clientId,
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: OAUTH_SCOPE,
    include_granted_scopes: 'true',
    prompt: 'select_account',
    state: nonce,
  });
  location.href = `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

async function handleOAuthReturn() {
  const hash = location.hash.slice(1);
  if (!/(^|&)(access_token|error)=/.test(hash)) return false;
  const p = new URLSearchParams(hash);
  const expected = store.get(KEYS.oauthState, null);
  store.remove(KEYS.oauthState);
  history.replaceState(null, '', location.pathname + '#/channels');

  if (p.get('error')) { toast(`Google sign-in failed: ${p.get('error')}`, 'error', 8000); return true; }
  if (!expected || p.get('state') !== expected) { toast('Sign-in response did not match. Please try again.', 'error'); return true; }

  const token = p.get('access_token');
  toast('Importing your subscriptions…', 'info', 20000);
  try {
    const list = [];
    let page;
    do {
      const d = await yt('subscriptions', { part: 'snippet', mine: 'true', maxResults: 50, order: 'alphabetical', pageToken: page }, token);
      for (const s of d.items || []) {
        const id = s.snippet?.resourceId?.channelId;
        if (id) list.push({ id, title: s.snippet.title, thumb: pickThumb(s.snippet.thumbnails) });
      }
      page = d.nextPageToken;
    } while (page);
    const added = mergeChannels(list);
    toast(`Imported ${list.length} subscriptions (${added} new).`, 'info', 6000);
    // Token is only needed once; revoke it.
    fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }).catch(() => {});
  } catch (e) {
    toast(friendly(e), 'error', 8000);
  }
  return true;
}

/* ---------- rendering ---------- */

function card(v) {
  const watched = state.watched.has(v.id);
  const sub = [
    v.views != null ? `${compact.format(v.views)} views` : null,
    v.publishedAt ? ago(Date.parse(v.publishedAt)) : null,
  ].filter(Boolean).join(' · ');
  return `
    <div class="card${watched ? ' watched' : ''}">
      <a class="card-link" href="#/watch/${esc(v.id)}" data-id="${esc(v.id)}">
        <div class="thumb">
          ${v.thumb ? `<img loading="lazy" src="${esc(v.thumb)}" alt="">` : ''}
          <span class="dur">${fmtDuration(v.duration)}</span>
          ${watched ? '<span class="seen">Watched</span>' : ''}
        </div>
        <div class="meta">
          <div class="title">${esc(v.title)}</div>
          <div class="sub">${esc(v.channelTitle)}</div>
          ${sub ? `<div class="sub">${esc(sub)}</div>` : ''}
        </div>
      </a>
      ${channelToggleButton(v, 'link add-chan', '+ Add to my channels', '− Remove from my channels')}
    </div>`;
}

function hasChannel(id) {
  return state.channels.some(c => c.id === id);
}

// One button that adds the video's channel, or removes it if it's already in the list.
function channelToggleButton(v, cls, addLabel, removeLabel) {
  if (!v.channelId) return '';
  const have = hasChannel(v.channelId);
  return `<button type="button" class="${cls}${have ? ' remove-chan' : ''}" data-toggle-channel="${esc(v.channelId)}" data-channel-title="${esc(v.channelTitle || '')}">${esc(have ? removeLabel : addLabel)}</button>`;
}

function removeChannel(id) {
  const before = state.channels.length;
  state.channels = state.channels.filter(c => c.id !== id);
  if (state.channelFilter === id) state.channelFilter = '';
  saveChannels();
  return state.channels.length < before;
}

async function addChannelFromVideo(id, title) {
  if (hasChannel(id)) return false;
  let entry = { id, title: title || id, thumb: '' };
  // Fetch the avatar so it shows in the Channels list (1 quota unit). Fine to skip on failure.
  if (state.settings.apiKey) {
    try { const [info] = await getChannels([id]); if (info) entry = info; } catch { /* keep basic entry */ }
  }
  return mergeChannels([entry]) > 0;
}

function emptyState(title, body, action = '') {
  return `<div class="empty"><h2>${esc(title)}</h2><p>${body}</p>${action}</div>`;
}

function renderFeed(main, actions) {
  actions.innerHTML = `<button class="icon-btn" id="refresh" ${state.refreshing ? 'disabled' : ''} aria-label="Refresh">
      <svg viewBox="0 0 24 24" class="${state.refreshing ? 'spin' : ''}"><path d="M12 4a8 8 0 0 1 7.4 5H17v2h6V5h-2v2.3A10 10 0 1 0 22 12h-2a8 8 0 1 1-8-8z"/></svg>
    </button>`;
  $('#refresh', actions).onclick = () => refreshFeed();

  if (!state.settings.apiKey) {
    main.innerHTML = emptyState('Welcome to Longform', 'First, add your YouTube API key. It takes about five minutes.', '<a class="btn" href="#/settings">Open Settings</a>');
    return;
  }
  if (!state.channels.length) {
    main.innerHTML = emptyState('No channels yet', 'Import your YouTube subscriptions or add channels one by one.', '<a class="btn" href="#/channels">Add channels</a>');
    return;
  }

  const channelIds = new Set(state.channels.map(c => c.id));
  const all = (state.feed?.videos || []).filter(v => channelIds.has(v.channelId));
  const long = all.filter(passes);
  let vids = long;
  if (state.channelFilter) vids = vids.filter(v => v.channelId === state.channelFilter);
  if (state.settings.hideWatched) vids = vids.filter(v => !state.watched.has(v.id));

  const status = state.refreshing
    ? (state.progress || 'Refreshing…')
    : state.feed
      ? `Updated ${ago(state.feed.fetchedAt)} · ${all.length - long.length} short videos hidden`
      : 'Tap refresh to load your feed.';

  const options = state.channels
    .map(c => `<option value="${esc(c.id)}" ${c.id === state.channelFilter ? 'selected' : ''}>${esc(c.title)}</option>`)
    .join('');

  main.innerHTML = `
    <div class="toolbar">
      <select id="chan-filter" aria-label="Channel">
        <option value="">All channels</option>${options}
      </select>
      <label class="toggle"><input type="checkbox" id="hide-watched" ${state.settings.hideWatched ? 'checked' : ''}> Hide watched</label>
    </div>
    <div class="status" id="feed-status">${esc(status)}</div>
    ${vids.length
      ? `<div class="grid">${vids.map(card).join('')}</div>`
      : state.feed && !state.refreshing
        ? emptyState('Nothing to show', `No videos longer than ${esc(state.settings.minMinutes)} minutes${state.channelFilter ? ' from this channel' : ''}${state.settings.hideWatched ? ' that you haven’t watched' : ''}.`)
        : ''}
  `;

  $('#chan-filter', main).onchange = e => { state.channelFilter = e.target.value; render(); };
  $('#hide-watched', main).onchange = e => { state.settings.hideWatched = e.target.checked; saveSettings(); render(); };
}

function renderSearch(main, actions) {
  actions.innerHTML = '';
  const s = state.search;
  const results = s.all.filter(passes);
  const used = searchesToday();

  main.innerHTML = `
    <form class="searchbar" id="search-form" role="search">
      <input type="search" id="q" placeholder="Search YouTube" value="${esc(s.q)}" enterkeyhint="search" autocomplete="off">
      <div class="search-opts">
        <select id="order" aria-label="Sort by">
          <option value="relevance">Most relevant</option>
          <option value="date">Newest</option>
          <option value="viewCount">Most viewed</option>
        </select>
        <select id="len" aria-label="Length">
          <option value="any">Any length</option>
          <option value="medium">Up to 20 min</option>
          <option value="long">Over 20 min</option>
        </select>
      </div>
    </form>
    <div class="status">${used ? `${used} search request${used > 1 ? 's' : ''} used today (about 100 a day on a new key)` : 'Shorts and videos under the minimum are filtered out.'}</div>
    ${s.loading && !results.length ? '<div class="loading">Searching…</div>' : ''}
    ${results.length ? `<div class="grid">${results.map(card).join('')}</div>` : ''}
    ${!s.loading && s.searched && !results.length ? emptyState('No long videos found', 'Try different words, or switch the length filter.') : ''}
    ${s.next && results.length ? `<button class="btn secondary more" id="more" ${s.loading ? 'disabled' : ''}>${s.loading ? 'Loading…' : 'Load more'}</button>` : ''}
  `;

  $('#order', main).value = s.order;
  $('#len', main).value = s.length;
  const form = $('#search-form', main);
  form.onsubmit = e => {
    e.preventDefault();
    s.q = $('#q', main).value;
    s.order = $('#order', main).value;
    s.length = $('#len', main).value;
    $('#q', main).blur();
    runSearch();
  };
  const resubmit = () => { if (s.q.trim()) form.requestSubmit(); };
  $('#order', main).onchange = resubmit;
  $('#len', main).onchange = resubmit;
  const more = $('#more', main);
  if (more) more.onclick = () => runSearch({ more: true });
  if (!s.searched) setTimeout(() => $('#q', main)?.focus(), 50);
}

function renderChannels(main, actions) {
  actions.innerHTML = '';
  const canGoogle = !!state.settings.clientId;
  main.innerHTML = `
    <section class="panel">
      <h2>Import subscriptions</h2>
      <div class="stack">
        <button class="btn" id="google-import" ${canGoogle ? '' : 'disabled'}>Import from my YouTube account</button>
        ${canGoogle ? '' : '<p class="hint">Needs an OAuth client ID in Settings. Or use a Takeout file below.</p>'}
        <label class="btn secondary file-btn">
          Import file (Takeout CSV or backup)
          <input type="file" id="file-import" accept=".csv,.json,text/csv,application/json" hidden>
        </label>
        <p class="hint">Takeout: takeout.google.com → select only “YouTube and YouTube Music” → subscriptions → subscriptions.csv.</p>
      </div>
    </section>

    <section class="panel">
      <h2>Add a channel</h2>
      <form class="inline-form" id="add-form">
        <input id="add-input" placeholder="@handle or channel link" autocomplete="off" autocapitalize="off" spellcheck="false">
        <button class="btn" type="submit">Add</button>
      </form>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>${state.channels.length} channel${state.channels.length === 1 ? '' : 's'}</h2>
        ${state.channels.length ? '<button class="link" id="export">Back up</button>' : ''}
      </div>
      <ul class="channel-list">
        ${state.channels.map(c => `
          <li>
            ${c.thumb ? `<img src="${esc(c.thumb)}" alt="" loading="lazy">` : '<span class="avatar"></span>'}
            <span class="name">${esc(c.title)}</span>
            <button class="remove" data-id="${esc(c.id)}" aria-label="Remove ${esc(c.title)}">Remove</button>
          </li>`).join('')}
      </ul>
      ${state.channels.length > 1 ? '<button class="link danger" id="remove-all">Remove all</button>' : ''}
    </section>
  `;

  $('#google-import', main).onclick = startGoogleImport;
  $('#file-import', main).onchange = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const { found, added } = await importFile(file);
      toast(`Found ${found} channels, ${added} new.`);
    } catch (err) { toast(friendly(err), 'error', 6000); }
    render();
  };
  $('#add-form', main).onsubmit = async e => {
    e.preventDefault();
    const input = $('#add-input', main);
    const btn = $('button[type=submit]', e.target);
    btn.disabled = true;
    try {
      const r = await addChannelFromInput(input.value);
      if (r) toast(r.added ? `Added ${r.title}.` : `${r.title} is already in your list.`);
      input.value = '';
      render();
    } catch (err) { toast(friendly(err), 'error', 6000); }
    finally { btn.disabled = false; }
  };
  $$('.remove', main).forEach(b => {
    b.onclick = () => {
      removeChannel(b.dataset.id);
      render();
    };
  });
  const exp = $('#export', main);
  if (exp) exp.onclick = exportChannels;
  const rmAll = $('#remove-all', main);
  if (rmAll) rmAll.onclick = () => {
    if (!confirm('Remove all channels?')) return;
    state.channels = [];
    state.channelFilter = '';
    saveChannels();
    render();
  };
}

function renderSettings(main, actions) {
  actions.innerHTML = '';
  const st = state.settings;
  main.innerHTML = `
    <form id="settings-form" novalidate>
      <section class="panel">
        <h2>Filter</h2>
        <label class="field">
          <span>Only show videos longer than (minutes)</span>
          <input type="number" id="minMinutes" min="${SHORTS_MAX_MIN}" max="600" step="0.5" value="${esc(st.minMinutes)}" inputmode="decimal">
          <small>Never lower than ${SHORTS_MAX_MIN}, so Shorts (up to 3 min) are always hidden.</small>
        </label>
        <label class="field">
          <span>Latest uploads checked per channel</span>
          <input type="number" id="perChannel" min="1" max="50" value="${esc(st.perChannel)}" inputmode="numeric">
          <small>Higher digs further back for channels that post lots of Shorts. Costs the same quota.</small>
        </label>
        <label class="field">
          <span>Auto-refresh the feed when it’s older than (minutes)</span>
          <input type="number" id="autoRefreshMin" min="0" max="1440" value="${esc(st.autoRefreshMin)}" inputmode="numeric">
          <small>0 turns auto-refresh off.</small>
        </label>
      </section>

      <section class="panel">
        <h2>Google keys</h2>
        <label class="field">
          <span>YouTube API key</span>
          <input id="apiKey" value="${esc(st.apiKey)}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="AIza…">
        </label>
        <label class="field">
          <span>OAuth client ID <em>(optional, to import subscriptions)</em></span>
          <input id="clientId" value="${esc(st.clientId)}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="….apps.googleusercontent.com">
        </label>
        <div class="copy-box">
          <span>Use this address in Google Cloud (key website restriction, OAuth origin and redirect URI):</span>
          <code id="origin-code">${esc(redirectUri())}</code>
        </div>
      </section>

      <button class="btn block" type="submit">Save</button>
    </form>

    <section class="panel">
      <h2>Data on this device</h2>
      <div class="stack">
        <button class="btn secondary" id="clear-watched">Clear watched history (${state.watched.size})</button>
        <button class="btn secondary" id="clear-feed">Clear cached feed</button>
      </div>
      <p class="hint">Your key, channels and history are stored only on this device. The home-screen app and Safari keep separate copies.</p>
    </section>

    <section class="panel">
      <h2>Move to another device</h2>
      <div class="stack">
        <button class="btn secondary" id="export-all">Export all data</button>
        <label class="btn secondary file-btn">
          Import data
          <input type="file" id="import-all" accept=".json,application/json" hidden>
        </label>
        <button class="btn secondary" id="copy-all">Copy data to clipboard</button>
        <button class="btn secondary" id="paste-all">Paste data from clipboard</button>
      </div>
      <details class="paste-box" id="paste-box">
        <summary>Or paste it in by hand</summary>
        <textarea id="paste-text" rows="6" placeholder='{"app":"longform", …}' autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
        <button class="btn small" id="paste-import">Import pasted data</button>
      </details>
      <p class="hint">Exports your settings, API key, channels and watched history as JSON. Importing replaces settings and adds any channels and watched videos you don’t already have. The data contains your API key, so only share it with yourself.</p>
    </section>
  `;

  $('#settings-form', main).onsubmit = e => {
    e.preventDefault();
    const num = (id, lo, hi, fallback) => {
      const n = Number($(id, main).value);
      return Number.isFinite(n) && $(id, main).value !== '' ? clamp(n, lo, hi) : fallback;
    };
    const keyChanged = $('#apiKey', main).value.trim() !== st.apiKey;
    state.settings = {
      ...st,
      apiKey: $('#apiKey', main).value.trim(),
      clientId: $('#clientId', main).value.trim(),
      minMinutes: num('#minMinutes', SHORTS_MAX_MIN, 600, 5),
      perChannel: Math.round(num('#perChannel', 1, 50, 15)),
      autoRefreshMin: Math.round(num('#autoRefreshMin', 0, 1440, 60)),
    };
    saveSettings();
    toast('Saved.');
    render();
    if (keyChanged && state.settings.apiKey) {
      yt('videos', { part: 'id', id: 'dQw4w9WgXcQ' })
        .then(() => toast('API key works.'))
        .catch(err => toast(friendly(err), 'error', 8000));
    }
  };
  $('#clear-watched', main).onclick = () => { state.watched.clear(); saveWatched(); render(); toast('Watched history cleared.'); };
  $('#clear-feed', main).onclick = () => { state.feed = null; store.remove(KEYS.feed); toast('Cached feed cleared.'); };
  $('#export-all', main).onclick = () => exportAllData().catch(err => toast(friendly(err), 'error', 6000));
  // Returns true on success so callers can decide whether to keep the paste box open.
  const runImport = text => {
    try {
      const { hasSettings, channelsAdded, watchedAdded } = importAllData(text);
      const parts = [];
      if (hasSettings) parts.push('settings restored');
      parts.push(`${channelsAdded} new channel${channelsAdded === 1 ? '' : 's'}`);
      parts.push(`${watchedAdded} watched video${watchedAdded === 1 ? '' : 's'}`);
      toast(`Imported: ${parts.join(', ')}.`, 'info', 6000);
      render();
      return true;
    } catch (err) { toast(friendly(err), 'error', 6000); return false; }
  };
  const openPasteBox = () => {
    $('#paste-box', main).open = true;
    $('#paste-text', main).focus();
  };

  $('#import-all', main).onchange = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    runImport(await file.text());
  };
  $('#copy-all', main).onclick = async () => {
    try { await copyAllData(); toast('Copied. Open Longform on your other device and tap Paste data.'); }
    catch (err) { toast(friendly(err), 'error', 6000); }
  };
  $('#paste-all', main).onclick = async () => {
    // Browsers only allow this after a tap, and iPhone also asks you to confirm with a "Paste" bubble.
    let text;
    try {
      if (!navigator.clipboard?.readText) throw new Error('unsupported');
      text = await navigator.clipboard.readText();
    } catch {
      toast('Couldn’t read the clipboard here. Paste into the box below instead.', 'info', 6000);
      openPasteBox();
      return;
    }
    if (!text.trim()) { toast('The clipboard is empty.', 'error'); return; }
    runImport(text);
  };
  $('#paste-import', main).onclick = () => {
    const text = $('#paste-text', main).value;
    if (!text.trim()) { toast('Paste your backup data into the box first.', 'error'); return; }
    runImport(text); // on success render() clears the box
  };
}

function render() {
  const main = $('#main');
  const actions = $('#topbar-actions');
  $('#view-title').textContent = TITLES[state.view];
  $$('.tabbar a').forEach(a => a.classList.toggle('active', a.dataset.view === state.view));
  ({ feed: renderFeed, search: renderSearch, channels: renderChannels, settings: renderSettings })[state.view](main, actions);
}

/* ---------- player ---------- */

function findVideo(id) {
  return state.watchCache.get(id)
    || state.feed?.videos.find(v => v.id === id)
    || state.search.all.find(v => v.id === id)
    || null;
}

function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, url => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`);
}

function playerHtml(v) {
  if (v.embeddable === false) {
    return `<div class="no-embed">
      ${v.thumb ? `<img src="${esc(v.thumb)}" alt="">` : ''}
      <div><p>The uploader doesn’t allow this video to play outside YouTube.</p>
      <a class="btn" href="https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}" target="_blank" rel="noopener">Watch on YouTube</a></div>
    </div>`;
  }
  const src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(v.id)}?autoplay=1&playsinline=1&rel=0&modestbranding=1`;
  return `<iframe src="${src}" title="${esc(v.title || 'Video')}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
}

function infoHtml(v, error) {
  const watched = state.watched.has(v.id);
  const meta = [
    v.views != null ? `${compact.format(v.views)} views` : null,
    v.publishedAt ? ago(Date.parse(v.publishedAt)) : null,
    v.duration ? fmtDuration(v.duration) : null,
  ].filter(Boolean).join(' · ');
  return `
    <h2 class="watch-title">${esc(v.title || '')}</h2>
    <div class="watch-channel">${esc(v.channelTitle || '')}</div>
    ${meta ? `<div class="sub">${esc(meta)}</div>` : ''}
    <div class="watch-actions">
      <button class="btn secondary small" id="toggle-watched">${watched ? 'Mark as unwatched' : 'Mark as watched'}</button>
      <a class="btn secondary small" href="https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}" target="_blank" rel="noopener">Open in YouTube</a>
      ${channelToggleButton(v, 'btn secondary small', '+ Add channel', '− Remove channel')}
    </div>
    ${error ? `<p class="hint error">${esc(error)}</p>` : ''}
    ${v.description ? `<details class="desc"><summary>Description</summary><div>${linkify(v.description)}</div></details>` : ''}
  `;
}

function bindInfo(v) {
  const btn = $('#toggle-watched');
  if (btn) btn.onclick = () => {
    if (state.watched.has(v.id)) state.watched.delete(v.id); else state.watched.add(v.id);
    saveWatched();
    $('#watch-info').innerHTML = infoHtml(v);
    bindInfo(v);
  };
}

async function openWatch(id) {
  if (state.watchId === id && !$('#watch').hidden) return;
  state.watchId = id;
  state.watched.add(id);
  saveWatched();

  const known = findVideo(id) || { id };
  const el = $('#watch');
  el.innerHTML = `
    <div class="watch-top">
      <button class="back" id="watch-close" aria-label="Back">
        <svg viewBox="0 0 24 24"><path d="M15.4 5.4 14 4l-8 8 8 8 1.4-1.4L8.8 12z"/></svg> Back
      </button>
    </div>
    <div class="player" id="player">${playerHtml(known)}</div>
    <div class="watch-info" id="watch-info">${infoHtml(known)}</div>
  `;
  el.hidden = false;
  el.scrollTop = 0;
  document.body.classList.add('no-scroll');
  $('#watch-close').onclick = closeWatch;
  bindInfo(known);

  if (!state.settings.apiKey) return;
  try {
    const [full] = await getVideos([id]);
    if (state.watchId !== id || !full) return;
    state.watchCache.set(id, full);
    if (full.embeddable === false && known.embeddable !== false) $('#player').innerHTML = playerHtml(full);
    $('#watch-info').innerHTML = infoHtml(full);
    bindInfo(full);
  } catch (e) {
    if (state.watchId !== id) return;
    $('#watch-info').innerHTML = infoHtml(known, friendly(e));
    bindInfo(known);
  }
}

function hideWatchUI() {
  const el = $('#watch');
  if (el.hidden) return;
  el.hidden = true;
  el.innerHTML = ''; // stops playback
  state.watchId = null;
  document.body.classList.remove('no-scroll');
  // Refresh "Watched" badges underneath.
  render();
}

function closeWatch() {
  if (state.watchFromApp) {
    state.watchFromApp = false;
    history.back();
  } else {
    location.replace(`#/${state.view}`);
  }
}

/* ---------- routing ---------- */

function route() {
  const [view, arg] = location.hash.replace(/^#\/?/, '').split('/');
  if (view === 'watch' && arg) {
    if (!$('#main').innerHTML) render();
    openWatch(decodeURIComponent(arg));
    return;
  }
  const next = VIEWS.includes(view) ? view : (state.settings.apiKey ? 'feed' : 'settings');
  const wasWatching = !$('#watch').hidden;
  if (wasWatching) hideWatchUI();
  if (next !== state.view || !wasWatching) {
    state.view = next;
    render();
    window.scrollTo(0, 0);
  }
}

document.addEventListener('click', async e => {
  const a = e.target.closest('a.card-link');
  if (a) { state.watchFromApp = true; return; }

  const btn = e.target.closest('[data-toggle-channel]');
  if (!btn || btn.disabled) return;
  const id = btn.dataset.toggleChannel;
  const title = btn.dataset.channelTitle || findVideo(state.watchId)?.channelTitle || '';

  if (hasChannel(id)) {
    const name = state.channels.find(c => c.id === id)?.title || title || 'this channel';
    if (!confirm(`Remove ${name} from your channels? Its videos will disappear from your feed.`)) return;
    removeChannel(id);
    toast(`Removed ${name}.`);
  } else {
    btn.disabled = true;
    btn.textContent = 'Adding…';
    try {
      const added = await addChannelFromVideo(id, title);
      const name = state.channels.find(c => c.id === id)?.title || title || 'Channel';
      toast(added ? `Added ${name}. Refresh your feed to see its videos.` : `${name} is already in your channels.`, 'info', 5000);
    } catch (err) {
      toast(friendly(err), 'error', 6000);
    }
  }
  // Redraw the page underneath and, if open, the watch screen so the buttons update.
  render();
  const v = state.watchId && findVideo(state.watchId);
  if (v && !$('#watch').hidden) { $('#watch-info').innerHTML = infoHtml(v); bindInfo(v); }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#watch').hidden) closeWatch();
});

window.addEventListener('hashchange', route);

(async function init() {
  if (navigator.standalone || matchMedia('(display-mode: standalone)').matches) document.documentElement.classList.add('standalone');
  await handleOAuthReturn();
  route();
  const age = state.feed ? (Date.now() - state.feed.fetchedAt) / 60000 : Infinity;
  const auto = Number(state.settings.autoRefreshMin) || 0;
  if (auto > 0 && state.settings.apiKey && state.channels.length && age > auto) refreshFeed({ silent: true });
})();

// Re-check staleness when the app comes back to the foreground.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || state.refreshing) return;
  const auto = Number(state.settings.autoRefreshMin) || 0;
  const age = state.feed ? (Date.now() - state.feed.fetchedAt) / 60000 : Infinity;
  if (auto > 0 && state.settings.apiKey && state.channels.length && age > auto) refreshFeed({ silent: true });
  else if (state.view === 'feed' && $('#watch').hidden) render();
});
