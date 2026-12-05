'use strict';
import {NativeModules} from 'react-native';

export interface TagStorageAdapter {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}

export interface StoredTag {
  key: string;
  firstSeenAt: number;
  lastSeenAt: number;
  seenCount: number;
  [field: string]: unknown;
}

export interface TagStoreOptions {
  storage?: TagStorageAdapter;
  storageKey?: string;
  now?: () => number;
  onStorageError?: (error: unknown) => void;
}

const GLOBAL_STORAGE_KEY = '__reactNativeNfcManagerTagStorage__';
const DEFAULT_STORAGE_KEY = 'react-native-nfc-manager/tags/v1';
const STORE_METADATA_FIELDS = new Set([
  'key',
  'firstSeenAt',
  'lastSeenAt',
  'seenCount',
]);
const IDENTITY_FIELDS = [
  'id',
  'uid',
  'tagId',
  'tagID',
  'identifier',
  'serialNumber',
  'serial',
  'idm',
];

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyScalar(value: unknown): boolean {
  return (
    (typeof value === 'string' && value.length > 0) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'bigint'
  );
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') {
      return JSON.stringify(String(value));
    }
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }

  const record = value as UnknownRecord;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

/**
 * Returns a stable identity for a tag. `id` is preferred because it is the
 * cross-platform identifier exposed by the native modules. Platforms without
 * an id (notably some iOS tags) fall back to other serial fields and finally
 * to a stable representation of the tag payload.
 */
export function getTagIdentity(tag: unknown): string | null {
  if (!isRecord(tag)) {
    return null;
  }

  const strongIdentity = getStrongTagIdentity(tag);
  if (strongIdentity) {
    return strongIdentity;
  }

  try {
    return `tag:${stableStringify(tag)}`;
  } catch (_error) {
    return null;
  }
}

function getStrongTagIdentity(tag: UnknownRecord): string | null {
  for (const field of IDENTITY_FIELDS) {
    const value = tag[field];
    if (isNonEmptyScalar(value)) {
      return `${field}:${String(value)}`;
    }
  }

  const serial = tag.icSerialNumber;
  if (Array.isArray(serial) && serial.length > 0) {
    return `icSerialNumber:${serial.join(':')}`;
  }
  return null;
}

export const tagIdentity = getTagIdentity;
export const getTagKey = getTagIdentity;
export const getTagFingerprint = getTagIdentity;

function cloneTag<T>(tag: T): T {
  if (Array.isArray(tag)) {
    return tag.map((item) => cloneTag(item)) as unknown as T;
  }
  if (isRecord(tag)) {
    const clone: UnknownRecord = {};
    for (const [key, value] of Object.entries(tag)) {
      clone[key] = cloneTag(value);
    }
    return clone as T;
  }
  return tag;
}

function toStoredTag(value: unknown): StoredTag | null {
  if (!isRecord(value)) {
    return null;
  }

  const explicitKey =
    typeof value.key === 'string' && value.key.length > 0
      ? value.key
      : null;
  const key = explicitKey ?? getStrongTagIdentity(value);
  if (!key) {
    return null;
  }

  const now = Date.now();
  if (
    'firstSeenAt' in value &&
    (!(typeof value.firstSeenAt === 'number') ||
      !Number.isFinite(value.firstSeenAt))
  ) {
    return null;
  }
  if (
    'lastSeenAt' in value &&
    (!(typeof value.lastSeenAt === 'number') ||
      !Number.isFinite(value.lastSeenAt))
  ) {
    return null;
  }
  if (
    'seenCount' in value &&
    (!(typeof value.seenCount === 'number') ||
      !Number.isFinite(value.seenCount) ||
      value.seenCount <= 0)
  ) {
    return null;
  }
  const firstSeenAt =
    typeof value.firstSeenAt === 'number' && Number.isFinite(value.firstSeenAt)
      ? value.firstSeenAt
      : now;
  const lastSeenAt =
    typeof value.lastSeenAt === 'number' && Number.isFinite(value.lastSeenAt)
      ? value.lastSeenAt
      : firstSeenAt;

  const seenCount =
    typeof value.seenCount === 'number' &&
    Number.isFinite(value.seenCount) &&
    value.seenCount > 0
      ? Math.floor(value.seenCount)
      : 1;

  return {
    ...cloneTag(value),
    key,
    firstSeenAt,
    lastSeenAt,
    seenCount,
  };
}

function stripStoreMetadata(tag: StoredTag): UnknownRecord {
  const result: UnknownRecord = {};
  for (const [key, value] of Object.entries(tag)) {
    if (!STORE_METADATA_FIELDS.has(key)) {
      result[key] = cloneTag(value);
    }
  }
  return result;
}

class SharedMapStorage implements TagStorageAdapter {
  _values: Map<string, string>;

  constructor(values: Map<string, string>) {
    this._values = values;
  }

  getItem(key: string) {
    return this._values.has(key) ? this._values.get(key)! : null;
  }

  setItem(key: string, value: string) {
    this._values.set(key, value);
  }

  removeItem(key: string) {
    this._values.delete(key);
  }
}

function createNativeAsyncStorageAdapter(): TagStorageAdapter | null {
  const nativeStorage = NativeModules?.RNCAsyncStorage as
    | {
        multiGet?: (
          keys: string[],
          callback: (errors: unknown[] | null, result: [string, string][]) => void,
        ) => void;
        multiSet?: (
          pairs: [string, string][],
          callback: (errors: unknown[] | null) => void,
        ) => void;
        multiRemove?: (
          keys: string[],
          callback: (errors: unknown[] | null) => void,
        ) => void;
      }
    | undefined;

  if (
    !nativeStorage ||
    typeof nativeStorage.multiGet !== 'function' ||
    typeof nativeStorage.multiSet !== 'function' ||
    typeof nativeStorage.multiRemove !== 'function'
  ) {
    return null;
  }

  const firstError = (errors: unknown[] | null | undefined) =>
    Array.isArray(errors) ? errors.find((error) => error) : errors;

  return {
    getItem(key: string) {
      return new Promise<string | null>((resolve, reject) => {
        nativeStorage.multiGet!([key], (errors, result) => {
          const error = firstError(errors);
          if (error) {
            reject(error);
            return;
          }
          const pair = Array.isArray(result) ? result[0] : null;
          resolve(Array.isArray(pair) ? pair[1] ?? null : null);
        });
      });
    },
    setItem(key: string, value: string) {
      return new Promise<void>((resolve, reject) => {
        nativeStorage.multiSet!([[key, value]], (errors) => {
          const error = firstError(errors);
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
    removeItem(key: string) {
      return new Promise<void>((resolve, reject) => {
        nativeStorage.multiRemove!([key], (errors) => {
          const error = firstError(errors);
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
  };
}

export class InMemoryTagStorage implements TagStorageAdapter {
  _values: Map<string, string>;

  constructor() {
    this._values = new Map();
  }

  getItem(key: string) {
    return this._values.has(key) ? this._values.get(key)! : null;
  }

  setItem(key: string, value: string) {
    this._values.set(key, value);
  }

  removeItem(key: string) {
    this._values.delete(key);
  }
}

export function createDefaultTagStorage(): TagStorageAdapter {
  const nativeStorage = createNativeAsyncStorageAdapter();
  if (nativeStorage) {
    return nativeStorage;
  }

  const globalObject = globalThis as typeof globalThis & {
    localStorage?: TagStorageAdapter;
    [key: string]: unknown;
  };

  if (
    globalObject.localStorage &&
    typeof globalObject.localStorage.getItem === 'function' &&
    typeof globalObject.localStorage.setItem === 'function' &&
    typeof globalObject.localStorage.removeItem === 'function'
  ) {
    return globalObject.localStorage;
  }

  let values = globalObject[GLOBAL_STORAGE_KEY] as
    | Map<string, string>
    | undefined;
  if (!values) {
    values = new Map();
    globalObject[GLOBAL_STORAGE_KEY] = values;
  }
  return new SharedMapStorage(values);
}

/**
 * Persistent, validated tag history. Writes are queued so concurrent tag
 * discoveries cannot truncate each other. A single malformed stored entry is
 * ignored instead of invalidating the rest of the history.
 */
export class NfcTagStore {
  _storage: TagStorageAdapter;
  _storageKey: string;
  _now: () => number;
  _onStorageError: ((error: unknown) => void) | undefined;
  _tags: Map<string, StoredTag>;
  _readyPromise: Promise<void> | null;
  _hydrated: boolean;
  _writeChain: Promise<void>;
  _dirty: boolean;
  _flushing: boolean;

  constructor(options: TagStoreOptions | TagStorageAdapter = {}) {
    const storeOptions: TagStoreOptions =
      'getItem' in options
        ? {storage: options as TagStorageAdapter}
        : (options as TagStoreOptions);
    this._storage = storeOptions.storage ?? createDefaultTagStorage();
    this._storageKey = storeOptions.storageKey ?? DEFAULT_STORAGE_KEY;
    this._now = storeOptions.now ?? Date.now;
    this._onStorageError = storeOptions.onStorageError;
    this._tags = new Map();
    this._hydrated = false;
    this._writeChain = Promise.resolve();
    this._dirty = false;
    this._flushing = false;
    this._readyPromise = this._startHydration();
  }

  async ready() {
    return this._readyPromise ?? Promise.resolve();
  }

  _startHydration(): Promise<void> {
    let stored: string | null | Promise<string | null>;
    try {
      stored = this._storage.getItem(this._storageKey);
    } catch (error) {
      this._reportStorageError(error);
      this._finishHydration();
      return Promise.resolve();
    }

    if (stored && typeof (stored as Promise<string | null>).then === 'function') {
      return (async () => {
        try {
          this._applyStoredTags(await stored);
        } catch (error) {
          this._reportStorageError(error);
        } finally {
          this._finishHydration();
        }
      })();
    }

    try {
      this._applyStoredTags(stored as string | null);
    } catch (error) {
      this._reportStorageError(error);
    } finally {
      this._finishHydration();
    }
    return Promise.resolve();
  }

  _applyStoredTags(stored: string | null) {
    if (!stored) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stored);
    } catch (error) {
      this._reportStorageError(error);
      this._dirty = true;
      return;
    }

    const entries =
      isRecord(parsed) && Array.isArray(parsed.tags)
        ? parsed.tags
        : Array.isArray(parsed)
        ? parsed
        : [];

    for (const entry of entries) {
      const storedTag = toStoredTag(entry);
      if (!storedTag) {
        this._dirty = true;
        continue;
      }
      const existing = this._tags.get(storedTag.key);
      if (existing && existing.lastSeenAt >= storedTag.lastSeenAt) {
        continue;
      }
      this._tags.set(storedTag.key, {
        ...storedTag,
        firstSeenAt: existing
          ? Math.min(existing.firstSeenAt, storedTag.firstSeenAt)
          : storedTag.firstSeenAt,
        seenCount: Math.max(
          existing ? existing.seenCount : 1,
          storedTag.seenCount,
        ),
      });
    }
  }

  _finishHydration() {
    this._hydrated = true;
    if (this._dirty) {
      this._scheduleFlush();
    }
  }

  _reportStorageError(error: unknown) {
    if (this._onStorageError) {
      this._onStorageError(error);
    }
  }

  _scheduleFlush() {
    if (!this._hydrated) {
      this._dirty = true;
      return;
    }
    this._dirty = true;
    if (this._flushing) {
      return;
    }

    this._flushing = true;
    this._writeChain = this._flushLoop().finally(() => {
      this._flushing = false;
      if (this._dirty) {
        this._scheduleFlush();
      }
    });
  }

  async _flushLoop() {
    while (this._dirty) {
      this._dirty = false;
      const snapshot = JSON.stringify({
        version: 1,
        tags: Array.from(this._tags.values()),
      });
      try {
        if (this._tags.size === 0) {
          await this._storage.removeItem(this._storageKey);
        } else {
          await this._storage.setItem(this._storageKey, snapshot);
        }
      } catch (error) {
        this._reportStorageError(error);
      }
    }
  }

  async flush() {
    await this._writeChain;
  }

  remember(tag: unknown): StoredTag | null {
    if (!isRecord(tag)) {
      return null;
    }

    const key = getTagIdentity(tag);
    if (!key) {
      return null;
    }

    const now = this._now();
    const previous = this._tags.get(key);
    const stored: StoredTag = {
      ...cloneTag(tag),
      key,
      firstSeenAt: previous ? previous.firstSeenAt : now,
      lastSeenAt: now,
      seenCount: previous ? previous.seenCount + 1 : 1,
    };

    this._tags.set(key, stored);
    this._scheduleFlush();
    return cloneTag(stored);
  }

  async rememberAsync(tag: unknown): Promise<StoredTag | null> {
    await this.ready();
    const stored = this.remember(tag);
    await this.flush();
    return stored;
  }

  add(tag: unknown) {
    return this.remember(tag);
  }

  addTag(tag: unknown) {
    return this.remember(tag);
  }

  cacheTag(tag: unknown) {
    return this.remember(tag);
  }

  getTags(): StoredTag[] {
    return Array.from(this._tags.values())
      .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
      .map((tag) => cloneTag(tag));
  }

  getAll(): StoredTag[] {
    return this.getTags();
  }

  getAllTags(): StoredTag[] {
    return this.getTags();
  }

  list(): StoredTag[] {
    return this.getTags();
  }

  getLatest(): StoredTag | null {
    const tags = this.getTags();
    return tags.length > 0 ? tags[0] : null;
  }

  getLast(): StoredTag | null {
    return this.getLatest();
  }

  latest(): StoredTag | null {
    return this.getLatest();
  }

  getTag(identity: unknown): StoredTag | null {
    if (typeof identity === 'string') {
      const direct = this._tags.get(identity);
      if (direct) {
        return cloneTag(direct);
      }

      for (const tag of this._tags.values()) {
        for (const field of IDENTITY_FIELDS) {
          if (
            isNonEmptyScalar(tag[field]) &&
            String(tag[field]) === identity
          ) {
            return cloneTag(tag);
          }
        }
        if (
          Array.isArray(tag.icSerialNumber) &&
          tag.icSerialNumber.join(':') === identity
        ) {
          return cloneTag(tag);
        }
      }
      return null;
    }

    const key = getTagIdentity(identity);
    if (!key) {
      return null;
    }
    const tag = this._tags.get(key);
    return tag ? cloneTag(tag) : null;
  }

  toTag(identity: unknown): UnknownRecord | null {
    const tag = this.getTag(identity);
    return tag ? stripStoreMetadata(tag) : null;
  }

  async remove(identity: unknown): Promise<boolean> {
    await this.ready();

    let key =
      typeof identity === 'string' && this._tags.has(identity)
        ? identity
        : getTagIdentity(identity);
    if (!key || !this._tags.has(key)) {
      const found = this.getTag(identity);
      key = found ? found.key : null;
    }
    if (!key || !this._tags.has(key)) {
      return false;
    }

    this._tags.delete(key);
    this._scheduleFlush();
    await this.flush();
    return true;
  }

  removeTag(identity: unknown) {
    return this.remove(identity);
  }

  delete(identity: unknown) {
    return this.remove(identity);
  }

  deleteTag(identity: unknown) {
    return this.remove(identity);
  }

  forget(identity: unknown) {
    return this.remove(identity);
  }

  async clear(): Promise<void> {
    await this.ready();
    this._tags.clear();
    this._dirty = false;
    try {
      await this._storage.removeItem(this._storageKey);
    } catch (error) {
      this._reportStorageError(error);
    }
  }

  clearTags() {
    return this.clear();
  }

  get size() {
    return this._tags.size;
  }
}

export const TagStore = NfcTagStore;
export {DEFAULT_STORAGE_KEY};
