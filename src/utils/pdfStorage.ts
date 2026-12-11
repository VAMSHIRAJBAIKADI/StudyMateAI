const DB_NAME = 'studymate_pdf_files';
const DB_VERSION = 1;
const STORE_NAME = 'pdfs';

interface StoredPdfRecord {
  id: string;
  name: string;
  type: string;
  size: number;
  data: ArrayBuffer;
  savedAt: number;
}

function openPdfDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open PDF storage.'));
  });
}

export async function savePdfFile(documentId: string, file: File): Promise<void> {
  if (!documentId) return;
  try {
    const buffer = await file.arrayBuffer();
    const db = await openPdfDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record: StoredPdfRecord = {
        id: documentId,
        name: file.name,
        type: file.type || 'application/pdf',
        size: file.size,
        data: buffer,
        savedAt: Date.now(),
      };
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to store PDF file.'));
    });
    db.close();
  } catch {
    // Non-blocking if browser disables IndexedDB (e.g., private browsing quota)
  }
}

export async function loadPdfFile(documentId: string): Promise<Uint8Array | null> {
  if (!documentId) return null;
  try {
    const db = await openPdfDatabase();
    const record = await new Promise<StoredPdfRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(documentId);
      req.onsuccess = () => resolve(req.result as StoredPdfRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error('Failed to load PDF file.'));
    });
    db.close();
    if (!record || !record.data) return null;
    // Clone bytes so PDF.js worker transfers never detach the stored buffer
    return new Uint8Array(record.data.slice(0));
  } catch {
    return null;
  }
}

export async function deletePdfFile(documentId: string): Promise<void> {
  if (!documentId) return;
  try {
    const db = await openPdfDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(documentId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to remove PDF file.'));
    });
    db.close();
  } catch {
    // Non-blocking
  }
}
