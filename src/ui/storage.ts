// 端末（iPhoneのブラウザ）の中に、楽譜と音源を保存する仕組み（IndexedDB）。
// サーバーには送らないので、保存したデータはこの端末・このブラウザの中だけにある。
import type { Project } from '../core/types';

const DB_NAME = 'tab-studio';
const DB_VER = 1;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VER);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const r = fn(t.objectStore(store));
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      }),
  );
}

export async function saveProject(p: Project): Promise<void> {
  try {
    await tx('projects', 'readwrite', (s) => s.put(p));
  } catch {
    /* 保存できない環境では何もしない */
  }
}

export async function listProjects(): Promise<Project[]> {
  try {
    const all = await tx<Project[]>('projects', 'readonly', (s) => s.getAll() as IDBRequest<Project[]>);
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export async function deleteProject(id: string): Promise<void> {
  try {
    await tx('projects', 'readwrite', (s) => s.delete(id));
    await tx('audio', 'readwrite', (s) => s.delete(id));
  } catch {
    /* noop */
  }
}

export async function saveAudio(id: string, blob: Blob): Promise<void> {
  try {
    await tx('audio', 'readwrite', (s) => s.put(blob, id));
  } catch {
    /* noop */
  }
}

export async function loadAudio(id: string): Promise<Blob | undefined> {
  try {
    return (await tx<Blob | undefined>('audio', 'readonly', (s) => s.get(id) as IDBRequest<Blob | undefined>)) ?? undefined;
  } catch {
    return undefined;
  }
}
