'use strict';

const CACHE_VERSION = 2;
const DEFAULT_STORAGE_KEY = 'NfcManager:TagEventCache';
const BACKUP_STORAGE_SUFFIX = '.bak';
const DEFAULT_MAX_ENTRIES = 1000;

export type TagCacheEntry = {
  key: string;
  tag: Record<string, unknown>;
  firstSeen: number;
  lastSeen: number;
  count: number;
};

export type TagCachePersistedShape = {
  version: number;
  entries: Record<string, TagCacheEntry>;
};

export interface TagCacheStorage {
  getItem(key: string): Promise<string | null>;
  removeItem(key: string): Promise<void>;
  setItem(key: string, value: string): Promise<void>;
}

export type TagCacheOptions = {
  storage?: TagCacheStorage | null;
  storageKey?: string;
  maxEntries?: number;
  maxAgeMs?: number;
};

export type TagCacheAdmitResult = {
  accepted: boolean;
  key: string;
  entry: TagCacheEntry;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function bytesToKey(bytes: unknown[]): string {
  return bytes
    .map((byte) => {
      const numeric = Number(byte);
      if (!Number.isFinite(numeric)) {
        return null;
      }
      return Math.trunc(numeric) & 0xff;
    })
    .filter((byte): byte is number => byte !== null)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }

  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

export function extractTagKey(tag: unknown): string {
  if (isRecord(tag)) {
    const rawId = tag.id ?? tag.serialNumber ?? tag.tagId ?? tag.idm;
    if (typeof rawId === 'string') {
      const normalized = rawId.trim().replace(/^0x/i, '').toUpperCase();
      if (normalized.length > 0) {
        return normalized;
      }
    }

    if (typeof rawId === 'number' && Number.isFinite(rawId)) {
      return rawId.toString(16).toUpperCase();
    }

    if (Array.isArray(rawId) && rawId.length > 0) {
      const fromBytes = bytesToKey(rawId);
      if (fromBytes.length > 0) {
        return fromBytes;
      }
    }
  }

  return `TAG:${stableStringify(tag)}`;
}

function normalizeEntry(key: string, value: unknown): TagCacheEntry | null {
  const now = Date.now();

  if (typeof value === 'string') {
    return {
      key,
      tag: {id: value},
      firstSeen: now,
      lastSeen: now,
      count: 1,
    };
  }

  if (isRecord(value)) {
    const entry = value as Partial<TagCacheEntry>;
    if (isRecord(entry.tag)) {
      return {
        key: typeof entry.key === 'string' ? entry.key : key,
        tag: entry.tag,
        firstSeen: typeof entry.firstSeen === 'number' ? entry.firstSeen : now,
        lastSeen: typeof entry.lastSeen === 'number' ? entry.lastSeen : now,
        count: typeof entry.count === 'number' ? entry.count : 1,
      };
    }

    return {
      key,
      tag: value,
      firstSeen: now,
      lastSeen: now,
      count: 1,
    };
  }

  return null;
}

function migrateLegacyLedger(parsed: unknown): Record<string, TagCacheEntry> {
  const entries: Record<string, TagCacheEntry> = {};

  if (Array.isArray(parsed)) {
    parsed.forEach((value) => {
      if (typeof value === 'string') {
        const key = extractTagKey({id: value});
        entries[key] = normalizeEntry(key, value) as TagCacheEntry;
      } else if (isRecord(value)) {
        const key = extractTagKey(value);
        const entry = normalizeEntry(key, value);
        if (entry) {
          entries[key] = entry;
        }
      }
    });
    return entries;
  }

  if (isRecord(parsed)) {
    const shape = parsed as Partial<TagCachePersistedShape>;
    const rawEntries = isRecord(shape.entries) ? shape.entries : parsed;
    Object.keys(rawEntries).forEach((key) => {
      const entry = normalizeEntry(key, rawEntries[key]);
      if (entry) {
        entries[entry.key] = entry;
      }
    });
  }

  return entries;
}

const sharedCaches = new Map<string, TagEventCache>();

class TagEventCache {
  _storage: TagCacheStorage | null;
  _storageKey: string;
  _backupKey: string;
  _maxEntries: number;
  _maxAgeMs: number;
  _entries: Record<string, TagCacheEntry>;
  _ready: Promise<void>;
  _chain: Promise<void>;

  constructor(options: TagCacheOptions = {}) {
    this._storage = options.storage ?? null;
    this._storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    this._backupKey = `${this._storageKey}${BACKUP_STORAGE_SUFFIX}`;
    this._maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this._maxAgeMs = options.maxAgeMs ?? 0;
    this._entries = {};
    this._chain = Promise.resolve();
    this._ready = this._load();
  }

  static shared(options: TagCacheOptions = {}): TagEventCache {
    const storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    const existing = sharedCaches.get(storageKey);
    if (existing) {
      return existing;
    }

    const created = new TagEventCache({...options, storageKey});
    sharedCaches.set(storageKey, created);
    return created;
  }

  static resetSharedInstances(): void {
    sharedCaches.clear();
  }

  async ready(): Promise<void> {
    await this._ready;
  }

  extractKey(tag: unknown): string {
    return extractTagKey(tag);
  }

  has(tagOrKey: unknown): boolean {
    const key = isRecord(tagOrKey) ? extractTagKey(tagOrKey) : String(tagOrKey);
    return Object.prototype.hasOwnProperty.call(this._entries, key);
  }

  get(tagOrKey: unknown): TagCacheEntry | undefined {
    const key = isRecord(tagOrKey) ? extractTagKey(tagOrKey) : String(tagOrKey);
    return this._entries[key];
  }

  getAllEntries(): TagCacheEntry[] {
    return Object.keys(this._entries).map((key) => this._entries[key]);
  }

  async admit(tag: unknown): Promise<TagCacheAdmitResult> {
    await this._ready;
    return this._enqueue(() => this._admitLocked(tag));
  }

  async remove(tagOrKey: unknown): Promise<void> {
    await this._ready;
    const key = isRecord(tagOrKey) ? extractTagKey(tagOrKey) : String(tagOrKey);
    await this._enqueue(async () => {
      if (!Object.prototype.hasOwnProperty.call(this._entries, key)) {
        return;
      }
      delete this._entries[key];
      await this._persistLocked();
    });
  }

  async clear(): Promise<void> {
    await this._ready;
    await this._enqueue(async () => {
      this._entries = {};
      await this._persistLocked();
      if (this._storage) {
        await this._storage.removeItem(this._backupKey);
      }
    });
  }

  async flush(): Promise<void> {
    await this._ready;
    await this._enqueue(() => this._persistLocked());
  }

  async _load(): Promise<void> {
    if (!this._storage) {
      return;
    }

    let parsed: unknown = null;
    try {
      const raw = await this._storage.getItem(this._storageKey);
      parsed = raw ? JSON.parse(raw) : null;
    } catch (error) {
      parsed = await this._loadBackup();
    }

    try {
      this._entries = this._parseLedger(parsed);
    } catch (error) {
      this._entries = this._parseLedger(await this._loadBackup());
    }

    this._pruneLocked();
    try {
      await this._persistLocked();
    } catch (error) {
      // keep the recovered ledger in memory; flush() retries the write later
    }
  }

  async _loadBackup(): Promise<unknown> {
    if (!this._storage) {
      return null;
    }

    try {
      const rawBackup = await this._storage.getItem(this._backupKey);
      return rawBackup ? JSON.parse(rawBackup) : null;
    } catch (error) {
      return null;
    }
  }

  _parseLedger(parsed: unknown): Record<string, TagCacheEntry> {
    if (parsed == null) {
      return {};
    }

    if (isRecord(parsed) && parsed.version === CACHE_VERSION) {
      const entries: Record<string, TagCacheEntry> = {};
      const rawEntries = (parsed as TagCachePersistedShape).entries;
      if (isRecord(rawEntries)) {
        Object.keys(rawEntries).forEach((key) => {
          const entry = normalizeEntry(key, rawEntries[key]);
          if (entry) {
            entries[entry.key] = entry;
          }
        });
      }
      return entries;
    }

    return migrateLegacyLedger(parsed);
  }

  async _admitLocked(tag: unknown): Promise<TagCacheAdmitResult> {
    this._pruneExpiredLocked();
    const key = extractTagKey(tag);
    const existing = this._entries[key];
    const now = Date.now();

    if (existing) {
      existing.lastSeen = now;
      existing.count += 1;
      await this._persistLocked();
      return {accepted: false, key, entry: existing};
    }

    const entry: TagCacheEntry = {
      key,
      tag: isRecord(tag) ? tag : {id: key},
      firstSeen: now,
      lastSeen: now,
      count: 1,
    };
    this._entries[key] = entry;
    this._pruneOverflowLocked();
    await this._persistLocked();
    return {accepted: true, key, entry};
  }

  _pruneLocked(): void {
    this._pruneExpiredLocked();
    this._pruneOverflowLocked();
  }

  _pruneExpiredLocked(): void {
    if (this._maxAgeMs > 0) {
      const threshold = Date.now() - this._maxAgeMs;
      Object.keys(this._entries).forEach((key) => {
        if (this._entries[key].lastSeen < threshold) {
          delete this._entries[key];
        }
      });
    }
  }

  _pruneOverflowLocked(): void {
    if (this._maxEntries > 0) {
      const overflow = Object.keys(this._entries).length - this._maxEntries;
      if (overflow > 0) {
        const oldestKeys = Object.keys(this._entries)
          .sort(
            (left, right) =>
              this._entries[left].firstSeen - this._entries[right].firstSeen,
          )
          .slice(0, overflow);
        oldestKeys.forEach((key) => {
          delete this._entries[key];
        });
      }
    }
  }

  async _persistLocked(): Promise<void> {
    if (!this._storage) {
      return;
    }

    const payload = JSON.stringify({
      version: CACHE_VERSION,
      entries: this._entries,
    });

    await this._storage.setItem(this._backupKey, payload);
    await this._storage.setItem(this._storageKey, payload);
  }

  async _enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this._chain.then(task, task);
    this._chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export {TagEventCache, CACHE_VERSION, DEFAULT_STORAGE_KEY, DEFAULT_MAX_ENTRIES};
