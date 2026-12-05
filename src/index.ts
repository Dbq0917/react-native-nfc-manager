import {Platform} from 'react-native';
const Ndef = require('../ndef-lib');
import {NfcEvents, NfcTech, NdefStatus} from './NfcManager';
import {NfcAdapter, NfcManagerAndroid} from './NfcManagerAndroid';
import {
  Nfc15693RequestFlagIOS,
  Nfc15693ResponseFlagIOS,
  NfcManagerIOS,
} from './NfcManagerIOS';
import * as NfcError from './NfcError';
import {
  NfcTagStore,
  TagStore,
  InMemoryTagStorage,
  createDefaultTagStorage,
  getTagIdentity,
  tagIdentity,
  getTagKey,
  getTagFingerprint,
  DEFAULT_STORAGE_KEY,
} from './NfcTagStore';

const nfcManager = (() => {
  if (Platform.OS === 'ios') {
    return new NfcManagerIOS();
  } else {
    return new NfcManagerAndroid();
  }
})();

// only for backward-capability
const NfcErrorIOS = NfcError.NfcErrorIOS;

export default nfcManager;

export type {GetTagOptions} from './NfcManager';

export {
  NfcTech,
  NfcEvents,
  NfcAdapter,
  Nfc15693RequestFlagIOS,
  Nfc15693ResponseFlagIOS,
  Ndef,
  NdefStatus,
  NfcError,
  NfcErrorIOS,
  NfcTagStore,
  TagStore,
  InMemoryTagStorage,
  createDefaultTagStorage,
  getTagIdentity,
  tagIdentity,
  getTagKey,
  getTagFingerprint,
  DEFAULT_STORAGE_KEY,
};

export type {
  StoredTag,
  TagStorageAdapter,
  TagStoreOptions,
} from './NfcTagStore';
