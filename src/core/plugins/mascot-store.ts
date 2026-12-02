import { MAX_MASCOT_ATLAS_BYTES, validateMascotAtlas, type ThemeMascot } from './mascot-package.ts';

const DATABASE = 'extendown-theme-mascots';
const COLLECTION = 'atlases';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(COLLECTION);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('无法打开角色素材存储。'));
  });
}

function resultOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('无法读取或更新角色素材。'));
  });
}

async function accessAtlasStore<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => Promise<T>): Promise<T> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(COLLECTION, mode);
    const committed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(new Error('无法提交角色素材变更。'));
    });
    const [result] = await Promise.all([action(transaction.objectStore(COLLECTION)), committed]);
    return result;
  } finally {
    database.close();
  }
}

/** Install bytes under an immutable plugin ID and version, independent of settings metadata. */
export function putMascotAtlas(id: string, version: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  if (!bytes.byteLength || bytes.byteLength > MAX_MASCOT_ATLAS_BYTES) return Promise.reject(new Error('角色图集大小无效。'));
  return accessAtlasStore('readwrite', store => new Promise((resolve, reject) => {
    const key = [id, version];
    const request = store.get(key);
    request.onerror = () => reject(new Error('无法查找已安装的角色素材。'));
    request.onsuccess = () => {
      const existing: unknown = request.result;
      if (existing === undefined) {
        void resultOf(store.add(bytes, key)).then(() => resolve(), reject);
      } else if (existing instanceof Uint8Array && existing.length === bytes.length &&
          existing.every((value, index) => value === bytes[index])) {
        resolve();
      } else {
        reject(new Error('同版本角色素材与已安装文件不一致。'));
      }
    };
  }));
}

export async function getMascotAtlas(id: string, version: string, model: ThemeMascot): Promise<Uint8Array<ArrayBuffer> | null> {
  const bytes: unknown = await accessAtlasStore('readonly', store => resultOf(store.get([id, version])));
  return bytes === undefined ? null : validateMascotAtlas(bytes, model);
}

export async function deleteMascotAtlas(id: string, version: string): Promise<void> {
  await accessAtlasStore('readwrite', store => resultOf(store.delete([id, version])));
}
