/* ArqControl — camada do app independente.
   Faz o papel do ambiente do claude.ai: guarda os dados neste aparelho (IndexedDB),
   sincroniza com um arquivo no SEU Google Drive, e liga Drive, Agenda, Gmail e o
   agente (chave da API do Claude) usando o seu login Google.
   Nada passa por servidor de terceiros: o navegador conversa direto com o Google e a Anthropic. */
(function () {
  'use strict';
  if (window.claude && typeof window.claude.use === 'function') return;
  window.__ARQ_APP = true;

  var CFG = Object.assign({ clientId: '', models: {} }, window.ARQ_CONFIG || {});
  var MODELS = Object.assign({ quick: 'claude-haiku-5-5', default: 'claude-sonnet-5-5', complex: 'claude-opus-5-5' }, CFG.models || {});
  var SCOPES = ['openid', 'email', 'profile',
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/gmail.readonly'].join(' ');
  var TZ = 'America/Sao_Paulo';
  var DATA_NAME = 'ArqControl — dados (não apague).json';
  var DATA_FOLDER = 'ArqControl — dados do app';
  var FILES_FOLDER = 'ArqControl — arquivos do app';
  var FOLD = 'application/vnd.google-apps.folder';
  var UID = 'me';

  /* ---------- utilidades ---------- */
  var LSget = function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } };
  var LSset = function (k, v) { try { if (v === null || v === undefined) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} };
  var clone = function (x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); };
  var genId = function () { var a = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', o = ''; for (var i = 0; i < 20; i++) o += a[Math.floor(Math.random() * a.length)]; return o; };
  var lastT = 0, now = function () { lastT = Math.max(Date.now(), lastT + 1); return lastT; };
  var gk = function (p) { return p.replace(/_c\d+$/, ''); };
  var clientId = function () { return (LSget('arq.clientId') || CFG.clientId || '').trim(); };
  var el = function (tag, attrs, html) { var e = document.createElement(tag); if (attrs) for (var k in attrs) { if (k === 'style') e.style.cssText = attrs[k]; else e.setAttribute(k, attrs[k]); } if (html !== undefined) e.innerHTML = html; return e; };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  var b64FromBuf = function (buf) { var u = new Uint8Array(buf), s = '', i = 0, n = 0x8000; for (; i < u.length; i += n) s += String.fromCharCode.apply(null, u.subarray(i, i + n)); return btoa(s); };
  var bufFromB64 = function (b) { var s = atob(b), u = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  var blobB64 = function (blob) { return new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(String(r.result).split(',')[1] || ''); }; r.onerror = rej; r.readAsDataURL(blob); }); };

  /* ---------- IndexedDB ---------- */
  var idb = (function () {
    var p;
    var open = function () {
      return p || (p = new Promise(function (res, rej) {
        var r = indexedDB.open('arqcontrol', 1);
        r.onupgradeneeded = function () { var d = r.result; ['docs', 'blobs', 'meta'].forEach(function (n) { if (!d.objectStoreNames.contains(n)) d.createObjectStore(n); }); };
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { rej(r.error); };
      }));
    };
    var run = function (st, mode, fn) {
      return open().then(function (d) {
        return new Promise(function (res, rej) {
          var t = d.transaction(st, mode), s = t.objectStore(st), req;
          try { req = fn(s); } catch (e) { rej(e); return; }
          t.oncomplete = function () { res(req && req.result); };
          t.onerror = function () { rej(t.error); };
          t.onabort = function () { rej(t.error); };
        });
      });
    };
    return {
      get: function (st, k) { return run(st, 'readonly', function (s) { return s.get(k); }); },
      put: function (st, k, v) { return run(st, 'readwrite', function (s) { return s.put(v, k); }); },
      del: function (st, k) { return run(st, 'readwrite', function (s) { return s.delete(k); }); },
      all: function (st) {
        return open().then(function (d) {
          return new Promise(function (res, rej) {
            var t = d.transaction(st, 'readonly'), s = t.objectStore(st), ks = s.getAllKeys(), vs = s.getAll();
            t.oncomplete = function () { res(ks.result.map(function (k, i) { return [k, vs.result[i]]; })); };
            t.onerror = function () { rej(t.error); };
          });
        });
      }
    };
  })();

  /* ---------- estado geral ---------- */
  var DOCS = new Map();           // caminho -> {d, t} ou {x:1, t}
  var STALE = false;              // dados novos de outro aparelho: bloqueia gravar o "state" antigo
  var SYNC = { st: 'idle', at: Number(LSget('arq.syncAt')) || 0, dirty: false, busy: false, fileId: LSget('arq.fileId') || '', ver: LSget('arq.ver') || '', msg: '' };
  var TOK = null; try { TOK = JSON.parse(LSget('arq.tok') || 'null'); } catch (e) {}
  var tokOk = function () { return !!(TOK && TOK.exp > Date.now() + 60000); };
  var ready = (async function () {
    if (LSget('arq.adopt') === '1') { LSset('arq.adopt', null); try { localStorage.removeItem('escritorio-v1'); } catch (e) {} }
    try { (await idb.all('docs')).forEach(function (kv) { DOCS.set(kv[0], kv[1]); }); } catch (e) {}
  })();

  /* ---------- banco de dados local (mesma interface do claude.ai) ---------- */
  var listeners = new Set();
  var kids = function (col) { var out = []; DOCS.forEach(function (r, p) { if (!r.x && p.indexOf(col + '/') === 0 && p.slice(col.length + 1).indexOf('/') < 0) out.push(p); }); return out; };
  var snapDoc = function (p) { var r = DOCS.get(p), ex = !!r && !r.x; return { id: p.split('/').pop(), exists: ex, data: function () { return ex ? clone(r.d) : undefined; } }; };
  var colSnap = function (col) { var docs = kids(col).map(snapDoc); return { docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false }, forEach: function (f) { docs.forEach(f); } }; };
  var notify = function (path) { var col = path.slice(0, path.lastIndexOf('/')); listeners.forEach(function (l) { if (l.col === col) setTimeout(function () { try { l.cb(colSnap(col)); } catch (e) {} }, 0); }); };
  var tm = null;
  var markDirty = function () { SYNC.dirty = true; clearTimeout(tm); tm = setTimeout(function () { syncNow(false); }, 4000); chip(); };
  var write = function (path, rec) {
    if (STALE && /\/state$/.test(gk(path))) return Promise.reject({ code: 'stale', message: 'Há dados mais novos de outro aparelho. Atualize antes de continuar.' });
    DOCS.set(path, rec);
    idb.put('docs', path, rec).catch(function () {});
    notify(path); markDirty();
    return Promise.resolve();
  };
  var docRef = function (path) {
    return {
      id: path.split('/').pop(), path: path,
      get: function () { return Promise.resolve(snapDoc(path)); },
      set: function (d) { return write(path, { d: clone(d), t: now() }); },
      update: function (d) { var r = DOCS.get(path); return write(path, { d: Object.assign({}, r && !r.x ? r.d : {}, clone(d)), t: now() }); },
      delete: function () { return write(path, { x: 1, t: now() }); },
      onSnapshot: function (cb) { var col = path.slice(0, path.lastIndexOf('/')); var l = { col: col, cb: function () { cb(snapDoc(path)); } }; listeners.add(l); setTimeout(function () { cb(snapDoc(path)); }, 0); return function () { listeners.delete(l); }; }
    };
  };
  var colRef = function (col) {
    var c = {
      doc: function (id) { return docRef(col + '/' + (id || genId())); },
      get: function () { return Promise.resolve(colSnap(col)); },
      onSnapshot: function (cb) { var l = { col: col, cb: cb }; listeners.add(l); setTimeout(function () { try { cb(colSnap(col)); } catch (e) {} }, 0); return function () { listeners.delete(l); }; },
      where: function () { return c; }, orderBy: function () { return c; }, limit: function () { return c; }
    };
    return c;
  };
  var DB = { doc: docRef, collection: colRef };

  /* ---------- login Google ---------- */
  var gisP = null, gClient = null, gClientFor = '', gPending = null;
  var loadGis = function () {
    return gisP || (gisP = new Promise(function (res, rej) {
      if (window.google && google.accounts && google.accounts.oauth2) return res();
      var s = el('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
      s.onload = function () { res(); }; s.onerror = function () { gisP = null; rej({ code: 'offline', message: 'Sem conexão com o Google.' }); };
      document.head.appendChild(s);
    }));
  };
  var requestToken = function (prompt) {
    if (!clientId()) { openPanel(); return Promise.reject({ code: 'needs_reauth', message: 'Falta configurar o login do Google.' }); }
    if (gPending) return gPending.p;
    var p = loadGis().then(function () {
      return new Promise(function (res, rej) {
        if (!gClient || gClientFor !== clientId()) {
          gClientFor = clientId();
          gClient = google.accounts.oauth2.initTokenClient({
            client_id: gClientFor, scope: SCOPES,
            callback: function (r) {
              var pend = gPending; gPending = null;
              if (r && r.access_token) {
                TOK = { t: r.access_token, exp: Date.now() + ((r.expires_in || 3600) - 30) * 1000 };
                LSset('arq.tok', JSON.stringify(TOK)); LSset('arq.signed', '1');
                userInfo(); chip();
                if (pend) pend.res(TOK.t);
                setTimeout(function () { syncNow(false); }, 300);
              } else if (pend) { pend.rej({ code: 'needs_reauth', message: (r && r.error) || 'login não concluído' }); }
            },
            error_callback: function (e) { var pend = gPending; gPending = null; if (pend) pend.rej({ code: e && e.type === 'popup_closed' ? 'not_granted' : 'needs_reauth', message: (e && e.message) || '' }); chip(); }
          });
        }
        gPending = { res: res, rej: rej, p: null };
        var opt = { prompt: prompt }; var em = LSget('arq.email'); if (em) opt.hint = em;
        try { gClient.requestAccessToken(opt); } catch (e) { gPending = null; rej({ code: 'needs_reauth', message: String(e && e.message || e) }); }
      });
    });
    gPending = { p: p };
    var clear = function () { if (gPending && gPending.p === p) gPending = null; };
    p.then(clear, clear);
    return p;
  };
  var getToken = function (interactive) {
    if (tokOk()) return Promise.resolve(TOK.t);
    if (!interactive) return Promise.reject({ code: 'needs_reauth', message: 'Entre com o Google.' });
    return requestToken(LSget('arq.signed') ? '' : 'consent');
  };
  var userInfo = function () {
    if (!tokOk()) return;
    fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + TOK.t } })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (j) { if (j && j.email) { LSset('arq.email', j.email); chip(); } }).catch(function () {});
  };
  var signOut = function () {
    try { if (TOK && window.google && google.accounts && google.accounts.oauth2) google.accounts.oauth2.revoke(TOK.t, function () {}); } catch (e) {}
    TOK = null; LSset('arq.tok', null); LSset('arq.signed', null); LSset('arq.email', null); chip();
  };
  /* chamada REST autenticada */
  var G = function (url, opt, interactive) {
    opt = opt || {};
    return getToken(interactive !== false).then(function (t) {
      var h = Object.assign({ Authorization: 'Bearer ' + t }, opt.headers || {});
      return fetch(url, Object.assign({}, opt, { headers: h })).catch(function () { throw { code: 'offline', message: 'Sem conexão.' }; });
    }).then(function (r) {
      if (r.status === 401) { TOK = null; LSset('arq.tok', null); chip(); throw { code: 'needs_reauth', message: 'Sessão do Google expirada.' }; }
      if (!r.ok) {
        return r.text().then(function (tx) { var m = ''; try { m = JSON.parse(tx).error.message; } catch (e) { m = tx.slice(0, 200); } throw { code: 'tool_error', status: r.status, message: m }; });
      }
      return r;
    });
  };
  var GJ = function (url, opt, interactive) { return G(url, opt, interactive).then(function (r) { return r.status === 204 ? {} : r.json(); }); };
  var enc = encodeURIComponent;

  /* ---------- Google Drive ---------- */
  var DRV = 'https://www.googleapis.com/drive/v3/';
  var UPL = 'https://www.googleapis.com/upload/drive/v3/';
  var toF = function (f) { return { id: f.id, title: f.name, mimeType: f.mimeType, modifiedTime: f.modifiedTime, viewUrl: f.webViewLink, size: f.size }; };
  var QSTR = "('(?:\\\\'|[^'])*')";
  var qConv = function (q) {
    var parts = String(q || '').split(/\s+and\s+(?=(?:title|parentId|mimeType)\b)/), out = parts.map(function (c) {
      var m;
      if ((m = new RegExp('^\\s*title\\s+contains\\s+' + QSTR + '\\s*$').exec(c))) return 'name contains ' + m[1];
      if ((m = new RegExp('^\\s*title\\s*=\\s*' + QSTR + '\\s*$').exec(c))) return 'name = ' + m[1];
      if ((m = new RegExp('^\\s*parentId\\s*=\\s*' + QSTR + '\\s*$').exec(c))) return m[1] + ' in parents';
      if ((m = new RegExp('^\\s*mimeType\\s*=\\s*' + QSTR + '\\s*$').exec(c))) return 'mimeType = ' + m[1];
      return c;
    });
    return out.join(' and ') + ' and trashed = false';
  };
  var driveSearch = function (a) {
    var u = DRV + 'files?q=' + enc(qConv(a.query)) + '&pageSize=' + (a.pageSize || 50) + '&fields=' + enc('nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size)') +
      '&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives&orderBy=' + enc('modifiedTime desc') + (a.pageToken ? '&pageToken=' + enc(a.pageToken) : '');
    return GJ(u).then(function (j) { return { files: (j.files || []).map(toF), nextPageToken: j.nextPageToken || '' }; });
  };
  var multipart = function (meta, bytes, mime) {
    var bd = 'arq' + genId(), pre = '--' + bd + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n--' + bd + '\r\nContent-Type: ' + (mime || 'application/octet-stream') + '\r\n\r\n', post = '\r\n--' + bd + '--';
    return { body: new Blob([pre, bytes, post]), type: 'multipart/related; boundary=' + bd };
  };
  var driveCreate = function (a) {
    var meta = { name: a.title }; if (a.parentId) meta.parents = [a.parentId];
    var mime = a.contentMimeType || 'application/octet-stream';
    var fields = 'id,name,mimeType,webViewLink';
    if (mime === FOLD) {
      meta.mimeType = FOLD;
      return GJ(DRV + 'files?supportsAllDrives=true&fields=' + fields, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) }).then(toF);
    }
    meta.mimeType = mime;
    var bytes = a.base64Content != null ? bufFromB64(a.base64Content) : new TextEncoder().encode(String(a.textContent != null ? a.textContent : ''));
    var mp = multipart(meta, bytes, mime);
    return GJ(UPL + 'files?uploadType=multipart&supportsAllDrives=true&fields=' + fields, { method: 'POST', headers: { 'Content-Type': mp.type }, body: mp.body }).then(toF);
  };
  var driveDownload = function (a) {
    return G(DRV + 'files/' + enc(a.fileId) + '?alt=media&supportsAllDrives=true').then(function (r) { return r.arrayBuffer().then(function (b) { return { content: b64FromBuf(b), mimeType: r.headers.get('Content-Type') || '' }; }); });
  };
  var driveTrash = function (a) { return GJ(DRV + 'files/' + enc(a.fileId) + '?supportsAllDrives=true&fields=id', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }).then(function () { return { id: a.fileId, trashed: true }; }); };
  var driveShare = function (a) { return GJ(DRV + 'files/' + enc(a.fileId) + '/permissions?supportsAllDrives=true', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'anyone', role: a.role || 'reader' }) }); };
  var driveMeta = function (a) { return GJ(DRV + 'files/' + enc(a.fileId) + '?supportsAllDrives=true&fields=' + enc('id,name,mimeType,modifiedTime,webViewLink,size,capabilities')).then(function (f) { var o = toF(f); o.capabilities = f.capabilities; return o; }); };
  /* pasta por nome na raiz (cria se faltar) */
  var ensureFolder = function (name, metaKey) {
    var cached = LSget(metaKey);
    var make = function () {
      return GJ(DRV + 'files?q=' + enc("name = '" + name.replace(/'/g, "\\'") + "' and mimeType = '" + FOLD + "' and trashed = false and 'root' in parents") + '&fields=files(id)&pageSize=1').then(function (j) {
        if (j.files && j.files[0]) return j.files[0].id;
        return driveCreate({ title: name, contentMimeType: FOLD }).then(function (f) { return f.id; });
      }).then(function (id) { LSset(metaKey, id); return id; });
    };
    if (!cached) return make();
    return GJ(DRV + 'files/' + cached + '?fields=id,trashed&supportsAllDrives=true').then(function (f) { return f.trashed ? make() : cached; }, function (e) { if (e && e.status === 404) return make(); throw e; });
  };

  /* ---------- Google Agenda ---------- */
  var CAL = 'https://www.googleapis.com/calendar/v3/calendars/';
  var sendU = function (n) { return n === 'ALL' ? 'all' : n === 'EXTERNAL_ONLY' ? 'externalOnly' : 'none'; };
  var evBody = function (a, patch) {
    var b = {};
    if (a.summary !== undefined) b.summary = a.summary;
    if (a.description !== undefined) b.description = a.description;
    if (a.startTime) {
      if (a.allDay) { b.start = { date: a.startTime.slice(0, 10) }; b.end = { date: (a.endTime || a.startTime).slice(0, 10) }; if (patch) { b.start.dateTime = null; b.end.dateTime = null; } }
      else { b.start = { dateTime: a.startTime, timeZone: TZ }; b.end = { dateTime: a.endTime || a.startTime, timeZone: TZ }; if (patch) { b.start.date = null; b.end.date = null; } }
    }
    if (a.overrideReminders) b.reminders = { useDefault: false, overrides: a.overrideReminders.map(function (r) { return { method: r.method || 'popup', minutes: r.minutes }; }) };
    if (a.attendees) b.attendees = a.attendees.map(function (x) { return { email: x.email }; });
    if (a.addGoogleMeetUrl) b.conferenceData = { createRequest: { requestId: genId(), conferenceSolutionKey: { type: 'hangoutsMeet' } } };
    return b;
  };
  var calTools = {
    create_event: function (a) { return GJ(CAL + enc(a.calendarId || 'primary') + '/events?conferenceDataVersion=1&sendUpdates=' + sendU(a.notificationLevel), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(evBody(a, false)) }); },
    update_event: function (a) { return GJ(CAL + enc(a.calendarId || 'primary') + '/events/' + enc(a.eventId) + '?conferenceDataVersion=1&sendUpdates=' + sendU(a.notificationLevel), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(evBody(a, true)) }); },
    delete_event: function (a) { return G(CAL + enc(a.calendarId || 'primary') + '/events/' + enc(a.eventId) + '?sendUpdates=' + sendU(a.notificationLevel), { method: 'DELETE' }).then(function () { return {}; }); },
    get_event: function (a) { return GJ(CAL + enc(a.calendarId || 'primary') + '/events/' + enc(a.eventId)); },
    list_events: function (a) { var u = CAL + enc(a.calendarId || 'primary') + '/events?singleEvents=true&orderBy=startTime&maxResults=' + (a.pageSize || 50); if (a.startTime || a.timeMin) u += '&timeMin=' + enc(a.startTime || a.timeMin); if (a.endTime || a.timeMax) u += '&timeMax=' + enc(a.endTime || a.timeMax); if (a.query) u += '&q=' + enc(a.query); return GJ(u).then(function (j) { return { events: j.items || [] }; }); },
    list_calendars: function () { return GJ('https://www.googleapis.com/calendar/v3/users/me/calendarList').then(function (j) { return { calendars: j.items || [] }; }); }
  };

  /* ---------- Gmail ---------- */
  var GM = 'https://gmail.googleapis.com/gmail/v1/users/me/';
  var hdr = function (m, n) { var h = ((m.payload && m.payload.headers) || []).find(function (x) { return x.name.toLowerCase() === n; }); return h ? h.value : ''; };
  var b64u = function (s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return new TextDecoder().decode(bufFromB64(s)); };
  var bodyText = function (part) {
    if (!part) return '';
    if (part.mimeType === 'text/plain' && part.body && part.body.data) return b64u(part.body.data);
    var t = '';
    (part.parts || []).forEach(function (p) { if (!t) t = bodyText(p); });
    if (!t && part.mimeType === 'text/html' && part.body && part.body.data) t = b64u(part.body.data).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
    return t;
  };
  var gmailTools = {
    search_threads: function (a) {
      return GJ(GM + 'threads?q=' + enc(a.query || '') + '&maxResults=' + (a.pageSize || 20)).then(function (j) {
        return Promise.all((j.threads || []).map(function (t) {
          return GJ(GM + 'threads/' + t.id + '?format=metadata&metadataHeaders=Subject&metadataHeaders=Date').then(function (d) {
            return { id: t.id, messages: (d.messages || []).map(function (m) { return { id: m.id, subject: hdr(m, 'subject'), date: hdr(m, 'date') || new Date(Number(m.internalDate)).toUTCString() }; }) };
          });
        })).then(function (threads) { return { threads: threads }; });
      });
    },
    get_thread: function (a) {
      return GJ(GM + 'threads/' + enc(a.threadId) + '?format=full').then(function (d) {
        return { id: d.id, messages: (d.messages || []).map(function (m) { return { id: m.id, subject: hdr(m, 'subject'), from: hdr(m, 'from'), date: hdr(m, 'date') || new Date(Number(m.internalDate)).toUTCString(), plaintextBody: bodyText(m.payload) }; }) };
      });
    }
  };

  var SERVERS = {
    'Google Drive': { search_files: driveSearch, create_file: driveCreate, download_file_content: driveDownload, trash_file: driveTrash, share_file: driveShare, get_file_metadata: driveMeta },
    'Google Calendar': calTools,
    'Gmail': gmailTools
  };
  var MCP = {
    callTool: function (server, tool, input) {
      var s = SERVERS[server];
      if (!s) return Promise.reject({ code: 'server_not_connected', message: 'O ' + server + ' não está disponível no app independente.' });
      if (!s[tool]) return Promise.reject({ code: 'tool_error', message: 'Ferramenta sem suporte no app: ' + tool });
      return Promise.resolve().then(function () { return s[tool](input || {}); }).then(function (payload) { return { payload: payload }; });
    },
    listTools: function () { return Promise.resolve([]); },
    server: function (name) { return Promise.resolve(new Proxy({}, { get: function (_, t) { return function (a) { return MCP.callTool(name, t, a).then(function (r) { return r.payload; }); }; } })); }
  };

  /* ---------- arquivos enviados (documentos, fotos) ---------- */
  var ASSETS = {
    upload: async function (blob, opts) {
      var type = (opts && opts.type) || blob.type || 'application/octet-stream', name = blob.name || 'arquivo';
      if (blob.size > 20 * 1024 * 1024) throw { code: 'too_large' };
      var folder = await ensureFolder(FILES_FOLDER, 'arq.filesFolder');
      var mp = multipart({ name: name, parents: [folder], mimeType: type }, blob, type);
      var f = await GJ(UPL + 'files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size', { method: 'POST', headers: { 'Content-Type': mp.type }, body: mp.body });
      try { await idb.put('blobs', f.id, { blob: blob, name: name, type: type }); } catch (e) {}
      return { id: f.id, url: '_blob/' + f.id, sizeBytes: blob.size, contentType: type };
    },
    list: function () { return Promise.resolve({ assets: [], usage: {} }); },
    delete: async function (id) {
      try { await idb.del('blobs', id); } catch (e) {}
      if (tokOk()) { try { await driveTrash({ fileId: id }); } catch (e) {} }
    }
  };
  var DL = {
    save: function (o) {
      return new Promise(function (res) {
        var d = o.data, blob = d instanceof Blob ? d : new Blob([d], { type: o.type || 'application/octet-stream' });
        var u = URL.createObjectURL(blob), a = el('a', { href: u, download: o.filename || 'arquivo' });
        document.body.appendChild(a); a.click(); setTimeout(function () { a.remove(); URL.revokeObjectURL(u); res({ saved: true }); }, 400);
      });
    }
  };
  var USER = { id: function () { return Promise.resolve(UID); }, me: function () { return Promise.resolve({ id: UID, name: LSget('arq.email') || '' }); }, isOwner: function () { return true; }, canEdit: function () { return true; }, can: function () { return true; }, profiles: function () { return Promise.resolve({}); } };

  /* ---------- agente (API da Anthropic, chave guardada só neste aparelho) ---------- */
  var askKey = function () {
    var k = (LSget('arq.akey') || '').trim();
    if (k) return Promise.resolve(k);
    return new Promise(function (res, rej) {
      openPanel('akey', function () { var v = (LSget('arq.akey') || '').trim(); v ? res(v) : rej({ code: 'not_granted', message: 'Falta a chave do Claude.' }); });
    });
  };
  var sample = function (input, opts) {
    opts = opts || {};
    return askKey().then(async function (key) {
      var msgs = typeof input === 'string' ? [{ role: 'user', content: input }] : clone(input);
      if (opts.images && opts.images.length) {
        var parts = [];
        for (var i = 0; i < opts.images.length; i++) {
          var b = opts.images[i]; parts.push({ type: 'image', source: { type: 'base64', media_type: b.type || 'image/jpeg', data: await blobB64(b) } });
        }
        var last = msgs[msgs.length - 1], tx = typeof last.content === 'string' ? last.content : '';
        last.content = parts.concat([{ type: 'text', text: tx }]);
      }
      var model = (LSget('arq.model.' + (opts.modelTier || 'default'))) || MODELS[opts.modelTier || 'default'] || MODELS.default;
      var max = opts.modelTier === 'complex' ? 16000 : 8000;
      var resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: opts.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
        body: JSON.stringify({ model: model, max_tokens: max, stream: true, messages: msgs })
      }).catch(function () { throw { code: 'offline', message: 'Sem conexão.' }; });
      if (!resp.ok) {
        var tx2 = await resp.text(), m = ''; try { m = JSON.parse(tx2).error.message; } catch (e) { m = tx2.slice(0, 200); }
        throw { code: resp.status === 429 ? 'rate_limited' : resp.status === 401 || resp.status === 403 ? 'not_granted' : 'tool_error', status: resp.status, message: m };
      }
      var rd = resp.body.getReader(), dec = new TextDecoder(), buf = '', text = '', trunc = false;
      for (;;) {
        var r = await rd.read(); if (r.done) break;
        buf += dec.decode(r.value, { stream: true });
        var lines = buf.split('\n'); buf = lines.pop();
        for (var k = 0; k < lines.length; k++) {
          var ln = lines[k]; if (ln.indexOf('data:') !== 0) continue;
          var js = ln.slice(5).trim(); if (!js || js === '[DONE]') continue;
          try {
            var ev = JSON.parse(js);
            if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { text += ev.delta.text; if (opts.onText) { try { opts.onText({ text: text, delta: ev.delta.text }); } catch (e) {} } }
            else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason === 'max_tokens') trunc = true;
            else if (ev.type === 'error') throw { code: 'tool_error', message: (ev.error && ev.error.message) || 'erro' };
          } catch (e) { if (e && e.code) throw e; }
        }
      }
      return { text: text, truncated: trunc };
    });
  };
  sample.limits = function () { return Promise.resolve({ images: true, maxImages: 20 }); };
  sample.json = function (i, o) { return sample(i, o).then(function (r) { var t = r.text, a = t.indexOf('{'), b = t.lastIndexOf('}'); return JSON.parse(t.slice(a, b + 1)); }); };

  /* ---------- sincronização com o Drive ---------- */
  var payload = function () {
    var o = {}, limit = Date.now() - 30 * 864e5;
    DOCS.forEach(function (r, p) { if (r.x && r.t < limit) return; o[p] = r.x ? { x: 1, t: r.t } : { d: r.d, t: r.t }; });
    return { app: 'ArqControl', v: 1, savedAt: Date.now(), docs: o };
  };
  var groupT = function (docs) { var m = {}; Object.keys(docs).forEach(function (p) { var g = gk(p); m[g] = Math.max(m[g] || 0, docs[p].t || 0); }); return m; };
  var PEND = [];
  var mergeRemote = function (remote, first) {
    var local = {}; DOCS.forEach(function (r, p) { local[p] = r; });
    var lt = groupT(local), rt = groupT(remote), adopted = [], localNewer = false;
    Object.keys(rt).forEach(function (g) {
      if (first || rt[g] > (lt[g] || 0)) {
        adopted.push(g);
        Object.keys(local).forEach(function (p) { if (gk(p) === g) { DOCS.delete(p); PEND.push(idb.del('docs', p).catch(function () {})); } });
        Object.keys(remote).forEach(function (p) { if (gk(p) === g) { DOCS.set(p, remote[p]); PEND.push(idb.put('docs', p, remote[p]).catch(function () {})); } });
      } else if ((lt[g] || 0) > rt[g]) localNewer = true;
    });
    Object.keys(lt).forEach(function (g) { if (!(g in rt)) localNewer = true; });
    return { adopted: adopted, localNewer: localNewer };
  };
  var findDataFile = async function () {
    if (SYNC.fileId) {
      try { var f = await GJ(DRV + 'files/' + SYNC.fileId + '?fields=id,trashed,version&supportsAllDrives=true', {}, false); if (!f.trashed) return f; } catch (e) { if (!(e && e.status === 404)) throw e; }
      SYNC.fileId = ''; LSset('arq.fileId', null);
    }
    var j = await GJ(DRV + 'files?q=' + enc("name = '" + DATA_NAME.replace(/'/g, "\\'") + "' and trashed = false") + '&fields=files(id,version,modifiedTime)&orderBy=' + enc('modifiedTime desc') + '&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives', {}, false);
    if (j.files && j.files[0]) { SYNC.fileId = j.files[0].id; LSset('arq.fileId', SYNC.fileId); return j.files[0]; }
    return null;
  };
  var pushRemote = async function () {
    var body = JSON.stringify(payload());
    if (SYNC.fileId) {
      var r = await GJ(UPL + 'files/' + SYNC.fileId + '?uploadType=media&supportsAllDrives=true&fields=id,version', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: body }, false);
      SYNC.ver = String(r.version || ''); LSset('arq.ver', SYNC.ver); return;
    }
    var folder = await ensureFolder(DATA_FOLDER, 'arq.dataFolder');
    var mp = multipart({ name: DATA_NAME, parents: [folder], mimeType: 'application/json' }, body, 'application/json');
    var f = await GJ(UPL + 'files?uploadType=multipart&supportsAllDrives=true&fields=id,version', { method: 'POST', headers: { 'Content-Type': mp.type }, body: mp.body }, false);
    SYNC.fileId = f.id; LSset('arq.fileId', f.id); SYNC.ver = String(f.version || ''); LSset('arq.ver', SYNC.ver);
  };
  var syncAgain = false;
  var syncNow = async function (interactive, force) {
    if (SYNC.busy) { syncAgain = true; return; }
    if (!tokOk() && !interactive) { SYNC.st = SYNC.dirty ? 'local' : 'needauth'; chip(); return; }
    SYNC.busy = true; SYNC.st = 'syncing'; SYNC.msg = ''; chip();
    try {
      await ready;
      await getToken(!!interactive);
      var first = !SYNC.fileId, meta = await findDataFile(), adopted = [], pushed = false, firstAdopt = false;
      if (meta && (force || String(meta.version || '') !== SYNC.ver)) {
        var rem = await GJ(DRV + 'files/' + SYNC.fileId + '?alt=media&supportsAllDrives=true', {}, false);
        firstAdopt = first; var mr = mergeRemote(rem.docs || {}, first);
        adopted = mr.adopted; await Promise.all(PEND.splice(0));
        if (mr.localNewer || SYNC.dirty) { await pushRemote(); pushed = true; }
        else { SYNC.ver = String(meta.version || ''); LSset('arq.ver', SYNC.ver); }
      } else if (!meta || SYNC.dirty) { await pushRemote(); pushed = true; }
      SYNC.dirty = false; SYNC.at = Date.now(); LSset('arq.syncAt', String(SYNC.at)); SYNC.st = 'ok';
      if (adopted.length) onAdopted(adopted, firstAdopt);
    } catch (e) {
      SYNC.st = e && e.code === 'needs_reauth' ? 'needauth' : e && e.code === 'offline' ? 'offline' : 'err';
      SYNC.msg = (e && e.message) || '';
    }
    SYNC.busy = false; chip();
    if (syncAgain) { syncAgain = false; setTimeout(function () { syncNow(false); }, 500); }
  };
  var stateWasEmpty = null;
  var onAdopted = function (groups, first) {
    var st = groups.some(function (g) { return /\/state$/.test(g); });
    if (st) {
      if (stateWasEmpty || first) { LSset('arq.adopt', '1'); location.reload(); return; }
      STALE = true; banner();
    } else if (groups.length) {
      try { if (typeof window.render === 'function') window.render(); } catch (e) {}
    }
  };

  /* ---------- interface: botão de status, painel e avisos ---------- */
  var BR = { bordo: '#7B2D2A', ouro: '#CBB273', gelo: '#EFEFEF', cafe: '#5C3D28', caramelo: '#8F7650' };
  var chipEl = null, panelEl = null, banEl = null;
  var hhmm = function (t) { var d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  function chipText() {
    if (!clientId()) return ['Configurar Google', 'warn'];
    if (!LSget('arq.signed') && !tokOk()) return ['Entrar com Google', 'warn'];
    if (SYNC.st === 'syncing') return ['Sincronizando…', 'run'];
    if (!tokOk()) return [SYNC.dirty ? 'Só neste aparelho · reconectar' : 'Reconectar ao Google', 'warn'];
    if (SYNC.st === 'err') return ['Erro ao sincronizar', 'err'];
    if (SYNC.st === 'offline') return ['Sem internet', 'warn'];
    if (SYNC.dirty) return ['Alterações a enviar…', 'run'];
    return ['Drive · ' + (SYNC.at ? hhmm(SYNC.at) : 'ok'), 'ok'];
  }
  function chip() {
    if (!document.body) return;
    if (!chipEl) {
      chipEl = el('button', { type: 'button', id: 'arq-chip', 'aria-label': 'Google Drive e conexões' });
      chipEl.addEventListener('click', function (e) { e.stopPropagation(); openPanel(); });
      var st = el('style', null, '#arq-chip{position:fixed;right:12px;bottom:12px;z-index:2147483000;display:flex;align-items:center;gap:7px;padding:6px 11px;border-radius:999px;border:1px solid rgba(92,61,40,.25);background:#fff;color:' + BR.cafe + ';font:600 .7rem system-ui,sans-serif;box-shadow:0 2px 10px rgba(55,31,29,.18);cursor:pointer;max-width:70vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#arq-chip i{width:9px;height:9px;border-radius:50%;background:#999;flex:none}#arq-chip.ok i{background:#2e8b57}#arq-chip.run i{background:' + BR.ouro + ';animation:arqp 1s infinite}#arq-chip.warn i{background:#d98a00}#arq-chip.err i{background:#c62828}@keyframes arqp{50%{opacity:.3}}@media(max-width:560px){#arq-chip{bottom:calc(80px + env(safe-area-inset-bottom,0px));right:10px}}' +
        '#arq-pan{position:fixed;inset:0;z-index:2147483100;background:rgba(55,31,29,.5);display:flex;align-items:center;justify-content:center;padding:16px}#arq-pan>div{background:#fff;color:' + BR.cafe + ';width:min(520px,100%);max-height:92vh;overflow:auto;border-radius:16px;padding:20px;font:14px/1.45 system-ui,sans-serif;box-shadow:0 20px 50px rgba(55,31,29,.35)}#arq-pan h3{margin:0 0 4px;font-size:1.15rem}#arq-pan h4{margin:16px 0 4px;font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:' + BR.bordo + '}#arq-pan p{margin:4px 0}#arq-pan small{color:#777}#arq-pan input[type=text],#arq-pan input[type=password]{width:100%;padding:9px 10px;border:1px solid #cfc7bd;border-radius:8px;font:inherit;box-sizing:border-box}#arq-pan button{padding:8px 14px;border-radius:8px;border:1px solid ' + BR.bordo + ';background:#fff;color:' + BR.bordo + ';font:600 .85rem system-ui,sans-serif;cursor:pointer;margin:6px 6px 0 0}#arq-pan button.pri{background:' + BR.bordo + ';color:#fff}#arq-pan .row{display:flex;gap:8px;flex-wrap:wrap}#arq-pan .ok{color:#2e7d4f;font-weight:600}#arq-pan .bad{color:#b3261e}' +
        '#arq-ban{position:fixed;left:0;right:0;top:0;z-index:2147483200;background:' + BR.bordo + ';color:#fff;padding:10px 14px;font:600 .85rem system-ui,sans-serif;display:flex;gap:12px;align-items:center;justify-content:center;flex-wrap:wrap;text-align:center;padding-top:calc(10px + env(safe-area-inset-top,0px))}#arq-ban button{background:' + BR.ouro + ';color:' + BR.cafe + ';border:0;border-radius:8px;padding:7px 14px;font:700 .85rem system-ui,sans-serif;cursor:pointer}');
      document.head.appendChild(st); document.body.appendChild(chipEl);
    }
    var t = chipText(); chipEl.className = t[1]; chipEl.innerHTML = '<i></i>' + esc(t[0]);
    if (panelEl && panelEl.__live) paintPanel();
  }
  function banner() {
    if (banEl || !document.body) return;
    banEl = el('div', { id: 'arq-ban' }, '<span>Há dados mais novos de outro aparelho. Atualize para continuar editando sem perder nada.</span><button type="button">Atualizar agora</button>');
    banEl.querySelector('button').addEventListener('click', function () { LSset('arq.adopt', '1'); location.reload(); });
    document.body.appendChild(banEl);
  }
  var panelCb = null;
  function openPanel(focus, cb) {
    panelCb = cb || null;
    if (!panelEl) { panelEl = el('div', { id: 'arq-pan' }); panelEl.addEventListener('click', function (e) { if (e.target === panelEl) closePanel(); }); }
    panelEl.__focus = focus || ''; panelEl.__live = true;
    if (!panelEl.parentNode) document.body.appendChild(panelEl);
    paintPanel();
  }
  function closePanel() { if (panelEl) { panelEl.__live = false; panelEl.remove(); } var cb = panelCb; panelCb = null; if (cb) cb(); }
  function paintPanel() {
    var cid = clientId(), signed = tokOk(), em = LSget('arq.email'), key = LSget('arq.akey');
    var h = '<h3>ArqControl · conexões</h3><p><small>Os dados ficam neste aparelho e são copiados para o seu Google Drive.</small></p>';
    h += '<h4>Google (Drive, Agenda, Gmail)</h4>';
    if (!cid) {
      h += '<p>Falta o <b>ID do cliente</b> do Google (veja o passo a passo). Cole aqui:</p><input type="text" id="arq-cid" placeholder="123456-abc.apps.googleusercontent.com" autocomplete="off"><div class="row"><button class="pri" id="arq-savecid">Salvar</button></div>';
    } else {
      h += '<p>' + (signed ? '<span class="ok">Conectado</span>' + (em ? ' como ' + esc(em) : '') : (LSget('arq.signed') ? '<span class="bad">Sessão expirada</span> (dura 1 hora; o app continua funcionando offline)' : 'Ainda não conectado')) + '</p>';
      h += '<p><small>Última sincronização: ' + (SYNC.at ? new Date(SYNC.at).toLocaleString('pt-BR') : 'nunca') + (SYNC.dirty ? ' · há alterações para enviar' : '') + (SYNC.msg ? ' · ' + esc(SYNC.msg) : '') + '</small></p>';
      h += '<div class="row">' + (signed ? '<button class="pri" id="arq-sync">Sincronizar agora</button><button id="arq-out">Sair</button>' : '<button class="pri" id="arq-in">Entrar com Google</button>') + '<button id="arq-cidchg">Trocar ID do cliente</button></div>';
    }
    h += '<h4>Agente de Marketing (Claude)</h4><p><small>Chave da API da Anthropic. Fica só neste aparelho e vai direto para a Anthropic.</small></p>';
    h += '<input type="password" id="arq-key" placeholder="' + (key ? '•••••••• (salva)' : 'sk-ant-...') + '" autocomplete="off"><div class="row"><button class="pri" id="arq-savekey">Salvar chave</button>' + (key ? '<button id="arq-delkey">Apagar chave</button>' : '') + '</div>';
    h += '<h4>Dados</h4><div class="row"><button id="arq-imp">Importar do ArqControl do claude.ai</button><button id="arq-exp">Baixar cópia de segurança</button></div><input type="file" id="arq-impf" accept=".json,application/json" style="display:none"><p id="arq-msg"></p>';
    h += '<h4>Opções</h4><p><label><input type="checkbox" id="arq-auto" ' + (LSget('arq.autoreconnect') === '0' ? '' : 'checked') + '> Reconectar ao Google sozinho no primeiro toque</label></p>';
    h += '<div class="row" style="margin-top:14px"><button class="pri" id="arq-close">Fechar</button></div>';
    panelEl.innerHTML = '<div>' + h + '</div>';
    var $ = function (id) { return panelEl.querySelector('#' + id); };
    var msg = function (t, bad) { var m = $('arq-msg'); if (m) { m.className = bad ? 'bad' : ''; m.textContent = t; } };
    $('arq-close').onclick = closePanel;
    if ($('arq-savecid')) $('arq-savecid').onclick = function () { var v = $('arq-cid').value.trim(); if (/\.apps\.googleusercontent\.com$/.test(v)) { LSset('arq.clientId', v); paintPanel(); chip(); } else { $('arq-cid').style.borderColor = '#b3261e'; } };
    if ($('arq-cidchg')) $('arq-cidchg').onclick = function () { LSset('arq.clientId', null); signOut(); paintPanel(); chip(); };
    if ($('arq-in')) $('arq-in').onclick = function () { syncNow(true, true); };
    if ($('arq-sync')) $('arq-sync').onclick = function () { syncNow(true, true); };
    if ($('arq-out')) $('arq-out').onclick = function () { signOut(); paintPanel(); };
    $('arq-savekey').onclick = function () { var v = $('arq-key').value.trim(); if (v) { LSset('arq.akey', v); } paintPanel(); if (panelCb && v) closePanel(); };
    if ($('arq-delkey')) $('arq-delkey').onclick = function () { LSset('arq.akey', null); paintPanel(); };
    $('arq-auto').onchange = function (e) { LSset('arq.autoreconnect', e.target.checked ? '1' : '0'); };
    $('arq-exp').onclick = function () { DL.save({ filename: 'ArqControl-copia-' + new Date().toISOString().slice(0, 10) + '.json', data: JSON.stringify(payload()), type: 'application/json' }); };
    $('arq-imp').onclick = function () { $('arq-impf').click(); };
    $('arq-impf').onchange = function (e) {
      var f = e.target.files && e.target.files[0]; if (!f) return;
      msg('Lendo o arquivo…');
      f.text().then(function (t) { return importData(JSON.parse(t), msg); }).catch(function (x) { msg((x && x.message) || 'Não consegui importar este arquivo.', true); });
    };
    if (panelEl.__focus === 'akey' && $('arq-key')) $('arq-key').focus();
  }

  /* ---------- importar dados exportados do ArqControl no claude.ai ---------- */
  async function importData(o, msg) {
    if (!o || o.app !== 'ArqControl') throw { message: 'Este arquivo não é do ArqControl.' };
    if (o.kind === 'copia' || o.docs) {            // cópia feita por este app
      Object.keys(o.docs || {}).forEach(function (p) { var r = o.docs[p]; DOCS.set(p, r); idb.put('docs', p, r).catch(function () {}); });
      markDirty(); msg('Cópia restaurada. Recarregando…'); setTimeout(function () { LSset('arq.adopt', '1'); location.reload(); }, 800); return;
    }
    if (o.kind !== 'migracao') throw { message: 'Arquivo de um tipo que não conheço.' };
    var assets = o.assets || {}, ids = Object.keys(assets), map = {};
    if (ids.length) {
      if (!tokOk()) { msg('Entre com o Google primeiro: os documentos e fotos vão para o seu Drive.', true); return; }
      for (var i = 0; i < ids.length; i++) {
        msg('Enviando arquivos para o Drive (' + (i + 1) + ' de ' + ids.length + ')…');
        var a = assets[ids[i]];
        try {
          var blob = new Blob([bufFromB64(a.b64)], { type: a.type || 'application/octet-stream' }); blob.name = a.name || 'arquivo';
          var f = new File([blob], a.name || 'arquivo', { type: a.type || 'application/octet-stream' });
          var r = await ASSETS.upload(f, { type: a.type });
          map[ids[i]] = r.id;
        } catch (e) { msg('Falhou no arquivo "' + (a.name || ids[i]) + '": ' + ((e && e.message) || e.code || 'erro'), true); return; }
      }
    }
    var fix = function (text) { Object.keys(map).forEach(function (oid) { text = text.split(oid).join(map[oid]); }); return text; };
    var t0 = now(), n = 0;
    var put = function (path, d) { var r = { d: JSON.parse(fix(JSON.stringify(d))), t: now() }; DOCS.set(path, r); idb.put('docs', path, r).catch(function () {}); n++; };
    var base = 'data/users/' + UID + '/';
    if (o.state) put(base + 'state', { json: JSON.stringify(o.state), at: o.state.at || Date.now() });
    (o.docs2 || o.mkt || []).forEach(function (d) { put(base + d.id, d.data); });
    (o.custo || []).forEach(function (d) { put(base + 'custo/orcamentos/' + d.id, d.data); });
    if (o.shared) (o.shared || []).forEach(function (d) { put('config/' + d.id, d.data); });
    markDirty(); msg('Pronto: ' + n + ' registros e ' + ids.length + ' arquivos importados. Recarregando…');
    setTimeout(function () { LSset('arq.adopt', null); try { localStorage.removeItem('escritorio-v1'); } catch (e) {} location.reload(); }, 1200);
  }

  /* ---------- API pública (claude.use) ---------- */
  var USE = { db: DB, user: USER, mcp: MCP, assets: ASSETS, sample: sample, downloads: DL };
  window.claude = { use: function (name) { return ready.then(function () { return USE[name] || null; }); } };

  /* ---------- arranque ---------- */
  ready.then(function () {
    stateWasEmpty = !DOCS.has('data/users/' + UID + '/state');
    var go = function () {
      chip();
      if (LSget('arq.signed') && LSget('arq.autoreconnect') !== '0' && !tokOk() && clientId()) {
        var once = function () { document.removeEventListener('pointerdown', once, true); getToken(true).catch(function () {}); };
        document.addEventListener('pointerdown', once, true);
      } else if (tokOk()) { userInfo(); syncNow(false, true); }
      if (!LSget('arq.welcome')) { LSset('arq.welcome', '1'); if (!clientId() || !LSget('arq.signed')) setTimeout(function () { openPanel(); }, 600); }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
    setInterval(function () { if (document.visibilityState === 'visible' && tokOk()) syncNow(false); chip(); }, 60000);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && tokOk()) syncNow(false); });
    window.addEventListener('online', function () { if (tokOk()) syncNow(false); });
  });
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function () {});
    navigator.serviceWorker.addEventListener('message', function (e) { if (e.data && e.data.t === 'token' && e.ports && e.ports[0]) e.ports[0].postMessage({ token: tokOk() ? TOK.t : null }); });
  }
})();
