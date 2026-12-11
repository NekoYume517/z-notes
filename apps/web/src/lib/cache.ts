/**
 * Local cache for the browser client (N70).
 *
 * After a successful login the browser keeps a decryptable-by-the-user copy of
 * every note it has seen in IndexedDB: the note list, note bodies, crash drafts
 * and the offline outbox. Reads fall back to this cache when the server is
 * unreachable; edits made offline land in the outbox and are replayed on
 * reconnect. The cache never leaves the browser.
 */

export interface CachedNote {
  id: number;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Server version stamp the body was based on. */
  version: string;
  markdown: string;
}

export interface CachedSummary {
  id: number;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface OutboxEntry {
  queueId?: number;
  noteId: number;
  content: string;
  queuedAt: number;
}

export interface CachedDraft {
  noteId: number;
  content: string;
  savedAt: string;
  baseMtime: string | null;
}

/** Storage the bridge depends on; tests inject an in-memory implementation. */
export interface NoteCache {
  getNote(id: number): Promise<CachedNote | null>;
  putNote(note: CachedNote): Promise<void>;
  deleteNote(id: number): Promise<void>;
  allNotes(): Promise<CachedNote[]>;
  getList(): Promise<CachedSummary[] | null>;
  putList(items: CachedSummary[]): Promise<void>;
  enqueue(entry: OutboxEntry): Promise<void>;
  peekOutbox(): Promise<OutboxEntry[]>;
  removeOutbox(queueId: number): Promise<void>;
  outboxCount(): Promise<number>;
  getDraft(noteId: number): Promise<CachedDraft | null>;
  putDraft(draft: CachedDraft): Promise<void>;
  deleteDraft(noteId: number): Promise<void>;
  allDrafts(): Promise<CachedDraft[]>;
}

const DB_NAME = 'znotes-web';
const DB_VERSION = 1;
const STORE_NOTES = 'notes';
const STORE_META = 'meta';
const STORE_OUTBOX = 'outbox';
const STORE_DRAFTS = 'drafts';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

class IndexedDbCache implements NoteCache {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private db(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains(STORE_NOTES)) {
          db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META);
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          db.createObjectStore(STORE_OUTBOX, { keyPath: 'queueId', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
          db.createObjectStore(STORE_DRAFTS, { keyPath: 'noteId' });
        }
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    return this.dbPromise;
  }

  async getNote(id: number): Promise<CachedNote | null> {
    const db = await this.db();
    return request<CachedNote | undefined>(
      db.transaction(STORE_NOTES, 'readonly').objectStore(STORE_NOTES).get(id),
    ).then((value) => value ?? null);
  }

  async putNote(note: CachedNote): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    tx.objectStore(STORE_NOTES).put(note);
    await transactionDone(tx);
  }

  async deleteNote(id: number): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(STORE_NOTES, 'readwrite');
    tx.objectStore(STORE_NOTES).delete(id);
    await transactionDone(tx);
  }

  async allNotes(): Promise<CachedNote[]> {
    const db = await this.db();
    return request<CachedNote[]>(
      db.transaction(STORE_NOTES, 'readonly').objectStore(STORE_NOTES).getAll(),
    );
  }

  async getList(): Promise<CachedSummary[] | null> {
    const db = await this.db();
    return request<CachedSummary[] | undefined>(
      db.transaction(STORE_META, 'readonly').objectStore(STORE_META).get('list'),
    ).then((value) => value ?? null);
  }

  async putList(items: CachedSummary[]): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put(items, 'list');
    await transactionDone(tx);
  }

  async enqueue(entry: OutboxEntry): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(STORE_OUTBOX, 'readwrite');
    tx.objectStore(STORE_OUTBOX).add(entry);
    await transactionDone(tx);
  }

  async peekOutbox(): Promise<OutboxEntry[]> {
    const db = await this.db();
    const entries = await request<OutboxEntry[]>(
      db.transaction(STORE_OUTBOX, 'readonly').objectStore(STORE_OUTBOX).getAll(),
    );
    return entries.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0));
  }

  async removeOutbox(queueId: number): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(STORE_OUTBOX, 'readwrite');
    tx.objectStore(STORE_OUTBOX).delete(queueId);
    await transactionDone(tx);
  }

  async outboxCount(): Promise<number> {
    const db = await this.db();
    return request<number>(
      db.transaction(STORE_OUTBOX, 'readonly').objectStore(STORE_OUTBOX).count(),
    );
  }

  async getDraft(noteId: number): Promise<CachedDraft | null> {
    const db = await this.db();
    return request<CachedDraft | undefined>(
      db.transaction(STORE_DRAFTS, 'readonly').objectStore(STORE_DRAFTS).get(noteId),
    ).then((value) => value ?? null);
  }

  async putDraft(draft: CachedDraft): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(STORE_DRAFTS, 'readwrite');
    tx.objectStore(STORE_DRAFTS).put(draft);
    await transactionDone(tx);
  }

  async deleteDraft(noteId: number): Promise<void> {
    const db = await this.db();
    const tx = db.transaction(STORE_DRAFTS, 'readwrite');
    tx.objectStore(STORE_DRAFTS).delete(noteId);
    await transactionDone(tx);
  }

  async allDrafts(): Promise<CachedDraft[]> {
    const db = await this.db();
    return request<CachedDraft[]>(
      db.transaction(STORE_DRAFTS, 'readonly').objectStore(STORE_DRAFTS).getAll(),
    );
  }
}

/** In-memory implementation: tests and browsers without IndexedDB. */
export class MemoryCache implements NoteCache {
  notes = new Map<number, CachedNote>();
  list: CachedSummary[] | null = null;
  outbox: OutboxEntry[] = [];
  drafts = new Map<number, CachedDraft>();
  private nextQueueId = 1;

  async getNote(id: number): Promise<CachedNote | null> {
    return this.notes.get(id) ?? null;
  }
  async putNote(note: CachedNote): Promise<void> {
    this.notes.set(note.id, note);
  }
  async deleteNote(id: number): Promise<void> {
    this.notes.delete(id);
    this.list = this.list?.filter((item) => item.id !== id) ?? null;
  }
  async allNotes(): Promise<CachedNote[]> {
    return [...this.notes.values()];
  }
  async getList(): Promise<CachedSummary[] | null> {
    return this.list;
  }
  async putList(items: CachedSummary[]): Promise<void> {
    this.list = items;
  }
  async enqueue(entry: OutboxEntry): Promise<void> {
    this.outbox.push({ ...entry, queueId: this.nextQueueId++ });
  }
  async peekOutbox(): Promise<OutboxEntry[]> {
    return [...this.outbox].sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0));
  }
  async removeOutbox(queueId: number): Promise<void> {
    this.outbox = this.outbox.filter((entry) => entry.queueId !== queueId);
  }
  async outboxCount(): Promise<number> {
    return this.outbox.length;
  }
  async getDraft(noteId: number): Promise<CachedDraft | null> {
    return this.drafts.get(noteId) ?? null;
  }
  async putDraft(draft: CachedDraft): Promise<void> {
    this.drafts.set(draft.noteId, draft);
  }
  async deleteDraft(noteId: number): Promise<void> {
    this.drafts.delete(noteId);
  }
  async allDrafts(): Promise<CachedDraft[]> {
    return [...this.drafts.values()];
  }
}

/** Open IndexedDB, falling back to memory when the API is unavailable. */
export function openCache(): NoteCache {
  if (typeof indexedDB === 'undefined') return new MemoryCache();
  try {
    return new IndexedDbCache();
  } catch {
    return new MemoryCache();
  }
}