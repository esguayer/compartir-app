// Sincronización con un repositorio PRIVADO de GitHub.
//
// En el repositorio:
//   datos.json          {version, items, cats, deleted, devices}  (textos, archivos, categorías, dispositivos)
//   archivos/<id>       contenido de cada archivo
//
// Cada registro lleva "u" (última modificación). Al sincronizar se mezclan los dos lados y gana
// el cambio más reciente de cada registro; "deleted" guarda {id: hora} de lo borrado para que
// el borrado también llegue a los demás dispositivos.
const Sync = (() => {
  const API = self.SYNC_API || 'https://api.github.com';  // SYNC_API solo para pruebas
  const MAX_FILE = 50 * 1024 * 1024;     // archivos más grandes se quedan solo en el dispositivo
  const PREFETCH_MAX = 25 * 1024 * 1024; // se descargan solos para verlos sin conexión
  const SEEN_EVERY = 6 * 3600 * 1000;    // cada cuánto un dispositivo anota "sigue activo"
  let cfg = null;                        // {token, repo, user, etag, last}
  let me = { id: '', name: '' };         // este dispositivo
  let running = false, again = false;
  let state = { status: 'off', msg: '', last: 0 };
  const api = { MAX_FILE, onState: () => {}, onData: () => {} };

  const ver = (r) => r.u || r.t || 0;
  const setState = (s) => { state = Object.assign({}, state, s); api.onState(state); };

  // ---------- GitHub ----------
  class GhError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  function gh(path, opts = {}) {
    const headers = Object.assign({
      Authorization: 'Bearer ' + cfg.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }, opts.headers || {});
    return fetch(API + path, Object.assign({ cache: 'no-store' }, opts, { headers }));
  }
  async function check(r) {
    if (r.ok || r.status === 304) return r;
    let msg = '';
    try { msg = (await r.json()).message || ''; } catch (e) {}
    if (r.status === 401) throw new GhError(401, 'El token no es válido o ya venció. Crea uno nuevo y vuelve a conectar.');
    if (r.status === 403 && /rate limit/i.test(msg)) throw new GhError(403, 'GitHub pidió esperar un poco; se reintentará solo.');
    if (r.status === 403 || r.status === 404) throw new GhError(r.status, 'El token no tiene acceso al repositorio (o el repositorio no existe).');
    throw new GhError(r.status, msg || 'Error ' + r.status);
  }
  const blobToB64 = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
  const b64ToText = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
  const filePath = (id) => `/repos/${cfg.repo}/contents/archivos/${encodeURIComponent(id)}`;
  const dataPath = () => `/repos/${cfg.repo}/contents/datos.json`;

  function normalize(d) {
    d = d && typeof d === 'object' ? d : {};
    return {
      version: 1,
      items: Array.isArray(d.items) ? d.items.filter((i) => i && i.id) : [],
      cats: Array.isArray(d.cats) ? d.cats.filter((c) => c && c.id) : [],
      deleted: d.deleted && typeof d.deleted === 'object' ? d.deleted : {},
      devices: d.devices && typeof d.devices === 'object' ? d.devices : {},
    };
  }

  // Lee datos.json. null = no cambió desde la última vez (y no hace falta mezclar).
  async function readRemote(force) {
    const headers = {};
    if (!force && cfg.etag) headers['If-None-Match'] = cfg.etag;
    const r = await gh(dataPath(), { headers });
    if (r.status === 304) return null;
    if (r.status === 404) return { sha: null, etag: null, data: normalize(null) };
    await check(r);
    const meta = await r.json();
    let text;
    if (meta.content) text = b64ToText(meta.content);
    else {  // más de 1 MB: se pide el contenido aparte
      const rb = await check(await gh(`/repos/${cfg.repo}/git/blobs/${meta.sha}`, { headers: { Accept: 'application/vnd.github.raw' } }));
      text = await rb.text();
    }
    return { sha: meta.sha, etag: r.headers.get('ETag'), data: normalize(JSON.parse(text)) };
  }
  async function writeRemote(data, sha) {
    const body = { message: 'Actualizar datos', content: await blobToB64(new Blob([JSON.stringify(data)])) };
    if (sha) body.sha = sha;
    const r = await gh(dataPath(), { method: 'PUT', body: JSON.stringify(body) });
    if (r.status === 409 || r.status === 422) return false;  // otro dispositivo escribió antes: se repite
    await check(r);
    return true;
  }
  async function uploadFile(id, blob) {
    const body = { message: 'Agregar archivo', content: await blobToB64(blob) };
    const r = await gh(filePath(id), { method: 'PUT', body: JSON.stringify(body) });
    if (r.status === 422 || r.status === 409) {  // ya estaba subido
      const g = await check(await gh(filePath(id)));
      return (await g.json()).sha;
    }
    await check(r);
    return (await r.json()).content.sha;
  }
  async function deleteFile(id, sha) {
    const r = await gh(filePath(id), { method: 'DELETE', body: JSON.stringify({ message: 'Borrar archivo', sha }) });
    if (![200, 404, 409, 422].includes(r.status)) await check(r);
  }
  async function downloadFile(it) {
    const r = await check(await gh(filePath(it.id), { headers: { Accept: 'application/vnd.github.raw' } }));
    const b = await r.blob();
    return new Blob([b], { type: it.mime || b.type || 'application/octet-stream' });
  }

  // ---------- mezcla ----------
  function mergeState(A, B) {
    const deleted = Object.assign({}, A.deleted);
    for (const [k, v] of Object.entries(B.deleted || {})) if (!(deleted[k] >= v)) deleted[k] = v;
    const pick = (xs, ys) => {
      const m = new Map();
      for (const r of [...xs, ...ys]) {
        const o = m.get(r.id);
        if (!o || ver(r) > ver(o)) m.set(r.id, Object.assign({}, r, o && o.fsha && !r.fsha ? { fsha: o.fsha } : {}));
        else if (!o.fsha && r.fsha) m.set(r.id, Object.assign({}, o, { fsha: r.fsha }));
      }
      return [...m.values()].filter((r) => !(deleted[r.id] >= ver(r)));
    };
    // Dispositivos {id: {name, u, last}}: el nombre más reciente y la última actividad mayor.
    const devices = {};
    for (const src of [A.devices || {}, B.devices || {}]) {
      for (const [id, d] of Object.entries(src)) {
        const o = devices[id];
        if (!o) { devices[id] = Object.assign({}, d); continue; }
        if ((d.u || 0) > (o.u || 0)) { o.name = d.name; o.u = d.u; }
        o.last = Math.max(o.last || 0, d.last || 0);
      }
    }
    for (const id of Object.keys(devices)) if (deleted[id] >= (devices[id].last || 0)) delete devices[id];
    return { version: 1, items: pick(A.items, B.items), cats: pick(A.cats, B.cats), deleted, devices };
  }
  // Texto canónico para comparar estados.
  function canon(v) {
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
    return JSON.stringify(v);
  }
  const stable = (S) => canon({
    items: [...S.items].sort((a, b) => a.id < b.id ? -1 : 1),
    cats: [...S.cats].sort((a, b) => a.id < b.id ? -1 : 1),
    deleted: S.deleted,
    devices: S.devices || {},
  });

  async function localState() {
    const [items, cats, deleted, devices] = await Promise.all([
      Store.all('items'), Store.all('cats'), Store.get('kv', 'deleted'), Store.get('kv', 'devices')]);
    return { version: 1, items, cats, deleted: deleted || {}, devices: devices || {} };
  }
  // Guarda el resultado sin pisar lo que se haya agregado en el dispositivo mientras tanto.
  async function applyLocal(M) {
    const fresh = await localState();
    const F = mergeState(fresh, M);
    const changedHere = stable(F) !== stable(M);
    const before = stable(fresh);
    await Store.tx(['items', 'cats', 'blobs', 'kv'], 'readwrite', (g) => {
      for (const it of F.items) g('items').put(it);
      for (const c of F.cats) g('cats').put(c);
      for (const id of Object.keys(F.deleted)) { g('items').delete(id); g('cats').delete(id); g('blobs').delete(id); }
      g('kv').put(F.deleted, 'deleted');
      g('kv').put(F.devices, 'devices');
    });
    return { changedHere, changedLocal: stable(F) !== before };
  }

  // ---------- sincronizar ----------
  async function syncNow() {
    if (!cfg) return;
    if (running) { again = true; return; }
    running = true;
    setState({ status: 'sync' });
    let dataChanged = false;
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        again = false;
        const dirty = !!(await Store.get('kv', 'syncDirty'));
        const remote = await readRemote(dirty);
        if (!remote) break;  // nada nuevo en ningún lado
        const R = remote.data;
        const M = mergeState(await localState(), R);
        // Este dispositivo aparece en la lista (y anota su actividad, como mucho cada 6 h).
        const mine = M.devices[me.id];
        if (me.id && (!mine || mine.name !== me.name || Date.now() - (mine.last || 0) > SEEN_EVERY)) {
          M.devices[me.id] = { name: me.name, u: mine && mine.name === me.name ? mine.u : Date.now(), last: Date.now() };
        }
        // Primero los archivos, para que datos.json nunca apunte a uno que no existe.
        for (const it of M.items) {
          if (it.type !== 'file' || it.fsha || it.localOnly) continue;
          const b = await Store.get('blobs', it.id);
          if (b) it.fsha = await uploadFile(it.id, b);
        }
        for (const it of R.items) if (it.fsha && M.deleted[it.id]) await deleteFile(it.id, it.fsha);
        if (stable(M) !== stable(R)) {
          if (!(await writeRemote(M, remote.sha))) { cfg.etag = null; continue; }
          cfg.etag = null;  // el siguiente paso relee (y obtiene la nueva etiqueta)
        } else cfg.etag = remote.etag;
        const res = await applyLocal(M);
        dataChanged = dataChanged || res.changedLocal;
        if (res.changedHere) { again = true; continue; }
        if (!again) await Store.put('kv', false, 'syncDirty');
        break;
      }
      cfg.last = Date.now();
      await Store.put('kv', cfg, 'sync');
      setState({ status: 'ok', msg: '', last: cfg.last });
    } catch (e) {
      const offline = e instanceof TypeError || navigator.onLine === false;
      setState({ status: offline ? 'offline' : 'error', msg: offline ? 'Sin internet; se sincronizará al volver la conexión.' : e.message });
    }
    running = false;
    if (dataChanged) api.onData();
    if (again) setTimeout(syncNow, 300);
    else prefetch();
  }

  // Descarga en segundo plano los archivos que faltan (para verlos sin conexión).
  let prefetching = false;
  async function prefetch() {
    if (!cfg || prefetching || state.status !== 'ok') return;
    prefetching = true;
    let got = false;
    try {
      for (const it of await Store.all('items')) {
        if (it.type !== 'file' || !it.fsha || it.size > PREFETCH_MAX) continue;
        if (await Store.get('blobs', it.id)) continue;
        await Store.put('blobs', await downloadFile(it), it.id);
        got = true;
      }
    } catch (e) { /* se reintenta en la próxima sincronización */ }
    prefetching = false;
    if (got) api.onData();
  }

  let kickTimer = 0;
  api.kick = (ms = 800) => { clearTimeout(kickTimer); kickTimer = setTimeout(syncNow, ms); };
  api.now = syncNow;
  api.state = () => state;
  api.config = () => cfg && { repo: cfg.repo, user: cfg.user, last: cfg.last };
  // Enlace para conectar otro dispositivo (lleva el token: solo para tus dispositivos).
  // Va después de "#", así que no se envía a ningún servidor al abrirlo.
  api.pairingLink = (base) => cfg &&
    `${base}#conectar=${encodeURIComponent(cfg.token)}&repo=${encodeURIComponent(cfg.repo)}`;
  api.enabled = () => !!cfg;
  // Lo cambió el usuario en este dispositivo: hay que enviarlo.
  api.touch = async () => { await Store.put('kv', true, 'syncDirty').catch(() => {}); if (cfg) api.kick(); };
  // Archivo que no está en este dispositivo: se baja de GitHub.
  api.fetchFile = async (it) => {
    if (!cfg || !it.fsha) return null;
    const b = await downloadFile(it);
    await Store.put('blobs', b, it.id);
    return b;
  };
  // ---------- dispositivos ----------
  function guessName() {
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'Celular Android';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Windows/i.test(ua)) return 'PC Windows';
    if (/Macintosh/i.test(ua)) return 'Mac';
    if (/Linux/i.test(ua)) return 'PC Linux';
    return 'Navegador';
  }
  async function loadMe() {
    me.id = await Store.get('kv', 'deviceId').catch(() => '') || '';
    if (!me.id) { me.id = 'dev-' + newId(); await Store.put('kv', me.id, 'deviceId').catch(() => {}); }
    me.name = await Store.get('kv', 'deviceName').catch(() => '') || guessName();
  }
  // Lista de dispositivos conectados: [{id, name, last, mine}], el actual primero.
  api.devices = async () => {
    const d = (await Store.get('kv', 'devices').catch(() => null)) || {};
    if (!d[me.id]) d[me.id] = { name: me.name, last: cfg ? cfg.last : 0 };
    return Object.entries(d).map(([id, x]) => ({ id, name: id === me.id ? me.name : x.name, last: x.last || 0, mine: id === me.id }))
      .sort((a, b) => (b.mine - a.mine) || (b.last - a.last));
  };
  api.renameDevice = async (name) => {
    me.name = String(name).trim().slice(0, 40) || guessName();
    await Store.put('kv', me.name, 'deviceName');
    await api.touch();
  };
  // Quita un dispositivo de la lista (si sigue usándose, vuelve a aparecer).
  api.forgetDevice = async (id) => {
    const del = (await Store.get('kv', 'deleted').catch(() => null)) || {};
    const devs = (await Store.get('kv', 'devices').catch(() => null)) || {};
    del[id] = Date.now(); delete devs[id];
    await Store.put('kv', del, 'deleted'); await Store.put('kv', devs, 'devices');
    await api.touch();
  };

  api.load = async () => {
    await loadMe();
    cfg = (await Store.get('kv', 'sync').catch(() => null)) || null;
    setState({ status: cfg ? 'idle' : 'off', last: cfg ? cfg.last || 0 : 0 });
    return cfg;
  };
  api.connect = async (token, repo) => {
    cfg = { token: token.trim(), repo: '', user: '', etag: null, last: 0 };
    try {
      const me = await (await check(await gh('/user'))).json();
      cfg.user = me.login;
      cfg.repo = (repo || '').trim() || `${me.login}/compartir-datos`;
      const info = await (await check(await gh(`/repos/${cfg.repo}`))).json();
      if (!info.private) throw new Error(`El repositorio ${cfg.repo} es público: usa uno privado para tus datos.`);
    } catch (e) {
      cfg = null;
      if (e instanceof TypeError) throw new Error('Sin internet');
      throw e;
    }
    await Store.put('kv', cfg, 'sync');
    await Store.put('kv', true, 'syncDirty');  // la primera vez se envía todo lo de este dispositivo
    setState({ status: 'idle' });
    syncNow();
  };
  api.disconnect = async () => {
    cfg = null;
    await Store.del('kv', 'sync');
    setState({ status: 'off', msg: '', last: 0 });
  };
  return api;
})();
