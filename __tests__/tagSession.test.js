jest.mock('../src/NativeNfcManager');

import {NfcManagerEmitter, callNative} from '../src/NativeNfcManager';
import {InMemoryTagStorage, NfcTagStore} from '../src/NfcTagStore';

const NfcManagerModule = require('../src/index');
const manager = NfcManagerModule.default;

describe('shared NFC tag session', () => {
  beforeEach(async () => {
    callNative.mockClear();
    NfcManagerEmitter.addListener.mockClear();
    manager._resetTagRegistration();
    manager.clearEventListeners();
    manager.setTagDedupeWindow(1500);
    await manager.setTagStorage(new InMemoryTagStorage());
  });

  test('broadcasts one discovery to every mounted page', () => {
    const {NfcEvents} = NfcManagerModule;
    const firstPage = jest.fn();
    const secondPage = jest.fn();

    manager.setEventListener(NfcEvents.DiscoverTag, firstPage);
    manager.setEventListener(NfcEvents.DiscoverTag, secondPage);
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {
      id: 'tag-a',
    });

    expect(firstPage).toHaveBeenCalledTimes(1);
    expect(secondPage).toHaveBeenCalledTimes(1);
  });

  test('unsubscribing a page prevents late cards from reaching it', () => {
    const {NfcEvents} = NfcManagerModule;
    const firstPage = jest.fn();
    const secondPage = jest.fn();

    const unsubscribe = manager.setEventListener(
      NfcEvents.DiscoverTag,
      firstPage,
    );
    manager.setEventListener(NfcEvents.DiscoverTag, secondPage);
    unsubscribe();

    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {
      id: 'tag-late',
    });
    expect(firstPage).not.toHaveBeenCalled();
    expect(secondPage).toHaveBeenCalledTimes(1);
  });

  test('suppresses duplicate reads of the same card for a short window', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1000);
    const {NfcEvents} = NfcManagerModule;
    const onTag = jest.fn();

    manager.setEventListener(NfcEvents.DiscoverTag, onTag);
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {
      id: 'same-card',
    });
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {
      id: 'same-card',
    });
    jest.advanceTimersByTime(2000);
    NfcManagerEmitter._testTriggerCallback(NfcEvents.DiscoverTag, {
      id: 'same-card',
    });

    expect(onTag).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  test('starts one native scan for many pages and stops after the last page', async () => {
    await manager.registerTagEvent();
    await manager.registerTagEvent();
    expect(
      callNative.mock.calls.filter(([method]) => method === 'registerTagEvent'),
    ).toHaveLength(1);

    await manager.unregisterTagEvent();
    expect(
      callNative.mock.calls.filter(
        ([method]) => method === 'unregisterTagEvent',
      ),
    ).toHaveLength(0);

    await manager.unregisterTagEvent();
    expect(
      callNative.mock.calls.filter(
        ([method]) => method === 'unregisterTagEvent',
      ),
    ).toHaveLength(1);
  });

  test('allows a new page to start a scan after the native session closes', async () => {
    const {NfcEvents} = NfcManagerModule;

    await manager.registerTagEvent();
    NfcManagerEmitter._testTriggerCallback(NfcEvents.SessionClosed, {
      error: 'NFCError:201',
    });
    await manager.registerTagEvent();

    expect(
      callNative.mock.calls.filter(([method]) => method === 'registerTagEvent'),
    ).toHaveLength(2);
  });

  test('keeps discovered tags across store instances and drops only bad entries', async () => {
    const storage = new InMemoryTagStorage();
    const firstStore = new NfcTagStore({storage, storageKey: 'tags'});
    await firstStore.ready();
    firstStore.remember({id: 'good-card', tech: 'NfcA'});
    await firstStore.flush();

    const raw = JSON.parse(storage.getItem('tags'));
    raw.tags.push({not: 'a tag'});
    raw.tags.push({
      key: 'id:also-good',
      id: 'also-good',
      firstSeenAt: raw.tags[0].lastSeenAt + 1,
      lastSeenAt: raw.tags[0].lastSeenAt + 1,
      seenCount: 1,
    });
    storage.setItem('tags', JSON.stringify(raw));

    const reopened = new NfcTagStore({storage, storageKey: 'tags'});
    await reopened.ready();
    expect(reopened.getTags().map((tag) => tag.id)).toEqual([
      'also-good',
      'good-card',
    ]);

    await reopened.remove('good-card');
    const afterRemoval = new NfcTagStore({storage, storageKey: 'tags'});
    await afterRemoval.ready();
    expect(afterRemoval.getTags().map((tag) => tag.id)).toEqual(['also-good']);
  });
});
