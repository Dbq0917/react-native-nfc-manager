# Tag event cache (card-number ledger)

A tag held against the reader keeps emitting `DiscoverTag` events: while the
card stays on the antenna, when the attendance screen is re-mounted, or when
two windows scan the same card at once. The tag event cache collapses those
events into one ledger keyed by the card number, so each card is admitted only
once.

## Guarantees

- One card number produces one entry, no matter how many events arrive.
- The ledger persists through app restarts when a storage adapter is given.
- All windows share one ledger per `storageKey` via an in-process singleton.
- Legacy ledgers that only stored card numbers (v1) are migrated on load.
- A half-written ledger is recovered from the `.bak` backup copy.
- A failed write keeps the entry in memory (duplicates stay blocked) and
  `flushTagEventCache()` retries the write later.

## Setup with AsyncStorage

```javascript
import AsyncStorage from '@react-native-async-storage/async-storage';
import NfcManager, {NfcEvents} from 'react-native-nfc-manager';

await NfcManager.enableTagEventCache({
  storage: AsyncStorage,
  storageKey: 'attendance:night-shift',
  maxEntries: 1000,
});

NfcManager.setEventListener(NfcEvents.DiscoverTag, (tag) => {
  // invoked once per card number until the ledger entry is removed
  recordAttendance(tag);
});
```

The storage adapter only needs `getItem`, `setItem`, and `removeItem`, so any
key-value store with that shape works. Without a storage adapter the cache is
an in-memory ledger for the lifetime of the process.

## Admitting cards directly

For code paths outside the event listener, call `admitTagEvent` and branch on
`accepted`:

```javascript
const result = await NfcManager.admitTagEvent(tag);
if (!result.accepted) {
  return; // same card already in the ledger
}
recordAttendance(result.entry.tag);
```

`extractTagKey` normalizes the card number across hex strings (`'04a2b5'`,
`'0x04A2B5'`), byte arrays (`[4, 0xa2, 0xb5]`), and the `serialNumber`,
`tagId`, and `idm` fields, so old and new tag payloads resolve to the same
key.

## Write failures and retry

A storage rejection does not roll back the in-memory entry: the card stays
blocked, preventing a second admission while the write is pending. Retry once
the store is healthy again:

```javascript
try {
  await NfcManager.admitTagEvent(tag);
} catch (error) {
  // storage is down; the card is still tracked in memory
}

// later, when storage is available again
await NfcManager.flushTagEventCache();
```

## Maintaining the ledger

- `NfcManager.getTagEventCache()` returns the active `TagEventCache`.
- `cache.remove(tagOrKey)` releases a card so it can be admitted again.
- `cache.clear()` empties the ledger and removes the backup copy.
- `maxAgeMs` expires entries that have not been seen within the window;
  `maxEntries` caps the ledger size and drops the oldest entries first.
- `NfcManager.disableTagEventCache()` detaches the cache from the event
  pipeline; the persisted ledger is untouched.

## Storage layout

The cache writes two keys: the ledger at the configured `storageKey` and a
mirror at `${storageKey}.bak`. Each write updates the backup first and then
the primary, so a crash mid-write always leaves at least one parseable copy.
The payload is versioned (`version: 2`); unversioned or v1 payloads are
migrated transparently on the next load.
