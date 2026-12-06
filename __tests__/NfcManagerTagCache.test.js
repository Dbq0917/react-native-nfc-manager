'use strict';

jest.mock('../src/NativeNfcManager');

import {Platform} from 'react-native';
import {NfcManagerEmitter} from '../src/NativeNfcManager';
import {TagEventCache} from '../src/TagEventCache';

class MemoryStorage {
  constructor() {
    this._map = new Map();
  }

  getItem(key) {
    return Promise.resolve(this._map.has(key) ? this._map.get(key) : null);
  }

  setItem(key, value) {
    this._map.set(key, value);
    return Promise.resolve();
  }

  removeItem(key) {
    this._map.delete(key);
    return Promise.resolve();
  }
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

describe('NfcManager tag event cache', () => {
  Platform.setOS('android');

  const NfcManagerModule = require('../src/index');
  const NfcManager = NfcManagerModule.default;
  const {NfcEvents} = NfcManagerModule;

  beforeEach(() => {
    TagEventCache.resetSharedInstances();
    NfcManager.disableTagEventCache();
  });

  test('duplicate tag events only reach the listener once', async () => {
    const storage = new MemoryStorage();
    await NfcManager.enableTagEventCache({storage});

    const onTag = jest.fn();
    NfcManager.setEventListener(NfcEvents.DiscoverTag, onTag);

    const tag = {id: 'A1', tech: 'mifare', serialNumber: 'SN-A1'};
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, tag);
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, tag);
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {id: 'a1'});
    await flushMicrotasks();

    expect(onTag).toHaveBeenCalledTimes(1);
    expect(onTag).toHaveBeenCalledWith(tag);

    NfcManager.disableTagEventCache();
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {id: 'A1'});
    await flushMicrotasks();
    expect(onTag).toHaveBeenCalledTimes(2);
  });

  test('the cache ledger survives reopening from storage', async () => {
    const storage = new MemoryStorage();
    await NfcManager.enableTagEventCache({storage});

    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {id: 'A1'});
    await flushMicrotasks();

    const reopened = new TagEventCache({storage});
    await reopened.ready();
    expect(reopened.has('A1')).toBe(true);

    const result = await reopened.admit({id: 'a1'});
    expect(result.accepted).toBe(false);
  });

  test('a storage failure keeps blocking the card and flush retries the write', async () => {
    const storage = new MemoryStorage();
    const originalSetItem = storage.setItem.bind(storage);
    storage.setItem = jest.fn((key, value) => {
      if (key === 'NfcManager:TagEventCache') {
        return Promise.reject(new Error('disk full'));
      }
      return originalSetItem(key, value);
    });

    await NfcManager.enableTagEventCache({storage});
    const onTag = jest.fn();
    NfcManager.setEventListener(NfcEvents.DiscoverTag, onTag);

    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {id: 'A1'});
    await flushMicrotasks();

    expect(onTag).not.toHaveBeenCalled();
    expect(NfcManager.getTagEventCache().has('A1')).toBe(true);

    storage.setItem = jest.fn(originalSetItem);
    await NfcManager.flushTagEventCache();

    expect(storage.setItem).toHaveBeenCalledWith(
      'NfcManager:TagEventCache',
      expect.stringContaining('"A1"'),
    );
  });

  test('admitTagEvent throws when the cache was not enabled', async () => {
    await expect(NfcManager.admitTagEvent({id: 'A1'})).rejects.toThrow(
      'not enabled',
    );
  });
});
