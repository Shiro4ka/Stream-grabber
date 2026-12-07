const T = I18N.t;
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jobs = new Map();   // id -> job (persisted in chrome.storage.local as "job:<id>")
const mem = new Map();    // id -> progress (memory only)
const removed = new Set(); // ids of jobs the user removed: they are never saved again and never come back
let root = null, busy = false, waiting = false, cur = null, S = { ...SG.DEFAULTS };

// ---------- folder ----------
async function renderRoot() {
  $('rootname').textContent = root ? root.name : T('notSelected');
  const ok = await FS.perm(root, false);
  $('grant').hidden = !root || ok;
  const queued = [...jobs.values()].some(j => j.status === 'queued');
  if (!root) $('note').textContent = T('noteNoRoot');
  else if (!ok && queued) $('note').textContent = T('noteNeedPerm');
  else $('note').textContent = '';
  document.title = (!root || (!ok && queued)) ? T('titleAction') : T('titleQueue');
}

$('pick').onclick = async () => {
  try {
    root = await FS.pick();
    if (S.bat) await FS.ensureBat(root);
    await renderRoot(); pump();
  } catch {}
};
$('grant').onclick = async () => { if (await FS.perm(root, true)) { if (S.bat) await FS.ensureBat(root); await renderRoot(); pump(); } };
$('settings').onclick = () => chrome.runtime.openOptionsPage();
$('cancelAll').onclick = () => { for (const j of [...jobs.values()]) if (j.status === 'queued' || j.status === 'running') cancel(j); };
$('clearDone').onclick = async () => {                    // finished, canceled and failed jobs; queued and running ones stay
  for (const j of [...jobs.values()]) if (['done', 'canceled', 'error'].includes(j.status)) { removed.add(j.id); jobs.delete(j.id); await chrome.storage.local.remove('job:' + j.id); }
  render();
};
$('removeAll').onclick = async () => {                    // really everything, including the job that is downloading right now
  if (!confirm(T('confirmRemoveAll'))) return;
  for (const j of jobs.values()) {
    removed.add(j.id);
    const m = mem.get(j.id);
    if (j.status === 'running' && m) { m.canceled = true; try { m.ctrl.abort(); } catch {} }   // runJob deletes its partial file itself
  }
  const keys = Object.keys(await chrome.storage.local.get(null)).filter(k => k.startsWith('job:'));
  for (const k of keys) removed.add(k.slice(4));
  jobs.clear(); mem.clear(); selected = null;
  if (keys.length) await chrome.storage.local.remove(keys);
  render(); renderRoot();
};

// ---------- jobs ----------
const epN = e => { const n = SG.epNum(e); return isNaN(n) ? 1e9 : n; };
// order: by series (first added first), inside — by episode number; downloads run in the same order
function ordered() {
  const arr = [...jobs.values()], first = {};
  for (const j of arr) first[j.anime] = Math.min(first[j.anime] ?? Infinity, j.created);
  return arr.sort((a, b) => (first[a.anime] - first[b.anime]) || a.anime.localeCompare(b.anime) || (epN(a.ep) - epN(b.ep)) || a.created - b.created);
}
const saveJob = j => removed.has(j.id) ? Promise.resolve() : chrome.storage.local.set({ ['job:' + j.id]: j });   // a removed job is never written again

chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (ch.settings) {
    const old = S.lang;
    S = { ...SG.DEFAULTS, ...(ch.settings.newValue || {}) };
    if (S.lang !== old) { location.reload(); return; }
    render();
  }
  let changed = false;
  for (const [k, c] of Object.entries(ch)) {
    if (!k.startsWith('job:')) continue;
    if (!c.newValue) { if (jobs.delete(k.slice(4))) changed = true; }
    else if (removed.has(c.newValue.id)) { chrome.storage.local.remove(k); }          // a late write of a removed job: wipe it
    else if (!jobs.has(c.newValue.id)) { jobs.set(c.newValue.id, c.newValue); changed = true; }
  }
  if (changed) { render(); pump(); }
});

window.addEventListener('beforeunload', e => { if (cur) { e.preventDefault(); e.returnValue = ''; } });

(async () => {
  await I18N.init();
  S = await SG.getSettings();
  root = await FS.getRoot();
  const all = await chrome.storage.local.get(null);
  for (const [k, v] of Object.entries(all)) {
    if (!k.startsWith('job:')) continue;
    if (v.status === 'running') { v.status = 'error'; v.error = T('errInterrupted'); saveJob(v); }
    jobs.set(v.id, v);
  }
  await renderRoot(); render(); pump();
})();

const queuedExists = () => [...jobs.values()].some(j => j.status === 'queued');

async function pump() {
  if (busy) return;
  busy = true;
  try {
    for (;;) {
      const next = ordered().find(j => j.status === 'queued');
      if (!next) break;
      if (!(await FS.perm(root, false))) { waiting = true; break; }
      waiting = false;
      cur = next; next.status = 'running'; delete next.error;
      await saveJob(next); render();
      try { await runJob(next); next.status = 'done'; }
      catch (e) {
        const m = mem.get(next.id);
        if (removed.has(next.id) || (m && m.canceled) || (e && e.name === 'AbortError')) next.status = 'canceled';
        else {
          next.status = 'error'; next.error = fmtError(e);
          console.warn('SG download failed', { job: { id: next.id, ep: next.ep, anime: next.anime, url: next.url, variantUrl: next.variantUrl }, stage: e && e.sgStage, segment: e && e.sgSeg, host: e && e.host, status: e && e.status, message: e && e.message });
        }
      }
      mem.delete(next.id); cur = null;
      if (removed.has(next.id)) { jobs.delete(next.id); continue; }       // removed while it was running: nothing is saved, nothing comes back
      await saveJob(next); render();
    }
  } finally {
    busy = false; cur = null;
    renderRoot();
    if (!waiting && queuedExists()) setTimeout(pump, 0);
  }
}

// Referer / Origin of requests made by this page = the player page
async function setReferer(ref) {
  let origin; try { origin = new URL(ref).origin; } catch { origin = ''; }
  const rules = !origin ? [] : [{
    id: 1, priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [
      { header: 'referer', operation: 'set', value: ref },
      { header: 'origin', operation: 'set', value: origin }] },
    condition: { initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest'] }
  }];
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1], addRules: rules });
}

const FATAL_HTTP = new Set([400, 401, 404, 410]);                          // never retried
const STALE_HTTP = new Set([401, 403, 404, 410]);                          // the link has expired -> refresh it from the player tab
const canceled = () => new DOMException('canceled', 'AbortError');
const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
const isStale = e => !!e && !e.staleFinal && (e.stale || STALE_HTTP.has(e.status));
const backoff = i => Math.min(8000, 600 * 2 ** i) * (0.75 + Math.random() * 0.5);          // 0.6 * 2^i s with jitter, at most 8 s
const remuxError = msg => Object.assign(new Error(msg), { remux: true });                    // the container failed: the job falls back to TS, it never fails because of it

// Request-phase timeout only: the signal must not fire while the body is still streaming
async function fetchLimited(u, sig, ms, init = {}) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(u, { ...init, signal: AbortSignal.any([sig, ac.signal]) }); }
  finally { clearTimeout(t); }
}

// network errors, timeouts, HTTP 408/425/429/5xx are retried with exponential back-off (Retry-After is honoured)
async function retrying(fn, sig, retries, stat) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (sig.aborted) throw canceled();
      const forbidden = e.status === 403 && i >= 1;                       // 403 gets one quick second chance (CDNs throttle that way), then it means "expired"
      if (e.fatal || forbidden || i >= retries) throw e;
      if (stat) stat.retried = (stat.retried || 0) + 1;
      await sleep(e.retryAfter ? Math.min(30000, e.retryAfter * 1000) : backoff(i));
    }
  }
}
function httpErr(r, u) {
  const e = new Error(`HTTP ${r.status}${u ? ' (' + hostOf(u) + ')' : ''}`);
  e.status = r.status; e.host = hostOf(u || r.url || '');
  e.fatal = FATAL_HTTP.has(r.status) || (r.status >= 400 && r.status < 500 && ![403, 408, 425, 429].includes(r.status));
  e.stale = STALE_HTTP.has(r.status);
  const ra = r.headers && r.headers.get && +r.headers.get('retry-after'); if (ra > 0) e.retryAfter = ra;
  return e;
}
const fetchBuf = (u, sig, stat) => retrying(async () => {
  try {
    const r = await fetchLimited(u, sig, 45000);
    if (!r.ok) throw httpErr(r, u);
    return await r.arrayBuffer();
  } catch (e) { e.host ||= hostOf(u); throw e; }
}, sig, Math.max(S.retries, 6), stat);
const getText = (u, sig, stat) => retrying(async () => {
  try {
    const r = await fetchLimited(u, sig, 20000);
    if (!r.ok) throw httpErr(r, u);
    return await r.text();
  } catch (e) { e.host ||= hostOf(u); throw e; }
}, sig, 4, stat);
async function exists(dir, name) { try { await dir.getFileHandle(name); return true; } catch { return false; } }

// decrypting segment loader (AES-128 keys are fetched once); keeps a window of recent hiccups for the adaptive parallelism
function makeLoader(sig, m) {
  const keys = {};
  const getKey = k => keys[k.uri] ||= fetchBuf(k.uri, sig, m).then(raw => crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']));
  return {
    async load(s) {
      const before = m.retried || 0;
      let b = await fetchBuf(s.url, sig, m);
      if (s.key) b = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: SG.ivBytes(s.key, s.seq) }, await getKey(s.key), b);
      (m.win ||= []).push((m.retried || 0) > before ? 1 : 0); if (m.win.length > 20) m.win.shift();
      return b;
    }
  };
}

// Is the MP4 really fine? Only a REAL media error of the browser counts as an error;
// timeouts, a hidden tab or odd metadata give 'skipped' (the file is kept).
async function probePlayback(file, info) {
  if (document.hidden) return 'skipped';                                  // a background tab cannot be trusted to load / seek media
  const v = document.createElement('video'); v.muted = true; v.preload = 'auto';
  if (!v.canPlayType(`video/mp4; codecs="${info.codec}${info.hasAudio ? ', mp4a.40.2' : ''}"`)) return 'skipped';   // this browser build has no H.264
  const url = URL.createObjectURL(file);
  const wait = (ev, ms) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(Object.assign(new Error(ev + ' timeout'), { soft: true })), ms);
    v.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true });
    v.addEventListener('error', () => { clearTimeout(t); rej(Object.assign(new Error('media error ' + (v.error ? v.error.code + (v.error.message ? ': ' + v.error.message : '') : '?')), { real: true })); }, { once: true });
  });
  try {
    v.src = url; await wait('loadedmetadata', 45000);
    if (!v.videoWidth || !isFinite(v.duration) || Math.abs(v.duration - info.duration) > Math.max(3, info.duration * 0.05)) {
      console.warn('SG playback probe: unexpected metadata', { w: v.videoWidth, duration: v.duration, expected: info.duration }); return 'skipped';
    }
    v.currentTime = v.duration / 2; await wait('seeked', 45000);
    v.currentTime = Math.max(0, v.duration - 2); await wait('seeked', 45000);
    return 'ok';
  } catch (e) {
    if (e.real) throw e;
    console.warn('SG playback probe skipped:', e.message); return 'skipped';
  } finally { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); }
}
async function verifyMp4(file, info, playlistDuration) {
  const r = await Remux.verifyFile(file, { hasAudio: info.hasAudio, duration: playlistDuration });
  if (!r.ok) throw remuxError(T('errVerify', r.problems.join('; ')));
  let play;
  try { play = await probePlayback(file, info); } catch (e) { throw remuxError(T('errVerify', e.message)); }
  return T(play === 'ok' ? 'noteMp4Ok' : 'noteMp4Struct');
}

// ---------- expired links: ask the player tab for a fresh link of this very episode ----------
const staleError = reason => Object.assign(new Error(T('errStale')), { staleFinal: true, fatal: true, reason });
async function refreshJobLink(job) {
  if (!job.akey || !job.ep) throw staleError('noKey');
  const r = await Promise.race([
    chrome.runtime.sendMessage({ type: 'refreshEpisode', akey: job.akey, tkey: job.tkey || '', ep: +job.ep }).catch(() => null),
    sleep(65000).then(() => ({ ok: false, reason: 'timeout' }))]);
  if (!r || !r.ok) { console.warn('SG link refresh failed', r && r.reason); throw staleError(r && r.reason); }
  const rec = r.rec;
  Object.assign(job, { url: rec.url, kind: rec.kind, ext: rec.ext, ref: rec.ref, variantUrl: r.variantUrl || '', linkAt: rec.t, skey: rec.skey });   // '' = master playlist
  delete job.forceRefresh;
  await saveJob(job);
}

const STAGE = { playlist: 'stPlaylist', mux: 'stMux', verify: 'stVerify', refresh: 'stRefresh', file: 'stFile', write: 'stWrite' };
function fmtError(e) {
  if (!e) return '?';
  if (e.staleFinal) return e.message;
  const stage = e.sgStage === 'segment' ? T('stSegment', e.sgSeg || '?') : (STAGE[e.sgStage] ? T(STAGE[e.sgStage]) : '');
  return (stage ? stage + ': ' : '') + e.message + (e.host && !String(e.message).includes(e.host) ? ' · ' + e.host : '');
}
const resetProgress = m => { Object.assign(m, { done: 0, bytes: 0, t0: Date.now(), verifying: false, retried: 0, win: [], seg: 0, stage: 'playlist' }); };

// One job = up to a few attempts: refresh an expired link once, fall back to TS if the MP4 could not be built, retry transient failures twice.
async function runJob(job) {
  const m = { done: 0, total: 1, bytes: 0, t0: Date.now(), ctrl: new AbortController(), canceled: false, stage: 'playlist', retried: 0, win: [], seg: 0 };
  mem.set(job.id, m);
  const st = { refreshed: false, forceTs: false, autoRetries: 0, note: '' };
  try {
    if (job.forceRefresh || !job.linkAt || Date.now() - job.linkAt > SG.LINK_TTL) {          // old link: take a fresh one first (best effort)
      m.stage = 'refresh';
      try { await refreshJobLink(job); st.refreshed = true; } catch (e) { console.warn('SG refresh (best effort):', e.message); }
    }
    for (;;) {
      try { await attempt(job, m, st); return; }
      catch (e) {
        if (m.canceled || removed.has(job.id) || (e && e.name === 'AbortError')) throw e;
        const where = { stage: m.stage, seg: m.seg };
        if (isStale(e) && !st.refreshed) {                                                  // 401/403/404/410: the link expired
          st.refreshed = true; m.stage = 'refresh';
          console.warn('SG link expired, refreshing', { ep: job.ep, ...where, status: e.status, host: e.host });
          await refreshJobLink(job);                                                        // throws errStale when there is no player tab
          resetProgress(m); continue;
        }
        if (e.remux && !st.forceTs) {                                                       // the container never fails a download
          st.forceTs = true; st.note = T('noteMp4Failed', e.message);
          console.warn('SG MP4 failed, saving as TS', { ep: job.ep, reason: e.message });
          resetProgress(m); continue;
        }
        if (isStale(e)) throw Object.assign(new Error(T('errStale')), { staleFinal: true, fatal: true, sgStage: where.stage, sgSeg: where.seg, host: e.host, status: e.status });
        if (!e.fatal && st.autoRetries < 2) {
          st.autoRetries++;
          console.warn('SG retrying the whole job', { ep: job.ep, attempt: st.autoRetries, ...where, message: e.message, host: e.host });
          resetProgress(m); await sleep(1500); continue;
        }
        throw e;
      }
    }
  } catch (e) { if (e && typeof e === 'object') { e.sgStage ||= m.stage; e.sgSeg ||= m.seg; } throw e; }
}

async function attempt(job, m, st) {
  const c = new AbortController(); m.ctrl = c;
  if (m.canceled) throw canceled();
  m.stage = 'playlist';
  await setReferer(job.ref);
  const sig = c.signal, loader = makeLoader(sig, m);
  let segs = [], map = null, ext = job.ext || 'mp4', plDur = 0, mux = null, first = null, note = st.note || '';
  delete job.fmtNote;

  if (job.kind === 'm3u8') {
    let url = job.variantUrl || job.url, txt = await getText(url, sig, m);
    if (txt.includes('#EXT-X-STREAM-INF')) {       // no quality chosen — take the best one (HEVC wins ties)
      const v = SG.parseMaster(txt, url);
      if (!v.length) throw new Error(T('errEmptyMaster'));
      url = v[0].url; txt = await getText(url, sig, m);
      job.quality = (v[0].h ? v[0].h + 'p' : (v[0].res || '')) + (v[0].hevc ? ' · HEVC' : '') + ' (' + T('auto') + ')';
    }
    const p = SG.parseMedia(txt, url);
    if (p.unsupported) throw Object.assign(new Error(T('errUnsup', p.unsupported)), { fatal: true });
    if (!p.segs.length) throw Object.assign(new Error(T('errNoSegs')), { fatal: true });
    segs = p.segs; map = p.map; plDur = p.duration; ext = map ? 'mp4' : 'ts'; m.total = segs.length;
    // MP4 (remux without re-encoding) unless TS is wanted; a stream that cannot be remuxed stays TS and we say why
    if (!map && !st.forceTs && (job.format || S.format || 'mp4') === 'mp4') {
      m.stage = 'segment'; m.seg = 1;
      first = await loader.load(segs[0]);
      const pr = Remux.probe(new Uint8Array(first));
      if (pr.ok) { ext = 'mp4'; mux = new Remux.Mp4Muxer(); }
      else note = T('noteTsFallback', pr.reason);
    }
  }

  // series folder + file name from the template
  const folder = SG.safeName(job.anime) || SG.UNTITLED;
  const dir = S.subfolder ? await root.getDirectoryHandle(folder, { create: true }) : root;
  const q = (String(job.quality || '').match(/(\d{3,4})p/) || [])[1];
  const base = SG.fileName(S.template, { anime: folder, ep: job.ep, quality: q ? q + 'p' : '', dub: job.translation || '' });
  let name = `${base}.${ext}`, n = 2;
  const taken = async nm => (await exists(dir, nm)) || (ext === 'ts' && await exists(dir, nm.replace(/\.ts$/, '.mp4')));
  while (await taken(name)) name = `${base} (${n++}).${ext}`;

  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  try {
    let info = null;
    if (job.kind === 'm3u8') info = await dlHls(job, segs, map, w, sig, m, loader, mux, first);
    else await dlFile(job, w, sig, m);
    m.stage = 'write'; await w.close();
    if (info) {                                              // a broken file is never passed off as a finished MP4
      m.stage = 'verify'; m.verifying = true; paint(job);
      const okNote = await verifyMp4(await fh.getFile(), info, plDur);
      note = [okNote, ...(info.warnings || []).map(x => '⚠ ' + x)].join(' · ');
    }
  } catch (e) {
    c.abort();                                               // stop every other segment request of this job
    try { await w.abort(); } catch {}
    try { await dir.removeEntry(name); } catch {}            // a partial / rejected file is removed
    throw e;
  }
  if (note) job.fmtNote = note;
  job.savedAs = `${root.name}/${S.subfolder ? folder + '/' : ''}${name}`;
}

async function dlHls(job, segs, map, w, sig, m, loader, mux, first) {
  m.stage = 'segment'; m.seg = 0;
  if (map) await w.write(await fetchBuf(map, sig, m));
  let K = Math.max(1, Math.min(32, +S.concurrency || 8));
  const n = segs.length, pend = new Array(n); let started = -1;
  const start = j => { const p = (j === 0 && first) ? Promise.resolve(first) : loader.load(segs[j]); p.catch(() => {}); pend[j] = p; };
  const fill = i => { while (started < Math.min(n - 1, i + K - 1)) start(++started); };
  fill(0);
  for (let i = 0; i < n; i++) {
    if (m.canceled) throw canceled();
    m.stage = 'segment'; m.seg = i + 1;
    const buf = await pend[i]; pend[i] = null;
    if (K > 2 && (m.win || []).reduce((a, b) => a + b, 0) >= 3) {                       // ≥3 of the last 20 requests struggled: be gentler for the rest of the job
      K = Math.max(2, K >> 1); m.win = []; console.warn('SG: many retries, parallelism lowered to', K);
    }
    fill(i + 1);
    if (mux) {
      m.stage = 'mux';
      for (const ch of mux.push(new Uint8Array(buf))) await w.write(ch);
      if (mux.fatal) throw remuxError(T('errRemux', mux.fatal));
    } else { m.stage = 'write'; await w.write(buf); }
    m.done = i + 1; m.bytes += buf.byteLength; tick(job);
  }
  if (!mux) return null;
  m.stage = 'mux';
  let end;
  try { end = mux.finish(); } catch (e) { throw remuxError(T('errRemux', e.message)); }
  for (const ch of end.chunks) await w.write(ch);
  await w.write({ type: 'write', position: end.patch.pos, data: end.patch.data });   // the real size of the mdat box
  return end.info;
}

// direct mp4 / webm: a timeout on the request, 2 retries, and a watchdog while the body streams
async function dlFile(job, w, sig, m) {
  m.stage = 'file';
  const host = hostOf(job.url);
  let rd;
  try {
    const r = await retrying(async () => {
      const x = await fetchLimited(job.url, sig, 45000);
      if (!x.ok) throw httpErr(x, job.url);
      return x;
    }, sig, 2, m);
    const total = +r.headers.get('content-length') || 0;
    m.total = total || 1; m.done = 0;
    rd = r.body.getReader();
    const readChunk = () => new Promise((res, rej) => {
      const t = setTimeout(() => rej(Object.assign(new Error('timeout (no data for 60 s)'), { host })), 60000);
      rd.read().then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); });
    });
    for (;;) {
      const { done, value } = await readChunk();
      if (done) break;
      await w.write(value);
      m.done += value.byteLength; m.bytes = m.done; tick(job);
    }
    if (!total) m.total = m.done || 1;
  } catch (e) { try { if (rd) rd.cancel(); } catch {} e.host ||= host; throw e; }
}

// ---------- UI ----------
let lastTick = 0;
function tick(job) { const now = performance.now(); if (now - lastTick < 250) return; lastTick = now; paint(job); }
function paint(job) {
  const m = mem.get(job.id); if (!m) return;
  const bar = document.getElementById('bar-' + job.id), st = document.getElementById('st-' + job.id);
  if (bar) { bar.max = m.total || 1; bar.value = m.done; }
  const tl = document.getElementById('tl-' + job.id);
  if (tl) tl.style.setProperty('--p', (m.total ? m.done / m.total * 100 : 0) + '%');
  if (st) st.textContent = statusText(job);
  renderSummary();
}

function renderSummary() {
  const arr = [...jobs.values()], c = x => arr.filter(j => j.status === x).length, run = arr.find(j => j.status === 'running');
  $('sum').textContent = arr.length
    ? T('sumLine', c('queued'), c('done'), c('error')) + (run ? ' · ' + T('sumNow', run.ep || '?', statusText(run)) : '') : '';
}

function statusText(j) {
  const m = mem.get(j.id);
  switch (j.status) {
    case 'queued': return T('stQueued');
    case 'running': {
      if (!m || !m.total) return T('stStarting');
      if (m.stage === 'refresh') return T('stRefresh') + '…';
      if (m.verifying) return T('stVerifying');
      const pct = Math.floor(m.done / m.total * 100), sec = Math.max((Date.now() - m.t0) / 1000, 1);
      const rem = m.done ? (m.total - m.done) * (sec / m.done) : 0;
      return T('stDownloading', pct) + (m.bytes ? T('speed', (m.bytes / sec / 1048576).toFixed(1)) : '') + (rem ? T('eta', SG.fmtDur(rem)) : '');
    }
    case 'done': return T('stDone', j.savedAs) + (j.fmtNote ? ' · ' + j.fmtNote : '');
    case 'error': return T('stError', j.error);
    case 'canceled': return T('stCanceled');
  }
  return '';
}

function cancel(j) {
  const m = mem.get(j.id);
  if (j.status === 'running' && m) { m.canceled = true; m.ctrl.abort(); }
  else if (j.status === 'queued') { j.status = 'canceled'; saveJob(j); render(); }
}

const ICON = { queued: '⏳', running: '⬇️', done: '✓', error: '⚠️', canceled: '—' };
let selected = null;

function tile(j) {
  const t = el('div', {
    className: 'tile ' + j.status + (j.id === selected ? ' sel' : ''), id: 'tl-' + j.id,
    title: `${j.anime} — ${T('episodeWord')} ${j.ep || '?'}${j.translation ? ' [' + j.translation + ']' : ''}\n${statusText(j)}`,
    onclick: () => { selected = j.id; render(); }
  });
  if (j.thumb) t.append(el('img', { src: j.thumb }));
  t.append(el('span', { className: 'num', textContent: j.ep || '•' }), el('span', { className: 'ico', textContent: ICON[j.status] || '' }), el('div', { className: 'bar' }));
  const m = mem.get(j.id);
  if (m && m.total) t.style.setProperty('--p', (m.done / m.total * 100) + '%');
  if (j.status === 'done') t.style.setProperty('--p', '0%');
  return t;
}

function detail(j) {
  const img = el('img', { className: 'th' }); if (j.thumb) img.src = j.thumb;
  const ttl = el('div', { className: 't' }, j.anime + ' — ' + T('episodeWord') + ' ');
  if (['queued', 'error', 'canceled'].includes(j.status)) {
    const inp = el('input', { className: 'epedit', value: j.ep || '', title: T('epEditTitle') });
    inp.onchange = () => { j.ep = inp.value.trim(); saveJob(j); render(); };
    ttl.append(inp);
  } else ttl.append(j.ep || '—');
  if (j.translation) ttl.append(el('span', { className: 'chip', textContent: j.translation }));
  const s = el('div', { className: 's' + (j.status === 'error' ? ' err' : j.status === 'done' ? ' ok' : ''), id: 'st-' + j.id, textContent: statusText(j) });
  const sub = [j.quality, j.duration ? SG.fmtDur(j.duration) : ''].filter(Boolean).join(' · ');
  const mid = el('div', { className: 'mid' }, ttl, el('div', { className: 's', textContent: sub }), s);
  if (j.status === 'running' || j.status === 'queued') {
    const m = mem.get(j.id);
    mid.append(el('progress', { id: 'bar-' + j.id, max: m ? m.total || 1 : 1, value: m ? m.done : 0 }));
  }
  const act = el('div', { className: 'act' });
  if (j.status === 'running' || j.status === 'queued') act.append(el('button', { className: 'sec', textContent: T('cancel'), onclick: () => cancel(j) }));
  if (j.status === 'error' || j.status === 'canceled') act.append(el('button', { textContent: T('retry'), onclick: () => { j.status = 'queued'; delete j.error; j.forceRefresh = true; saveJob(j); render(); renderRoot(); pump(); } }));   // retry = a fresh link first, never the old URL
  act.append(el('button', { className: 'sec', textContent: T('remove'), onclick: async () => {      // also works on the running job: it is cancelled and never comes back
    removed.add(j.id);
    const m = mem.get(j.id);
    if (j.status === 'running' && m) { m.canceled = true; try { m.ctrl.abort(); } catch {} }
    jobs.delete(j.id); if (selected === j.id) selected = null;
    await chrome.storage.local.remove('job:' + j.id); render();
  } }));
  return el('div', { className: 'detail' }, img, mid, act);
}

// Adaptive grid: at most S.perRow episodes per row, the number of rows follows from the count.
// The tile size comes from the available width and (when there are many rows) from the available height;
// it never exceeds the width, so nothing overflows horizontally.
function layoutGrids() {
  const perRow = Math.max(1, Math.min(200, +S.perRow || 12)), gap = 8, MIN = 44, MAX = 240;
  const availH = Math.max(260, window.innerHeight - 220);
  document.querySelectorAll('.grid').forEach(g => {
    const n = +g.dataset.n, W = g.parentElement.clientWidth;
    const fit = Math.max(1, Math.floor((W + gap) / (MIN + gap)));          // how many readable tiles fit in a row at all
    const used = Math.max(1, Math.min(perRow, fit)), rows = Math.ceil(n / used);
    const byW = (W - gap * (used - 1)) / used;
    const byH = (availH - gap * (rows - 1)) / rows * (16 / 9);
    const size = Math.min(byW, Math.max(MIN, Math.min(byH, MAX)));
    g.style.gridTemplateColumns = `repeat(${used}, ${size}px)`;
    g.style.setProperty('--tile', size + 'px');
  });
}
let layoutRaf = 0;
new ResizeObserver(() => { cancelAnimationFrame(layoutRaf); layoutRaf = requestAnimationFrame(layoutGrids); }).observe(document.body);

function render() {
  const list = $('list'); list.replaceChildren();
  renderSummary();
  const arr = ordered();
  if (!arr.length) { list.append(el('div', { className: 'empty', textContent: T('emptyQueue') })); return; }
  const groups = [];
  for (const j of arr) {
    let g = groups[groups.length - 1];
    if (!g || g.anime !== j.anime) { g = { anime: j.anime, jobs: [] }; groups.push(g); }
    g.jobs.push(j);
  }
  for (const g of groups) {
    const done = g.jobs.filter(j => j.status === 'done').length;
    const box = el('section', { className: 'grp' }, el('h2', {}, g.anime, el('small', { textContent: `${done} / ${g.jobs.length}` })));
    const grid = el('div', { className: 'grid' });
    grid.dataset.n = g.jobs.length;
    for (const j of g.jobs) grid.append(tile(j));
    box.append(grid);
    const cur = g.jobs.find(j => j.id === selected) || g.jobs.find(j => j.status === 'running');
    if (cur) box.append(detail(cur));
    list.append(box);
  }
  layoutGrids();
}
