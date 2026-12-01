/* ArqControl — service worker: abre sem internet e entrega as fotos/documentos guardados no Drive. */
const VER = 'arq-v1';
const SHELL = ['./', 'index.html', 'config.js', 'claude-shim.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VER).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VER).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

/* ---- IndexedDB (mesmo banco do app) ---- */
function idbGet(key) {
  return new Promise(res => {
    const r = indexedDB.open('arqcontrol', 1);
    r.onupgradeneeded = () => { const d = r.result; ['docs', 'blobs', 'meta'].forEach(n => { if (!d.objectStoreNames.contains(n)) d.createObjectStore(n); }); };
    r.onerror = () => res(null);
    r.onsuccess = () => {
      try { const q = r.result.transaction('blobs', 'readonly').objectStore('blobs').get(key); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }
      catch (e) { res(null); }
    };
  });
}
function idbPut(key, val) {
  return new Promise(res => {
    const r = indexedDB.open('arqcontrol', 1);
    r.onerror = () => res();
    r.onsuccess = () => { try { const t = r.result.transaction('blobs', 'readwrite'); t.objectStore('blobs').put(val, key); t.oncomplete = () => res(); t.onerror = () => res(); } catch (e) { res(); } };
  });
}
/* pede ao app aberto o token do Google */
async function askToken() {
  const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of cs) {
    const t = await new Promise(res => {
      const ch = new MessageChannel(); const to = setTimeout(() => res(null), 1500);
      ch.port1.onmessage = ev => { clearTimeout(to); res(ev.data && ev.data.token); };
      try { c.postMessage({ t: 'token' }, [ch.port2]); } catch (e) { clearTimeout(to); res(null); }
    });
    if (t) return t;
  }
  return null;
}
function ranged(req, blob, type) {
  const h = req.headers.get('range'); const m = h && /bytes=(\d*)-(\d*)/.exec(h);
  if (!m) return new Response(blob, { status: 200, headers: { 'Content-Type': type, 'Content-Length': blob.size, 'Accept-Ranges': 'bytes' } });
  const size = blob.size; let s = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]); let e = m[1] !== '' && m[2] !== '' ? Number(m[2]) : size - 1;
  e = Math.min(e, size - 1);
  return new Response(blob.slice(s, e + 1), { status: 206, headers: { 'Content-Type': type, 'Content-Range': `bytes ${s}-${e}/${size}`, 'Content-Length': e - s + 1, 'Accept-Ranges': 'bytes' } });
}
async function serveBlob(req, id) {
  let rec = await idbGet(id);
  if (!rec) {
    const tok = await askToken();
    if (tok) {
      try {
        const r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media&supportsAllDrives=true', { headers: { Authorization: 'Bearer ' + tok } });
        if (r.ok) { const b = await r.blob(); rec = { blob: b, type: r.headers.get('Content-Type') || b.type || 'application/octet-stream' }; idbPut(id, rec); }
      } catch (e) {}
    }
  }
  if (!rec) return new Response('Arquivo indisponível. Entre com o Google para baixá-lo.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  return ranged(req, rec.blob, rec.type || rec.blob.type || 'application/octet-stream');
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  const base = new URL(self.registration.scope);
  if (u.origin === base.origin) {
    const mm = u.pathname.match(/\/_blob\/([^/]+)$/);
    if (mm) { e.respondWith(serveBlob(req, decodeURIComponent(mm[1]))); return; }
    /* o próprio app: tenta a rede, cai no cache se estiver sem internet */
    e.respondWith(fetch(req).then(r => {
      if (r && r.ok) { const cp = r.clone(); caches.open(VER).then(c => c.put(req, cp)); }
      return r;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || (req.mode === 'navigate' ? caches.match('index.html') : Response.error()))));
    return;
  }
  /* bibliotecas e fontes: usa o cache e atualiza em segundo plano */
  if (/(^|\.)cdnjs\.cloudflare\.com$|fonts\.googleapis\.com$|fonts\.gstatic\.com$|cdn\.jsdelivr\.net$|unpkg\.com$/.test(u.hostname)) {
    e.respondWith(caches.open(VER).then(c => c.match(req).then(hit => {
      const net = fetch(req).then(r => { if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    })));
  }
});
