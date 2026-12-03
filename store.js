// Datos de la app, guardados solo en este dispositivo (IndexedDB).
//  items: textos y archivos (sin el contenido del archivo)
//  blobs: contenido de cada archivo, con el mismo id que su item
//  cats:  categorías {id, name, color}
//  kv:    ajustes y estado de la sincronización ("deleted" = {id: hora} de lo borrado)
// Lo usan la página y el service worker (para lo que llega del menú "Compartir").
const Store = {
  _db: null,
  open() {
    if (!this._db) {
      this._db = new Promise((resolve, reject) => {
        const r = indexedDB.open('compartir-movil', 1);
        r.onupgradeneeded = () => {
          const db = r.result;
          db.createObjectStore('items', { keyPath: 'id' });
          db.createObjectStore('blobs');
          db.createObjectStore('cats', { keyPath: 'id' });
          db.createObjectStore('kv');
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    }
    return this._db;
  },
  // Ejecuta fn dentro de una transacción; termina cuando todo quedó guardado.
  async tx(stores, mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      const get = (name) => t.objectStore(name);
      let out;
      try { out = fn(get); } catch (e) { reject(e); return; }
      t.oncomplete = () => resolve(out && 'result' in out ? out.result : out);
      t.onerror = t.onabort = () => reject(t.error || new Error('No se pudo guardar'));
    });
  },
  all: (s) => Store.tx([s], 'readonly', (g) => g(s).getAll()),
  get: (s, k) => Store.tx([s], 'readonly', (g) => g(s).get(k)),
  put: (s, v, k) => Store.tx([s], 'readwrite', (g) => { k === undefined ? g(s).put(v) : g(s).put(v, k); }),
  del: (s, k) => Store.tx([s], 'readwrite', (g) => { g(s).delete(k); }),
  // Guarda un archivo: su ficha y su contenido, juntos.
  putFile: (item, blob) => Store.tx(['items', 'blobs'], 'readwrite', (g) => {
    g('items').put(item); g('blobs').put(blob, item.id);
  }),
  // Borra elementos y anota el borrado para que llegue a los otros dispositivos.
  delItems: (ids) => Store.tx(['items', 'blobs', 'kv'], 'readwrite', (g) => {
    for (const id of ids) { g('items').delete(id); g('blobs').delete(id); }
    Store._tombstone(g, ids);
  }),
  // Borra una categoría y deja sus elementos sin categoría.
  delCat: (id, items) => Store.tx(['cats', 'items', 'kv'], 'readwrite', (g) => {
    g('cats').delete(id);
    const u = Date.now();
    for (const it of items) if (it.cat === id) g('items').put(Object.assign({}, it, { cat: '', u }));
    Store._tombstone(g, [id]);
  }),
  _tombstone(g, ids) {
    const kv = g('kv');
    const req = kv.get('deleted');
    req.onsuccess = () => {
      const d = req.result || {};
      const now = Date.now();
      for (const id of ids) d[id] = now;
      kv.put(d, 'deleted');
    };
  },
};

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
