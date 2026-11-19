const DATABASE_NAME = 'rj-video-studio-library';
const DATABASE_VERSION = 1;
const STORE_NAME = 'computer-videos';

let databasePromise;

export function makeUniqueRjvName(name, existingNames) {
  const base = String(name || '')
    .trim()
    .replace(/\.rjv$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '') || 'RJ_Video';
  const existing = new Set(existingNames.map((value) => String(value).toLocaleLowerCase()));
  let candidate = `${base}.rjv`;
  let number = 2;
  while (existing.has(candidate.toLocaleLowerCase())) {
    candidate = `${base}_${number}.rjv`;
    number++;
  }
  return candidate;
}

function openDatabase() {
  if (!globalThis.indexedDB) {
    return Promise.reject(new Error('IndexedDB is unavailable in this browser. The Computer library cannot save videos.'));
  }
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          const store = database.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
          store.createIndex('name', 'name');
          store.createIndex('videoId', 'videoId');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error(`Could not open the Computer library database: ${request.error?.message || 'unknown IndexedDB error'}`));
      request.onblocked = () => reject(new Error('Opening the Computer library database was blocked by another tab. Close other RJ Video Studio tabs and retry.'));
    }).catch((error) => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
}

function transactionError(transaction, action) {
  const reason = transaction.error?.message;
  return new Error(`${action}: ${reason || 'IndexedDB transaction failed.'}`);
}

export async function listComputerVideos() {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).getAll();
    let videos;
    request.onsuccess = () => { videos = request.result; };
    request.onerror = () => reject(new Error(`Could not read the Computer library: ${request.error?.message || 'IndexedDB request failed.'}`));
    transaction.oncomplete = () => resolve((videos || []).sort((a, b) => b.createdAt - a.createdAt));
    transaction.onerror = () => reject(transactionError(transaction, 'Could not read the Computer library'));
    transaction.onabort = () => reject(transactionError(transaction, 'Could not read the Computer library'));
  });
}

export async function saveComputerVideo({ name, blob, metadata }) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.getAll();
    let savedVideo;
    request.onsuccess = () => {
      const existing = request.result;
      savedVideo = {
        name: makeUniqueRjvName(name, existing.map((video) => video.name)),
        blob,
        ...metadata,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      const addRequest = store.add(savedVideo);
      addRequest.onsuccess = () => { savedVideo.id = addRequest.result; };
      addRequest.onerror = () => transaction.abort();
    };
    request.onerror = () => transaction.abort();
    transaction.oncomplete = () => resolve(savedVideo);
    transaction.onerror = () => reject(transactionError(transaction, 'Could not save the converted video'));
    transaction.onabort = () => reject(transactionError(transaction, 'Could not save the converted video'));
  });
}

export async function renameComputerVideo(id, name) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const getRequest = store.get(id);
    let renamedVideo;
    getRequest.onsuccess = () => {
      const video = getRequest.result;
      if (!video) {
        transaction.abort();
        return;
      }
      const allRequest = store.getAll();
      allRequest.onsuccess = () => {
        const otherNames = allRequest.result
          .filter((item) => item.id !== id)
          .map((item) => item.name);
        renamedVideo = {
          ...video,
          name: makeUniqueRjvName(name, otherNames),
          updatedAt: Date.now()
        };
        store.put(renamedVideo);
      };
      allRequest.onerror = () => transaction.abort();
    };
    getRequest.onerror = () => transaction.abort();
    transaction.oncomplete = () => {
      if (renamedVideo) resolve(renamedVideo);
      else reject(new Error('The requested Computer library video no longer exists.'));
    };
    transaction.onerror = () => reject(transactionError(transaction, 'Could not rename the video'));
    transaction.onabort = () => reject(transactionError(transaction, 'Could not rename the video'));
  });
}

export async function deleteComputerVideo(id) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transactionError(transaction, 'Could not delete the video'));
    transaction.onabort = () => reject(transactionError(transaction, 'Could not delete the video'));
  });
}
