'use strict';

const {
  TagEventCache,
  extractTagKey,
  CACHE_VERSION,
  DEFAULT_STORAGE_KEY,
} = require('../src/TagEventCache');

class MemoryStorage {
  constructor() {
    this._map = new Map();
    this.getItem = jest.fn((key) =>
      Promise.resolve(this._map.has(key) ? this._map.get(key) : null),
    );
    this.setItem = jest.fn((key, value) => {
      this._map.set(key, value);
      return Promise.resolve();
    });
    this.removeItem = jest.fn((key) => {
      this._map.delete(key);
      return Promise.resolve();
    });
  }

  get raw() {
    return Object.fromEntries(this._map);
  }
}

const tag = (id, extra) => ({
  id,
  tech: 'mifare',
  serialNumber: `SN-${id}`,
  ...extra,
});

beforeEach(() => {
  TagEventCache.resetSharedInstances();
});

test('extractTagKey normalizes card number variants', () => {
  expect(extractTagKey(tag('04a2b5'))).toBe('04A2B5');
  expect(extractTagKey({id: '0x04A2B5'})).toBe('04A2B5');
  expect(extractTagKey({id: ' 04a2b5 '})).toBe('04A2B5');
  expect(extractTagKey({id: [4, 0xa2, 0xb5]})).toBe('04A2B5');
  expect(extractTagKey({serialNumber: 'abc123'})).toBe('ABC123');
  expect(extractTagKey({id: 'plain-number'})).toBe('PLAIN-NUMBER');
});

test('one card only writes one entry while it stays on the reader', async () => {
  const storage = new MemoryStorage();
  const cache = new TagEventCache({storage});
  await cache.ready();

  const first = await cache.admit(tag('A1'));
  const second = await cache.admit(tag('A1'));
  const third = await cache.admit(tag('A1'));

  expect(first.accepted).toBe(true);
  expect(second.accepted).toBe(false);
  expect(third.accepted).toBe(false);
  expect(cache.getAllEntries()).toHaveLength(1);
  expect(cache.get('A1').count).toBe(3);
  expect(cache.has(tag('A1'))).toBe(true);
});

test('different cards each get their own entry', async () => {
  const cache = new TagEventCache();
  await cache.ready();

  await cache.admit(tag('A1'));
  await cache.admit(tag('B2'));

  expect(cache.getAllEntries()).toHaveLength(2);
});

test('persists to storage and survives being reopened', async () => {
  const storage = new MemoryStorage();
  const first = new TagEventCache({storage});
  await first.ready();
  await first.admit(tag('A1', {tech: 'mifare', serialNumber: 'SN-A1'}));

  const reopened = new TagEventCache({storage});
  await reopened.ready();

  expect(reopened.has('A1')).toBe(true);
  const result = await reopened.admit(tag('A1'));
  expect(result.accepted).toBe(false);
});

test('shared instances use one ledger across windows', async () => {
  const storage = new MemoryStorage();
  const windowA = TagEventCache.shared({storage});
  const windowB = TagEventCache.shared({storage});

  expect(windowA).toBe(windowB);

  await windowA.ready();
  await windowA.admit(tag('A1'));
  await windowB.ready();

  const result = await windowB.admit(tag('A1'));
  expect(result.accepted).toBe(false);
});

test('different storage keys get independent ledgers', async () => {
  const storage = new MemoryStorage();
  const ledgerA = TagEventCache.shared({
    storage,
    storageKey: 'shift:day',
  });
  const ledgerB = TagEventCache.shared({
    storage,
    storageKey: 'shift:night',
  });

  expect(ledgerA).not.toBe(ledgerB);
  await ledgerA.ready();
  await ledgerB.ready();
  await ledgerA.admit(tag('A1'));

  expect(ledgerB.has('A1')).toBe(false);
});

test('reads legacy v1 ledgers that only kept card numbers', async () => {
  const storage = new MemoryStorage();
  storage._map.set(DEFAULT_STORAGE_KEY, JSON.stringify(['a1', 'b2']));

  const cache = new TagEventCache({storage});
  await cache.ready();

  expect(cache.has('A1')).toBe(true);
  expect(cache.has('B2')).toBe(true);
  const result = await cache.admit(tag('A1'));
  expect(result.accepted).toBe(false);

  const persisted = JSON.parse(storage.raw[DEFAULT_STORAGE_KEY]);
  expect(persisted.version).toBe(CACHE_VERSION);
  expect(persisted.entries.A1.tag.serialNumber).toBeUndefined();
});

test('reads legacy v1 ledgers stored as card-number maps', async () => {
  const storage = new MemoryStorage();
  storage._map.set(DEFAULT_STORAGE_KEY, JSON.stringify({A1: 'a1', B2: 'b2'}));

  const cache = new TagEventCache({storage});
  await cache.ready();

  expect(cache.getAllEntries()).toHaveLength(2);
  expect(cache.has('A1')).toBe(true);
});

test('new card type and serial number fields stay attached to the entry', async () => {
  const storage = new MemoryStorage();
  const cache = new TagEventCache({storage});
  await cache.ready();

  await cache.admit(
    tag('A1', {cardType: 'MifareClassic', serialNumber: 'SN-A1'}),
  );

  const reopened = new TagEventCache({storage});
  await reopened.ready();
  expect(reopened.get('A1').tag).toMatchObject({
    cardType: 'MifareClassic',
    serialNumber: 'SN-A1',
  });
});

test('recovers a half-written ledger from the backup copy', async () => {
  const storage = new MemoryStorage();
  storage._map.set(
    DEFAULT_STORAGE_KEY,
    '{broken json while power was cut mid-write',
  );
  storage._map.set(
    `${DEFAULT_STORAGE_KEY}.bak`,
    JSON.stringify({
      version: CACHE_VERSION,
      entries: {
        A1: {
          key: 'A1',
          tag: {id: 'A1'},
          firstSeen: 1,
          lastSeen: 1,
          count: 1,
        },
      },
    }),
  );

  const cache = new TagEventCache({storage});
  await cache.ready();

  expect(cache.has('A1')).toBe(true);
  const healthy = JSON.parse(storage.raw[DEFAULT_STORAGE_KEY]);
  expect(healthy.version).toBe(CACHE_VERSION);
  expect(healthy.entries.A1).toBeDefined();
});

test('starts from an empty ledger when both copies are corrupted', async () => {
  const storage = new MemoryStorage();
  storage._map.set(DEFAULT_STORAGE_KEY, '{broken');
  storage._map.set(`${DEFAULT_STORAGE_KEY}.bak`, 'also broken');

  const cache = new TagEventCache({storage});
  await cache.ready();

  expect(cache.getAllEntries()).toHaveLength(0);
  const result = await cache.admit(tag('A1'));
  expect(result.accepted).toBe(true);
});

test('marks the ledger dirty and retries when storage rejects a write', async () => {
  const storage = new MemoryStorage();
  const cache = new TagEventCache({storage});
  await cache.ready();
  storage._map.clear();

  storage.setItem.mockImplementationOnce(() =>
    Promise.reject(new Error('disk full')),
  );

  await expect(cache.admit(tag('A1'))).rejects.toThrow('disk full');
  expect(cache.has('A1')).toBe(true);
  expect(storage.raw[DEFAULT_STORAGE_KEY]).toBeUndefined();

  await cache.flush();
  const persisted = JSON.parse(storage.raw[DEFAULT_STORAGE_KEY]);
  expect(persisted.entries.A1).toBeDefined();
});

test('after a failed write the card is not admitted again before flush', async () => {
  const storage = new MemoryStorage();
  const cache = new TagEventCache({storage});
  await cache.ready();

  storage.setItem.mockImplementationOnce(() =>
    Promise.reject(new Error('disk full')),
  );
  await expect(cache.admit(tag('A1'))).rejects.toThrow();

  const retry = await cache.admit(tag('A1'));
  expect(retry.accepted).toBe(false);
  expect(cache.get('A1').count).toBe(2);
});

test('a card admitted while storage was down stays blocked after reopen once flushed', async () => {
  const storage = new MemoryStorage();
  const cache = new TagEventCache({storage});
  await cache.ready();

  storage.setItem.mockImplementationOnce(() =>
    Promise.reject(new Error('disk full')),
  );
  await expect(cache.admit(tag('A1'))).rejects.toThrow();

  storage.setItem.mockImplementationOnce(() =>
    Promise.reject(new Error('still full')),
  );
  await expect(cache.flush()).rejects.toThrow('still full');

  await cache.flush();

  const reopened = new TagEventCache({storage});
  await reopened.ready();
  expect(reopened.has('A1')).toBe(true);
});

test('concurrent admits of the same card only persist one entry', async () => {
  const storage = new MemoryStorage();
  const cache = new TagEventCache({storage});
  await cache.ready();

  const results = await Promise.all([
    cache.admit(tag('A1')),
    cache.admit(tag('A1')),
    cache.admit(tag('A1')),
  ]);

  expect(results.filter((result) => result.accepted)).toHaveLength(1);
  expect(cache.getAllEntries()).toHaveLength(1);
});

test('remove and clear rewrite the persisted ledger', async () => {
  const storage = new MemoryStorage();
  const cache = new TagEventCache({storage});
  await cache.ready();

  await cache.admit(tag('A1'));
  await cache.admit(tag('B2'));
  await cache.remove('A1');

  expect(cache.has('A1')).toBe(false);
  let persisted = JSON.parse(storage.raw[DEFAULT_STORAGE_KEY]);
  expect(persisted.entries.A1).toBeUndefined();

  await cache.clear();
  persisted = JSON.parse(storage.raw[DEFAULT_STORAGE_KEY]);
  expect(persisted.entries).toEqual({});
});

test('prunes the oldest entries beyond maxEntries', async () => {
  let clock = 1000;
  const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
    clock += 100;
    return clock;
  });

  try {
    const cache = new TagEventCache({maxEntries: 2});
    await cache.ready();

    await cache.admit(tag('A1'));
    await cache.admit(tag('B2'));
    await cache.admit(tag('C3'));

    expect(cache.has('A1')).toBe(false);
    expect(cache.has('B2')).toBe(true);
    expect(cache.has('C3')).toBe(true);
  } finally {
    nowSpy.mockRestore();
  }
});

test('expires entries older than maxAgeMs', async () => {
  const nowSpy = jest
    .spyOn(Date, 'now')
    .mockReturnValueOnce(1000)
    .mockReturnValueOnce(1000)
    .mockReturnValue(2000);

  try {
    const cache = new TagEventCache({maxAgeMs: 500});
    await cache.ready();

    await cache.admit(tag('A1'));

    const result = await cache.admit(tag('A1'));
    expect(result.accepted).toBe(true);
    expect(cache.getAllEntries()).toHaveLength(1);
  } finally {
    nowSpy.mockRestore();
  }
});

test('works without storage as an in-memory ledger', async () => {
  const cache = new TagEventCache();
  await cache.ready();

  const first = await cache.admit(tag('A1'));
  const second = await cache.admit(tag('A1'));

  expect(first.accepted).toBe(true);
  expect(second.accepted).toBe(false);
  await expect(cache.flush()).resolves.toBeUndefined();
});
