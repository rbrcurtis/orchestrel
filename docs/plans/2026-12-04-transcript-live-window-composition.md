# Transcript: live-window composition, cache authority, and client store cleanup

**Goal:** stop the client from losing the newest transcript rows and from holding card data the server has already superseded, and remove the accumulated scaffolding around both in the session, card, and persistence layers.

**Architecture:** The transcript is one ordered list built from two sources with an explicit authority rule. A confirmed history page is authoritative for the records it contains. The live replica owns only records the history page does not contain. A cached replica never suppresses a page fetch and never outlives the session it was captured from. The card store accepts a payload only when it is not older than what it holds.

**Tech Stack:** TypeScript strict, MobX 6, Vitest, fake-indexeddb, existing `WsClient` / socket.io stack.

**Style constraints (binding for every task):**
- `coding-style` skill rules apply. No `//` or `/* */` comments in any file touched; keep only public-API JSDoc. Rationale goes in the commit message.
- No parameters whose only second caller is a test. Tests reach state through `vi.mock`, `vi.useFakeTimers`, fake-indexeddb, or module mocks.
- No compat shims and no dual paths. Old shapes are deleted in the same task that replaces them.
- No new dependency.

**Baseline on HEAD `ae8d7e4`:** `NODE_ENV=test npx vitest run app` → 369 passed, 1 failed (`app/components/SessionView.test.tsx:235`, card description as first user message). That failure predates this work and is not part of it.

## Reproduced defects this plan fixes

1. **Newest rows dropped by the live/history cut.** `app/lib/transcript-display.ts:22` slices history at the first record whose entry appears in the live baseline and discards everything after it. When the live window lags the file (always, because `SessionStore.writeLiveCache` refuses to write once the session is inactive) the tail between the live cursor and the file end disappears. Reproduced: fresh open `['one','two','three (newest)','two']`, then one older-page load `['zero','one','two']`.
2. **A cached replica suppresses the confirmed page.** `app/stores/session-store.ts:847` paints and returns whenever a replica exists, and `:888` skips the cached page ingest when the replica was restored, so a card whose node no longer holds the session never receives the newest page and nothing retries.
3. **Any sdk message discards an in-flight page on a finished card.** `:567` bumps `messageVersions` for every message including `turn_complete`/`system`/`error`; `historyStale` (`:405`) then rejects the page at `:364` and `:888`. Reproduced: finished card + `turn_complete` during the page request → transcript `[]` instead of `['one']`.
4. **Persisted card blob can overwrite a fresher sync.** `app/lib/store-persist.ts:10` decides `hasLiveData` before the IndexedDB read resolves, so a sync that lands first is overwritten by the blob. Reproduced: sync `done`, blob `running`, store ends `running`.
5. **Stale page/search payloads revert newer cards.** `app/stores/card-store.ts:96` `Object.assign`s any payload, so `loadPage`/`search` (`:186`, `:199`) can revert a live update, including its column, which also re-fires the session unsubscribe/resubscribe hook.

## Composition rule (the contract every task preserves)

- A confirmed history page owns its records; the live replica owns only records the page does not carry.
- If the confirmed history extends past the live window's newest record, the live window is behind and is not rendered at all; the page alone is displayed and the replica resumes by cursor.
- If the live window covers the tail, history records whose id the live window renders are dropped, and the live records are appended in live order.
- Record identity is `${entryId}:${part}` for baseline entries and the overlay `lifecycleId` for overlay entries. No matching by text, timestamp, array position, or object identity.

## Files

- `app/lib/transcript-display.ts` — composition functions, exported, the only place the rule lives.
- `app/stores/session-store.ts` — load lifecycle, replica authority, live cache.
- `app/lib/transcript-cache.ts` — cache read/write, scope key.
- `app/lib/store-persist.ts` — hydration race.
- `app/stores/card-store.ts` — payload freshness.
- `app/lib/ws-client.ts` + `app/stores/root-store.ts` — `getWsClient()` singleton replaces `setWs` injection.
- `app/lib/live-window.ts` (new) — live record identity + coverage, used by both display and store.
- `app/components/LazyTranscript.tsx` — render-window logic only; no data authority.
- Tests: `app/lib/transcript-display.test.ts`, `app/stores/session-store.test.ts`, `app/lib/store-persist.test.ts`, `app/stores/card-store.test.ts`, `app/lib/transcript-cache.test.ts`, plus the five store test files for the `getWsClient` change.

## Task 1 — Freeze the composition contract in `app/lib/transcript-display.ts`

1. Create `app/lib/live-window.ts` exporting `liveRecordIds(state: TranscriptState): Set<string>` (baseline `${entryId}:${part}` plus overlay `lifecycleId`) and `liveWindowIsBehind(history: HistoryMessage[], live: TranscriptState | undefined): boolean` (true when the history's last record is not covered by the live window while some record is).
2. Rename `historyBeforeLive` to `historyOutsideLiveWindow`, returning history unchanged when there is no live window, `[]`-cutting only the records the live window renders when it owns the tail, and returning the full history when `liveWindowIsBehind` is true.
3. Rename `renderTranscriptHistory` to `renderHistoryWindow` and `appendTranscriptLive` to `appendLiveWindow`. Keep both returning/using plain row counts.
4. Delete every comment in the file.
5. Tests in `app/lib/transcript-display.test.ts` (numbered cases):
   1. live window covering the newest entries: overlapping records dropped, live order preserved.
   2. live window lagging (baseline covers entry 2, history has entry 1..3): history returned whole, entry 3 present.
   3. live window with an overlay only: history untouched.
   4. history shorter than the live window: no history rows lost.
   5. `appendLiveWindow` flushes the pending turn only when the overlay is empty.
6. Verify: `NODE_ENV=test npx vitest run app/lib/transcript-display.test.ts`.

## Task 2 — Make the confirmed page authoritative in `app/stores/session-store.ts`

1. Delete the early return at `:847`. A card with a replica paints the replica **and** continues to the paged load when it has a session id; the replica no longer short-circuits the fetch.
2. Delete `!liveApplied` from the cached-page ingest condition at `:888`. A restored replica and a cached page are ingested together through the composition rule.
3. Add `confirmWindow(cardId, page)` (verb+noun) that records `historyPages` and renders through `renderHistoryWindow`/`appendLiveWindow`; `doLoadHistory` calls it once, with no branches that skip the render.
4. When a page arrives whose newest record is newer than the replica's newest record, drop the replica (`this.replicas.delete(cardId)`) and let `loadLive` re-establish it by cursor; do not keep a stale replica to paint later.
5. Replace `historyRows` + `accumulator.trimTo(historyRows)` with `historyRowCount` recomputed from the filtered history at render time, and re-render history (not trim) when `liveWindowIsBehind` or the live coverage changed since the last render. Store the last coverage in `liveCoverageKey` (`${streamId}:${sequence}` of the boundary) so an unchanged key still takes the cheap path.
6. Delete `historyMessages`; every reader uses `historyPages.get(cardId)?.records`.
7. Delete the `liveLoading` array-buffer special case in favour of one `liveBuffers` buffer plus a `liveRequestInFlight` boolean; events arriving during a request go to the same buffer and are drained after the reply.
8. Delete comments and the now-unused counters (`cacheStats.pageRead`, `pageMiss`, `liveFound`, `paints` if unreferenced by `memory-sampler`); update `diagStats` to the surviving fields.
9. Tests in `app/stores/session-store.test.ts` (numbered cases):
   1. cached replica behind the confirmed page: the newest page record is displayed (the defect-1 repro, asserting the full row list).
   2. cached replica + confirmed page: no duplicated row for the overlapping entry.
   3. session not resident (`snapshot: null`) with a cached replica: the confirmed page still renders and `loadLive` re-requests by cursor.
   4. `loadOlderHistory` after a live snapshot landed: newest record retained (defect-1 scroll-back repro).
   5. `turn_complete` during a finished card's page request: the page is displayed (defect-3 repro).
   6. `system`/`error`/`result` messages arriving during a page request on a finished card: page displayed.
   7. live repaint after a newer page: no gap and no duplicate between history and live rows.
   8. reconnect with a replica: replay-by-cursor path unchanged (existing case, kept).
10. Verify: `NODE_ENV=test npx vitest run app/stores/session-store.test.ts`.

## Task 3 — Cache authority and the live-cache tail

1. `writeLiveCache` writes on the active→terminal edge as well: remove the `session.active` gate and instead skip only when the replica has no cursor. Keep the 5 s throttle for streamed writes.
2. Key the live entry's revision by `streamId:sequence` (unchanged) and record `sessionId` inside the stored value, so a replica captured for a different session is discarded on read rather than trusted.
3. `readTranscriptPage` returns `undefined` for a record whose stored `sessionId` does not match the scope.
4. Delete the `live`-entry `state` deep clone when writing if the caller already owns it; single copy.
5. Tests in `app/stores/session-store.test.ts` + `app/lib/transcript-cache.test.ts`:
   1. terminal status writes the final replica once.
   2. a live entry stored for session A is not returned for scope session B.
   3. throttled streamed writes still coalesce (fake timers, no private-map writes).
   4. a page whose `bytes` exceeds the budget is rejected (existing case, kept).

## Task 4 — Board hydration race (`app/lib/store-persist.ts`)

1. Replace the captured `hasLiveData` with a check made when the read resolves: `if (store.serialize().length > 0) return;`.
2. Delete the `set(key, [])` empty write: skip the `set` when the serialized payload is empty, so a cold start cannot erase the blob.
3. Tests in `app/lib/store-persist.test.ts`:
   1. cached data hydrated when the store is still empty at resolve time.
   2. a sync that lands during the read wins; the blob is not applied (defect-4 repro).
   3. no write happens while the store is empty.
   4. a store populated before `persistStore` is never overwritten (existing case, kept).

## Task 5 — Card payload freshness (`app/stores/card-store.ts`)

1. `upsertCard` returns early when `card.updatedAt < existing.updatedAt`, except when the column field differs and the incoming payload is from the board sync or a live `card:updated`; freshness is decided by `updatedAt` alone, so make the server payload the only source of `updatedAt`.
2. `loadPage` and `search` route through the same `upsertCard`, so a stale page cannot revert a card or trigger `_onCardChange`.
3. Delete comments; rename `upsertCard` to `mergeCard` and `handleUpdated` to `applyCardUpdate`.
4. Tests in `app/stores/card-store.test.ts`:
   1. an older page payload does not revert title, column, or `updatedAt`.
   2. an older page payload does not fire the card-change hook.
   3. a newer payload applies and fires the hook only on a column change.
   4. equal `updatedAt` is applied (idempotent).

## Task 6 — Remove the injected `WsClient` seam

1. `app/lib/ws-client.ts` exports `getWsClient(): WsClient`, creating it lazily into `globalThis.__wsClient` (same constraint as `__rootStore`: esbuild inlines modules on rebundle) with the existing handler wiring taken from the root store's callbacks. Handler registration moves with it, so no store keeps a `setWs`/`_ws`/`ws()` triple.
2. `RootStore` calls `getWsClient()` and passes the same handler set; `subscribe`, `onReconnect`, `dispose` unchanged.
3. Delete `setWs`, `_ws`, `ws()` from `session-store.ts`, `card-store.ts`, `project-store.ts`, `provider-config-store.ts`; `config-store.ts` has none.
4. Tests: replace every `store.setWs({ emit } as unknown as WsClient)` with `vi.mock('~/lib/ws-client')` returning a stub whose `emit` is a `vi.fn()`; each test file sets `getWsClient()` to return its stub in `beforeEach`. No private-map or cast access remains in tests except where the state is genuinely observable.
5. Verify: `NODE_ENV=test npx vitest run app` and `bun run typecheck`.

## Task 7 — Client store shape

1. Collapse the load state: `loadingCards` + `runningLoads` + `pendingLoads` become one `cardLoads = observable.map<number, { sessionId: string | null; force: boolean }>()` for in-flight loads and one `queuedLoads` for repeats; `trackDataRequest`/`dataRequests`/`REQUEST_GUARD_MS` stay as the single pending-request mechanism and the guard reports through `diagStats`.
2. Delete comments in `session-store.ts`, `transcript-cache.ts`, `card-store.ts`, `store-persist.ts`, `LazyTranscript.tsx`; keep public-API JSDoc on exported functions only.
3. Rename to verb+noun where the name states nothing: `paintLive`→`repaintLiveWindow`, `maybeCacheLive`→`cacheLiveReplicaThrottled`, `applyLiveBuffer`→`drainLiveBuffer`, `applyEnvelopes`→`applyTranscriptEnvelopes`, `setCacheScope`→`assignCacheScope`, `evictSession`→`releaseCard`, `unsubscribe`→`dropCardStream`, `hasOlderHistory`/`hasNewerHistory`→`canPageOlder`/`canPageNewer`.
4. Delete `cacheStats` fields that duplicate each other (`pageRead`/`pageHit`/`pageMiss` → `pageHits`, `pageMisses`); update `memory-sampler.ts` reads.
5. Remove the legacy accumulator branch in `ingestSdkMessage`: `transcript_event` is the only display path, so the `stream_event`/`assistant`/`user`/`result`/`system`/`error` handling below it is deleted along with `MessageAccumulator.handleMessage` if nothing else calls it. Verify by grep before deleting.
6. Verify: `NODE_ENV=test npx vitest run app`, `bun run typecheck`, `bun run lint`.

## Task 8 — LazyTranscript render window

1. Delete comments; rename `visibleCount`→`renderedRows`, `prependAnchorRef`→`prependAnchor`, `tailGrowthRef`→`grewAtTail`.
2. Replace the `headSignature` heuristic with the explicit `grewAtTail` set by the store: pass `windowChanged: 'head' | 'tail' | 'replace'` from `SessionView` (derived from `historyMessages`' first record id and length) so the component stops inferring data provenance from content.
3. Keep the existing pin/anchor behaviour otherwise; no new optional props with test-only callers.
4. Tests in `app/components/LazyTranscript.test.tsx`:
   1. head prepend keeps the reading position (existing case, kept).
   2. tail growth pins to bottom only when the reader is at bottom (existing case, kept).
   3. replace resets the render window and pins once.
5. Verify: `NODE_ENV=test npx vitest run app/components` .

## Task 9 — Verification gate

1. `bun run typecheck`.
2. `bun run lint`.
3. `NODE_ENV=test npx vitest run app` → 0 failures except the pre-existing `SessionView.test.tsx:235` case; if that case now passes, note it and delete it from the baseline list.
4. `grep -rn "setWs\|_ws\b\|historyMessages\|historyBeforeLive\|trimTo(" app src --include=*.ts --include=*.tsx` returns nothing.
5. `grep -rn "// \|/\* " app/stores app/lib app/components/LazyTranscript.tsx` returns nothing outside JSDoc.
6. Report: files changed, test counts before/after, and the surviving `diagStats` fields. Do not restart `orchestrel.service` or `orcd.service`; deploying is a separate instruction.

## Out of scope

- No server, orcd, or schema change. The backend payloads were correct in every reproduction.
- No rework of the replay window size or the snapshot payload budget.
- No change to `card:updated` room routing, the notification path, or `MessageAccumulator`'s persisted-history mapping beyond task 7.5.
- No new cache backend; IndexedDB layout stays.
