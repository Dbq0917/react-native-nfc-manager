'use strict';
import {Platform} from 'react-native';
import {
  NativeNfcManager,
  NfcManagerEmitter,
  callNative,
} from './NativeNfcManager';
import {NdefHandler, NdefStatus} from './NfcTech/NdefHandler';
import {NfcAHandler} from './NfcTech/NfcAHandler';
import {NfcVHandler} from './NfcTech/NfcVHandler';
import {IsoDepHandler} from './NfcTech/IsoDepHandler';
import {
  handleNativeException,
  buildNfcExceptionIOS,
  UserCancel,
} from './NfcError';
import {
  NfcTagStore,
  StoredTag,
  TagStorageAdapter,
  TagStoreOptions,
  getTagIdentity,
} from './NfcTagStore';

const NfcEvents = {
  DiscoverTag: 'NfcManagerDiscoverTag',
  DiscoverBackgroundTag: 'NfcManagerDiscoverBackgroundTag',
  SessionClosed: 'NfcManagerSessionClosed',
  StateChanged: 'NfcManagerStateChanged',
} as const;

const NfcTech = {
  Ndef: 'Ndef',
  NfcA: 'NfcA',
  NfcB: 'NfcB',
  NfcF: 'NfcF',
  NfcV: 'NfcV',
  IsoDep: 'IsoDep',
  MifareClassic: 'MifareClassic',
  MifareUltralight: 'MifareUltralight',
  MifareIOS: 'mifare',
  Iso15693IOS: 'iso15693',
  FelicaIOS: 'felica',
  NdefFormatable: 'NdefFormatable',
} as const;

const DEFAULT_REGISTER_TAG_EVENT_OPTIONS = {
  alertMessage: 'Please tap NFC tags',
  invalidateAfterFirstRead: false,
  isReaderModeEnabled: false,
  readerModeFlags: 0,
  readerModeDelay: 250,
} as const;

type NfcEventName = (typeof NfcEvents)[keyof typeof NfcEvents];
type RegisterTagEventOptions = Partial<typeof DEFAULT_REGISTER_TAG_EVENT_OPTIONS>;
type WriteNdefOptions = {reconnectAfterWrite?: boolean};
export type GetTagOptions = {
  readNdef?: boolean;
  fallbackToCached?: boolean;
  allowCached?: boolean;
};
type ClientEventCallback = ((payload: unknown) => void) | null;
type ClientEventListener = (payload: unknown) => void;
type ClientListenerSet = Set<ClientEventListener>;
type NativeSubscriptionMap = Partial<Record<NfcEventName, {remove: () => void}>>;
type ClientListenerMap = Partial<Record<NfcEventName, ClientListenerSet>>;
type AsyncMethod = (...args: unknown[]) => Promise<unknown>;

const DEFAULT_TAG_DEDUPE_WINDOW_MS = 1000;

function NotImpl() {
  throw new Error('not implemented');
}

async function DoNothing(..._args: unknown[]) {
  // allow derived class to not implment it
}

class NfcManagerBase {
  _subscriptions: NativeSubscriptionMap;
  _clientListeners: ClientListenerMap;
  _recentTags: Map<string, number>;
  _recentBackgroundTags: Map<string, number>;
  _tagDedupeWindowMs: number;
  _tagStore: NfcTagStore;
  _startPromise: Promise<unknown> | null;
  _tagRegistrationCount: number;
  _tagRegistrationActive: boolean;
  _tagRegistrationStarting: Promise<void> | null;
  _tagRegistrationOptions: RegisterTagEventOptions | null;
  _ndefHandler: NdefHandler | null;
  _nfcAHandler: NfcAHandler | null;
  _nfcVHandler: NfcVHandler | null;
  _isoDepHandler: IsoDepHandler | null;

  constructor() {
    this._subscriptions = {};
    this._clientListeners = {};
    this._recentTags = new Map();
    this._recentBackgroundTags = new Map();
    this._tagDedupeWindowMs = DEFAULT_TAG_DEDUPE_WINDOW_MS;
    this._tagStore = new NfcTagStore();
    this._startPromise = null;
    this._tagRegistrationCount = 0;
    this._tagRegistrationActive = false;
    this._tagRegistrationStarting = null;
    this._tagRegistrationOptions = null;
    this._ndefHandler = null;
    this._nfcAHandler = null;
    this._nfcVHandler = null;
    this._isoDepHandler = null;
    void this._tagStore.ready();
    this._subscribeNativeEvents();
  }

  async start() {
    if (!this._startPromise) {
      this._startPromise = handleNativeException(callNative('start')).catch(
        (error) => {
          this._startPromise = null;
          throw error;
        },
      );
    }
    return this._startPromise;
  }

  async isSupported(tech = '') {
    return handleNativeException(callNative('isSupported', [tech]));
  }

  async registerTagEvent(options: RegisterTagEventOptions = {}) {
    const optionsWithDefault = {
      ...DEFAULT_REGISTER_TAG_EVENT_OPTIONS,
      ...options,
    };

    this._tagRegistrationCount += 1;
    if (!this._tagRegistrationOptions) {
      this._tagRegistrationOptions = optionsWithDefault;
    }

    if (this._tagRegistrationActive) {
      return;
    }

    if (!this._tagRegistrationStarting) {
      this._tagRegistrationStarting = this._registerNativeTagEvent(
        this._tagRegistrationOptions,
      );
    }

    try {
      await this._tagRegistrationStarting;
    } catch (error) {
      this._resetTagRegistration();
      throw error;
    }
  }

  async unregisterTagEvent() {
    if (this._tagRegistrationCount > 0) {
      this._tagRegistrationCount -= 1;
    }

    if (this._tagRegistrationCount > 0) {
      return;
    }

    if (this._tagRegistrationStarting) {
      try {
        await this._tagRegistrationStarting;
      } catch (_error) {
        return;
      }
    }

    // A new page may have joined while the previous native session was
    // starting. In that case the last page did not actually leave.
    if (this._tagRegistrationCount > 0 || !this._tagRegistrationActive) {
      return;
    }

    this._tagRegistrationActive = false;
    this._tagRegistrationOptions = null;
    return handleNativeException(callNative('unregisterTagEvent'));
  }

  async getTag(options: GetTagOptions = {}) {
    try {
      const tag = await handleNativeException(
        callNative('getTag', [options.readNdef ?? true]),
      );
      if (tag) {
        void this._tagStore.remember(tag);
      }
      return tag;
    } catch (error) {
      if (options.fallbackToCached || options.allowCached) {
        await this._tagStore.ready();
        const cached = this._tagStore.toTag(this._tagStore.getLatest());
        if (cached) {
          return cached;
        }
      }
      throw error;
    }
  }

  setEventListener(name: NfcEventName, callback: ClientEventCallback) {
    const allNfcEvents = Object.keys(NfcEvents).map(
      (k) => NfcEvents[k as keyof typeof NfcEvents],
    );
    if (allNfcEvents.indexOf(name) === -1) {
      throw new Error('no such event');
    }

    if (callback === null || callback === undefined) {
      this._clientListeners[name] = new Set();
      return undefined;
    }

    let listeners = this._clientListeners[name];
    if (!listeners) {
      listeners = new Set();
      this._clientListeners[name] = listeners;
    }
    listeners.add(callback);

    return () => {
      const current = this._clientListeners[name];
      if (!current) {
        return;
      }
      current.delete(callback);
    };
  }

  removeEventListener(name: NfcEventName, callback: ClientEventCallback) {
    if (callback === null || callback === undefined) {
      this._clientListeners[name] = new Set();
      return;
    }
    const listeners = this._clientListeners[name];
    if (listeners) {
      listeners.delete(callback);
    }
  }

  clearEventListeners(name?: NfcEventName) {
    if (name) {
      this._clientListeners[name] = new Set();
    } else {
      this._clientListeners = {};
    }
  }

  requestTechnology: AsyncMethod = async (..._args: unknown[]) => NotImpl();

  restartTechnologyRequestIOS: AsyncMethod = async (..._args: unknown[]) => NotImpl();

  cancelTechnologyRequest: AsyncMethod = async (..._args: unknown[]) => NotImpl();

  getBackgroundTag: AsyncMethod = async (..._args: unknown[]) => NotImpl();

  clearBackgroundTag: AsyncMethod = async (..._args: unknown[]) => NotImpl();

  setAlertMessage: AsyncMethod = DoNothing;

  getTimeout: AsyncMethod = DoNothing;

  async writeNdefMessage(bytes: number[], options: WriteNdefOptions = {}) {
    return this.ndefHandler.writeNdefMessage(bytes, options);
  }

  async getNdefMessage() {
    const tag = await this.ndefHandler.getNdefMessage();
    if (tag) {
      void this._tagStore.remember(tag);
    }
    return tag;
  }

  get ndefHandler() {
    if (!this._ndefHandler) {
      this._ndefHandler = new NdefHandler();
    }
    return this._ndefHandler;
  }

  get nfcAHandler() {
    if (!this._nfcAHandler) {
      this._nfcAHandler = new NfcAHandler();
    }
    return this._nfcAHandler;
  }

  get nfcVHandler() {
    if (!this._nfcVHandler) {
      this._nfcVHandler = new NfcVHandler();
    }
    return this._nfcVHandler;
  }

  get isoDepHandler() {
    if (!this._isoDepHandler) {
      this._isoDepHandler = new IsoDepHandler();
    }
    return this._isoDepHandler;
  }

  get MIFARE_BLOCK_SIZE() {
    return NativeNfcManager.MIFARE_BLOCK_SIZE as unknown as number;
  }
  get MIFARE_ULTRALIGHT_PAGE_SIZE() {
    return NativeNfcManager.MIFARE_ULTRALIGHT_PAGE_SIZE as unknown as number;
  }
  get MIFARE_ULTRALIGHT_TYPE() {
    return NativeNfcManager.MIFARE_ULTRALIGHT_TYPE as unknown as number;
  }
  get MIFARE_ULTRALIGHT_TYPE_C() {
    return NativeNfcManager.MIFARE_ULTRALIGHT_TYPE_C as unknown as number;
  }
  get MIFARE_ULTRALIGHT_TYPE_UNKNOWN() {
    return NativeNfcManager.MIFARE_ULTRALIGHT_TYPE_UNKNOWN as unknown as number;
  }

  _onDiscoverTag = (tag: unknown) => {
    if (this._shouldDeliverTag(tag, this._recentTags)) {
      void this._tagStore.remember(tag);
      this._emit(NfcEvents.DiscoverTag, tag);
    }
  };

  _onDiscoverBackgroundTag = (tag: unknown) => {
    if (this._shouldDeliverTag(tag, this._recentBackgroundTags)) {
      void this._tagStore.remember(tag);
      this._emit(NfcEvents.DiscoverBackgroundTag, tag);
    }
  };

  _onSessionClosedIOS = (resp: {error: string}) => {
    this._resetTagRegistration();
    const error = buildNfcExceptionIOS(resp.error);
    this._emit(
      NfcEvents.SessionClosed,
      error instanceof UserCancel ? null : error,
    );
  };

  _onStateChangedAndroid = (state: unknown) => {
    this._emit(NfcEvents.StateChanged, state);
  };

  _registerNativeTagEvent = async (
    options: RegisterTagEventOptions,
  ): Promise<void> => {
    try {
      await handleNativeException(
        callNative('registerTagEvent', [
          {
            ...DEFAULT_REGISTER_TAG_EVENT_OPTIONS,
            ...options,
          },
        ]),
      );
      this._tagRegistrationActive = true;
    } finally {
      this._tagRegistrationStarting = null;
    }
  };

  _resetTagRegistration() {
    this._tagRegistrationCount = 0;
    this._tagRegistrationActive = false;
    this._tagRegistrationStarting = null;
    this._tagRegistrationOptions = null;
  }

  _shouldDeliverTag(tag: unknown, recentTags: Map<string, number>) {
    const identity = getTagIdentity(tag);
    if (!identity) {
      return true;
    }

    const now = Date.now();
    const lastSeenAt = recentTags.get(identity);
    if (
      lastSeenAt !== undefined &&
      now - lastSeenAt <= this._tagDedupeWindowMs
    ) {
      return false;
    }

    recentTags.set(identity, now);

    if (recentTags.size > 1000) {
      for (const [key, seenAt] of recentTags) {
        if (now - seenAt > this._tagDedupeWindowMs) {
          recentTags.delete(key);
        }
      }
    }
    return true;
  }

  _emit(name: NfcEventName, payload: unknown) {
    const listeners = this._clientListeners[name];
    if (!listeners || listeners.size === 0) {
      return;
    }

    for (const listener of Array.from(listeners)) {
      // A listener may unsubscribe itself or another page during dispatch.
      if (!listeners.has(listener)) {
        continue;
      }
      try {
        listener(payload);
      } catch (error) {
        // One page must not prevent other mounted pages from receiving the tag.
        console.warn('[react-native-nfc-manager] event listener failed', error);
      }
    }
  }

  get tagStore() {
    return this._tagStore;
  }

  ready() {
    return this._tagStore.ready();
  }

  setTagDedupeWindow(ms: number) {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
      this._tagDedupeWindowMs = ms;
    }
  }

  configureTagStore(options: TagStoreOptions | TagStorageAdapter) {
    const storeOptions: TagStoreOptions =
      options && 'getItem' in options
        ? {storage: options as TagStorageAdapter}
        : (options as TagStoreOptions);
    this._tagStore = new NfcTagStore(storeOptions);
    return this._tagStore.ready();
  }

  setTagStorage(storage: TagStorageAdapter) {
    return this.configureTagStore({storage});
  }

  async getKnownTags(): Promise<StoredTag[]> {
    await this._tagStore.ready();
    return this._tagStore.getTags();
  }

  getStoredTags() {
    return this.getKnownTags();
  }

  getCachedTags() {
    return this.getKnownTags();
  }

  getTagHistory() {
    return this.getKnownTags();
  }

  getTags() {
    return this.getKnownTags();
  }

  getAllTags() {
    return this.getKnownTags();
  }

  listTags() {
    return this.getKnownTags();
  }

  async getKnownTag(identity: unknown): Promise<StoredTag | null> {
    await this._tagStore.ready();
    return this._tagStore.getTag(identity);
  }

  getStoredTag(identity: unknown) {
    return this.getKnownTag(identity);
  }

  getCachedTag(identity: unknown) {
    return this.getKnownTag(identity);
  }

  async getLastTag(): Promise<StoredTag | null> {
    await this._tagStore.ready();
    return this._tagStore.getLatest();
  }

  getLatestTag() {
    return this.getLastTag();
  }

  async removeKnownTag(identity: unknown): Promise<boolean> {
    await this._tagStore.ready();
    const stored = this._tagStore.getTag(identity);
    const key = stored ? stored.key : null;
    const removed = await this._tagStore.remove(identity);
    if (removed) {
      this._forgetRecentIdentity(identity, key);
    }
    return removed;
  }

  removeStoredTag(identity: unknown) {
    return this.removeKnownTag(identity);
  }

  removeTag(identity: unknown) {
    return this.removeKnownTag(identity);
  }

  deleteTag(identity: unknown) {
    return this.removeKnownTag(identity);
  }

  deleteKnownTag(identity: unknown) {
    return this.removeKnownTag(identity);
  }

  forgetTag(identity: unknown) {
    return this.removeKnownTag(identity);
  }

  async clearKnownTags(): Promise<void> {
    await this._tagStore.clear();
    this._recentTags.clear();
    this._recentBackgroundTags.clear();
  }

  clearStoredTags() {
    return this.clearKnownTags();
  }

  clearTagHistory() {
    return this.clearKnownTags();
  }

  clearTags() {
    return this.clearKnownTags();
  }

  _forgetRecentIdentity(identity: unknown, knownKey: string | null = null) {
    const keys: string[] = [];
    if (typeof identity === 'string') {
      keys.push(identity);
    }
    if (knownKey) {
      keys.push(knownKey);
    }
    for (const key of keys) {
      this._recentTags.delete(key);
      this._recentBackgroundTags.delete(key);
    }
  }

  _subscribeNativeEvents = () => {
    this._subscriptions = {};
    this._subscriptions[NfcEvents.DiscoverTag] = NfcManagerEmitter.addListener(
      NfcEvents.DiscoverTag,
      this._onDiscoverTag,
    );

    this._subscriptions[NfcEvents.DiscoverBackgroundTag] = NfcManagerEmitter.addListener(
      NfcEvents.DiscoverBackgroundTag,
      this._onDiscoverBackgroundTag,
    );

    this._subscriptions[NfcEvents.SessionClosed] =
      NfcManagerEmitter.addListener(
        NfcEvents.SessionClosed,
        this._onSessionClosedIOS,
      );

    if (Platform.OS === 'android') {
      this._subscriptions[
        NfcEvents.StateChanged
      ] = NfcManagerEmitter.addListener(
        NfcEvents.StateChanged,
        this._onStateChangedAndroid,
      );
    }
  };
}

export {
  NfcTech,
  NfcEvents,
  NfcManagerBase,
  NdefStatus,
  DEFAULT_REGISTER_TAG_EVENT_OPTIONS,
};
