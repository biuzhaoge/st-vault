# HTTP API reference

[简体中文](api.md) · **English**

These endpoints serve the workbench in this repository. Request constraints are defined by [api-schema](../packages/api-schema/src/index.ts) and the HTTP modules. Times are UTC epoch milliseconds and broadcaster IDs are `stripchat:<providerId>`. The UI displays times in the deployment `TZ` returned by `/api/session` as `timeZone`.

Except for health, static resources, and local login/setup entry points, business endpoints require an administrator session. Use `GET /api/keys/current` to read the saved key and `PUT /api/keys/current` with `{name, value}` to add or replace it. Mutations validate Origin and sensitive endpoints disable caching. See [Security and data protection](SECURITY.en.md) for HTTP deployment guidance.

## Sessions and accounts

| Method and path                          | Behavior                                                                                                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/session/claim`                | Bind an unlocked browser session to a new tab and read its session state                                                                                                     |
| `GET /api/session`                       | Administrator authentication and setup stage                                                                                                                                 |
| `POST /api/setup/session`                | Restricted setup authorization; legacy installations must verify the old password                                                                                            |
| `POST /api/setup`                        | Complete setup with `{pin}`, without requiring a site account                                                                                                                |
| `POST /api/login` / `POST /api/logout`   | PIN unlock / revoke current session                                                                                                                                          |
| `GET /api/account-sync`                  | Account metadata and sync status, without credentials                                                                                                                        |
| `PUT /api/account-sync`                  | Import `{cookiesText, origin}`                                                                                                                                               |
| `DELETE /api/account-sync`               | Disconnect and return `{status, draft}` with former `{cookiesText, origin}` or null. The response uses no-store.                                                             |
| `DELETE /api/account-sync/favorites/:id` | Unfollow one broadcaster on the bound account and return `{subject}`. Returns the archived record when footage exists and `null` during or after cleanup of an empty record. |

Tabs send a random UUID in `x-stv-client` on login, setup, claims and protected requests. Native image, HLS and SSE GET requests can carry `stvClient` in the query string and still require the session cookie. `GET /api/session` reads state. A successful takeover sends `session-ended` to the previous tab and subsequent protected calls return 401. Reloads verify the existing owner. A displaced tab can enter its PIN to take over again.

Setup authorization is only for completing the PIN, not account, media or settings access. There are no site-password login, verification-code task or direct following-list import endpoints. Accounts use pasted cookies only. See [http/app.ts](../apps/server/src/http/app.ts).

Account endpoints require an unlocked administrator and return `Cache-Control: no-store, private`. Imports without an origin use the current source, or the default when disconnected. A connected domain is locked; updates for another domain return 409 `account_origin_locked`. Website probes obey the same connection lock. Disconnecting durably applies an empty following list, archives all broadcasters and stops recording; recovery continues after restart and existing recordings remain.

Manual unfollow submits `{binding}` using `unfollowBinding` from the directory response. A request from a directory loaded for a previous account receives 409. The local membership changes after the original site acknowledges the request.

After synchronization, `favoritesIndexCount` gives the number of unique IDs in the provider's favorites index. When present, `pendingProfileCount` gives the number of IDs still awaiting official profile data. The status panel shows pending profiles in Following sync. The broadcaster list filters show the group counts.

When a connected account's heartbeat confirms a new following ID, `GET /api/subjects` can return the entry with a temporary `主播 #ID` label. The sync stream notifies the directory when the entry is available. The label and images are filled in as profile data arrives.

## Workbench and media

| Group          | Entry points and contract                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Broadcasters   | `GET /api/subjects`; per-model/batch policy PATCH; `PUT /api/subjects/recording-default` persists `{enabled}` and applies it to all non-archived models |
| Timeline       | `GET /api/workbench` for visible rows, `GET /api/archive-calendar` for empty dates, and per-broadcaster timeline, coverage and recording-bounds         |
| Live           | `POST /api/subjects/:id/live`; live-progress; session manifest/media; DELETE to close                                                                   |
| Replay         | `POST /api/playback`; session seek, close, manifest and authorized media reads                                                                          |
| Images         | preview/avatar JPEG, snapshot-pages and unit JPEG                                                                                                       |
| History        | events, events/meta, events/runs, events/read                                                                                                           |
| Network        | network/routes reads and updates the HLS CDN choice; network/probe manually tests CDNs or candidate login sites                                         |
| Administration | system, settings, keys, me/favorites                                                                                                                    |

`GET /api/subjects` can include `onlineSinceMs`, the earliest observed time in the latest continuous online session used to sort online rows. Adjacent public and private intervals belong to the same session. `lastOnlineAtMs` remains the start of the latest online status interval for offline and archived sorting.

Each broadcaster's `directory` exposes its `group` (ONLINE, OFFLINE, or ARCHIVED), `orderStatus` and `pending` flag. `providerStatus` represents a current upstream broadcast observation. The group can retain `lastKnownStatus` after the observation expires. `archiveReason` describes an archived row. Followed region-restricted rows also expose `archiveReason: "region_restricted"` while remaining grouped by status. Confirmed unfollowed or blocked rows with no recordings are excluded while cleanup is pending.

`GET /api/archive-calendar` returns `{emptyDays:[{fromMs,toMs}]}` as sorted half-open UTC ranges. Each range covers completed dates in the deployment zone with no playable recordings from any broadcaster. Consecutive empty dates are merged. The endpoint requires an administrator session and disables caching. Workbench and run-history reads allow up to eight UTC days of visible time. Recording bounds, playback, screenshot pages and bulk commands allow up to nine. For ranges crossing longer gaps the server verifies the visible duration against its archive calendar. The raw fragment list and the individual status-history and coverage endpoints retain their own wall-clock limits.

`GET /api/network/routes` returns the available nodes in `cdnHosts`, the saved choice in `preferences.cdnHost`, the routes resolved by live producers in `activeCdns`, and manual test status in `cdnProbe`. Saving a different node cancels requests to the previous node and reconnects all live producers immediately.

`POST /api/network/probe` accepts `{kind: "cdn", subjectId?: string}` or `{kind: "sites"}` and returns 202. Progress arrives through shared refresh. CDN tests can run while the player is idle. Site tests require a disconnected account and no active account-sync task. Actual reads of the bound website are reported independently in `sites.access`.

Live sessions belong to an administrator owner. Replay reads enforce session, range and logical-deletion rules. Images are version-cached; a pending screenshot returns 202, not permanent absence.

The player and monitor wall open streams with `POST /api/subjects/:id/live`. Passing a client-generated UUID in `x-stv-live-id` lets the owner release the session with `DELETE /api/live/:id` even if the open response was lost. `GET /api/live/progress` reads progress for all streams owned by the active tab. Older clients may still use `POST /api/subjects/:id/live-reservation` and claim the ID with `x-stv-live-reservation`.

When leaving the wall, the client batches simultaneous releases into `POST /api/live/close` with `{sessionIds}`, up to 64 IDs per request. A tab takeover releases all streams owned by the previous tab on the server.

The directory passes `overview=1` to `GET /api/workbench`. The one-day view reads the 15-minute index, the two- and three-day views read the 30-minute index, and the four- through seven-day views read the hourly index. Partial refreshes narrow `from` and `to` while passing the original resolution as `stepMs=900000|1800000|3600000`. Each row updates only the requested interval. `pendingRanges` identifies intervals that have no published data. `refreshRanges` contains every interval to retry and defaults to `pendingRanges` when omitted. Clients keep previously published data while tiles rebuild and clear footage when a ready result is empty. Focus views omit `overview` and `stepMs` and use the requested resolution up to 720 cells. When the requested interval exceeds the tile budget the server keeps the newest whole tiles inside it, and `coverage.fromMs` reports the actual start.

`POST /api/playback` accepts gapPolicy values report, next, previous and next-or-previous. Deletion recovery uses next-or-previous: shrink the specified range to surviving complete units, prefer later media within it, and locate the last available instant when the cursor exceeds the remaining end. Earlier media is allowed if no later media remains. Explicit unitId reads must locate that identity rather than substitute a different unit. Empty fixed ranges return 409 coverage_gap and remain empty in the client, without searching outside. Ordinary next requests never fall back backward, preventing end-of-replay loops.

`GET /api/subjects/:id/snapshot-pages` accepts at, from, to, page and limit. The limit maximum is 1000; UI pages use 30 cells. Optional unitId provides exact playbackUnitPage; follow=1 follows the live tail and page=last directly reads the last page. Items are recording units; total counts visible units in the actual display range regardless of JPEG readiness. Cells are unit, gap or pending; slotCount is the compressed cell count and pageOffset the first cell on this page. Gaps are not images and cannot be liked or deleted. Gaps below a minute use no cells, one–two minutes use one, two–three use two, and longer gaps use at most three. Entirely empty pages are not generated.

Pages correspond to this request's limit. occupiedPages and pageAnchors provide 30-cell navigation and time lookup; elapsed minutes cannot be used to infer page numbers. Live mode retains at most 30 tail cells, removes leading gaps, and aligns displayWindow.fromMs and session.selectionFromMs with the first retained complete unit. displayWindow.toMs preserves the requested right boundary. Display and batch selection use that actual range, excluding outside units. Replay retains pagination for the full requested range. Normal/fullscreen modes share live boundaries, unit identities and 30-cell reads; scrolling changes the current page rather than loading a historical prefix.

Every response includes deletionRevision, the broadcaster's deletion generation, covering accepted deletion and retention tombstones without changing for ordinary fragment growth. Clients must not combine display blocks from different generations. A newer generation evicts old caches and rejects late old responses. A concurrent deletion can invalidate a layout during preparation or paging. The server rebuilds from the current archive state within the original deadline. Busy archive reads return 503, and snapshot query deadlines return 504. Range commands are separate from bounded display caches. Unlike all uses a server-frozen range token; Delete unliked directly submits a durable range intent. Both cover the entire current time range, not only the visible page. The browser neither downloads the full directory nor maintains multi-selection membership. Stale personal revisions or deletion generations return 409; tokens are not silently rebuilt into larger scopes.

Implementation: [live](../apps/server/src/http/live.ts), [images](../apps/server/src/http/previews.ts), [workbench](../apps/server/src/http/workbench.ts), [history](../apps/server/src/http/events.ts), [network](../apps/server/src/http/network-routing.ts).

Screenshot unitId identifies a stable set of complete source fragments. slotFromMs/slotToMs give its actual full range; open means it can grow, and atMs is its stable representative sample anchor. A fragment crossing a natural minute is not cut. The view determines which units intersect without rewriting their bounds. The JPEG URL's to is a stable decode-search ceiling, still limited to that unit; appending fragments does not repeatedly change URLs or resample. gridIndex is server-provided placement, not atMs divided by 60000.

recording-bounds snaps a drag selection outward to complete intersecting units. Live time, playback cursor and disk end remain distinct. An open unit's openUnitId allows replay to await new members of that unit without importing unrelated later recordings.

Nonempty coverage buckets include mediaFromMs/mediaToMs, the earliest/latest actual media inside the bucket; empty buckets omit them. They reuse minute coverage indexes and logical deletion projections for drawing and immediate drag feedback without changing storage format. Internal gaps may remain. Final selection is precisely checked by recording-bounds; bucket endpoints do not prove continuity.

Coverage includes `favoriteSpans` when the window contains favorite footage. The read uses accepted favorites and playable unit fragments, with a bucket limit for wide windows. Both timelines paint these spans in pink over the seen and unread colors. Unfavoriting restores the existing seen or unread color.

Deletion admission publishes a single visibility change. A plain time range expands to the edges of intersecting units at its cutoff revision, including units that cross midnight. Commands with additional units or a frozen selection notify the whole subject. Unrelated windows continue to use minute summaries. Physical cleanup updates task progress. A failed command that restores visibility republishes the affected window. If deletion affects the current selection, the workbench uses `recording-bounds` to snap its edges again. Playback continues inside the surviving selection. An empty selection returns the player and screenshot grid to their initial state.

Hover previews use `GET /api/subjects/:id/snapshot-point?at=<milliseconds>` and return one unit or `null`. Replay creation can specify `unitId` to distinguish units sharing a timestamp. An explicit ID that has disappeared returns an error.

The workbench overview accepts subject IDs in `protection` to request `coverage.protectedSpans` for current favorites and `coverage.visibleUnitRanges` for all surviving units. Ordinary overview reads also return `visibleUnitRanges` for windows whose summaries are catching up to a deletion. Each entry has `fromMs`, `toMs`, its own observation `revision`, and `spans`. Once the unit index is ready, empty `spans` confirms the window contains no visible footage. Sparse windows retain actual unit edges. Dense windows merge nearby spans to bound the response. Windows on either side of a folded date stay separate. The server preserves units protected when a deletion was accepted and units recorded afterward. Selection and replay use the exact media endpoints.

During an upgrade, the workbench can deliver published directory summaries while the unit index builds in the background. It omits both coverage fields until the index can verify them in a subsequent read.

## Background status

`GET /api/sync` streams SSE. The server sends `ready` after establishing the initial synchronization baseline for the connection. Later `change` messages identify the `topics` to read again, and `clock` carries server time and the current interval. After reconnecting, the browser refreshes the active views.

Observation renewals and media commits can carry up to 64 `timelineSubjectIds`. An optional `timelineWindow` gives a half-open millisecond range. Clients refresh intersecting rows and windows. A historical change sets `calendarChanged` to refresh the archive calendar. Status transitions, roster changes and incomplete revision history trigger a full topic refresh.

`GET /api/system` includes health, disk, recording and screenshots plus capturedAtMs, backgroundTasks and ingress. Each task has a stable id, group, state and optional last-run/success/next-run timestamps, processed/total/pending/failed counts. Without a total, clients must not invent a percentage. Target contains only public endpoint hostnames and latency, not credentials, media URLs or local paths. Ingress reports shared live broadcaster count, retained bytes and budget.

With Status closed, the workbench reads health, settings, and deletion progress using `x-stv-system-view: summary`. Opening Status requests details such as screenshot counts, archive and image tasks, and available retries.

Periodic data sync tasks can report `consecutiveFailures` for consecutive incomplete runs or repeated failed attempts on the same asset. The separate `failed` count tracks failed items. Reading system status leaves the counts unchanged. The following sync task reports `account-reconnect` in `detail` when its credentials need attention.

`POST /api/system/retry` accepts `{target}` for one item, such as `cover-sync`, `disk-check`, or `deletion`. `GET /api/system` exposes the available independent actions in `retryableTargets`. An accepted attempt returns 202 with its state. A recovered item or one requiring external intervention returns 409 `system_retry_not_applicable`. Requests for the same running item or within five seconds share its attempt. Other items run independently. Use `retries` and sync notifications for progress and the item's diagnostic for recovery. A deletion retry rechecks storage and then wakes one bounded batch of already confirmed jobs. A recurring failure restores backoff.

`deletionJobs` uses the same array format as `GET /api/media-deletions`. The array includes all admitted jobs with a processing slot, up to the 20 oldest jobs waiting for a slot, and up to the 20 most recent terminal jobs. `deletionWaiting` counts every job waiting for a slot. An empty array means there are no tasks. A `null` value means the status is temporarily unavailable. Clients can use the dedicated endpoint to recover or to verify a command ID immediately after a lost submission response.

Reading status does not start tasks or scan all media history. If one observation source fails, others remain available and that task reports task_status_unavailable. Each failure period emits one diagnostic and one recovery event. The browser reuses the shared clock/SSE without a separate panel poller. See [scheduling](architecture.en.md#concurrency-and-scheduling).

## Batch favorites and deletion

Authenticated clients can look up a deletion receipt by UUID with `GET /api/media-deletions/:commandId`. It returns a `MediaDeletionJob` for a current task or a terminal task that has aged out of the recent list. A missing receipt returns 404 with `media_deletion_not_found`. A read failure returns a service error. The lookup never submits a deletion. Historical receipts already lost before an upgrade can also return 404.

`POST /api/subjects/:id/unit-seen` accepts `{evidence:[{unitId,toMs}]}` (1–100 entries), monotonically advances visible units' `seen_to` to the displayed boundary, clamped to committed media, and returns `{changed}`. The client samples the latest committed boundary it knows when a loaded image first appears in the visible screenshot grid of a foreground tab. Prefetch and hover previews produce no seen evidence. Growth, sealing, and metadata refreshes cannot extend the coverage reported for an image already displayed. Delayed retries cannot roll it back. `unit_seen_ranges` is persisted through the media-library journal without changing favorite revisions or retention protection. Coverage responses include `seenSpans` for viewed prefixes. A window with seen evidence also includes `unreadSpans` for unread suffixes, with an empty array when no unread coverage remains. Both projections are bounded by the bucket count, and each bucket can contain both colors. Timelines paint both projections against coverage and leave gaps empty. These masks are display-only. A local `seen` notification refreshes timelines without reloading screenshot catalogs; other clients use the shared heartbeat.

The UI deletes through `POST /api/subjects/:id/deletion-intents` with `{commandId,target}`. commandId is a UUID. All targets contain fromMs/toMs; kind selects units + unitIds, selection + selectionId/patch, or range + mode(all/unliked)/baseSelectionId/patch. A 202 response means the intent is durably journaled; preparation and deletion run in the background with immediate logical hiding. Reusing the same key/target returns the existing task; the same key with a different target returns 409. `GET /api/media-deletions` reports waiting/preparing/queued/running/retry/completed/failed, phase, scannedUnits, selectedUnits and deletion version. Waiting and preparation can have an unknown total. See [command consistency](architecture.en.md#recording-units-and-ui-consistency).

The archive has 64 processing slots for deletion preparation and reclamation. Confirmed requests received at capacity are durably queued and return 202 with the `waiting` state. They take available slots automatically in admission order, including after a service restart. Each task keeps its command ID when archive reads are busy and retry backoff applies.

During `phase=plan`, reclamation can start on durable pages while `total` is still growing. `processed` and `reclaimedBytes` can advance during this phase. Each object whose removal is durably confirmed is counted once using its archived byte length, including removals completed before an interrupted acknowledgement. The job becomes `completed` after the plan ends and reclamation has been confirmed for every batch.

Exact-set and plan endpoints remain available for programmatic checks; the UI no longer waits for their preview/statistics:

1. `POST /api/subjects/:id/media-selection`: `{fromMs,toMs,mode}`, where mode is all, unliked or explicit; optional baseSelectionId unions a set, with includeUnitIds/excludeUnitIds. Frozen sets are prepared in 256-unit steps and return id, count, personalRevision and deletionRevision. Cancelling preparation does not commit a mutation.
2. `POST /api/subjects/:id/media-selection/:selectionId/favorites` accepts `{liked,revision}` and optional exceptions. The `liked` field accepts a boolean or `"toggle"`. A toggle resolves both groups at the same revision and accepts them in one transaction. Logical favorites apply immediately. Physical flags materialize in 256-item steps and resume after restart. Each nonempty group advances `revision` once. The `count` and legacy `removed` fields report the number of targets.
3. `POST /api/subjects/:id/delete-selection/preview`: mutually exclusive selectionId or unitIds; freezes unit identities and returns affected ranges, plan and personal revision. Legacy ranges input is rejected. Large preparations yield between batches.
4. `POST /api/subjects/:id/delete-selection`: `{planId,personalRevision}`; 202 confirms acceptance, immediate logical hiding and batched background reclamation. Read progress/retries through `GET /api/media-deletions`.
5. Explicit unit operations use `POST /api/subjects/:id/unit-favorites/query` or `POST /api/subjects/:id/unit-favorites`. The write accepts `{unitIds,liked,revision}` with a boolean or `"toggle"` for `liked`. The `DELETE /api/me/favorites/:id` endpoint also uses the shared favorite commands and logical projection.

Acceptance and retention coordinate through the same broadcaster write sequence. Accepted favorites protect complete units before physical materialization, including later members. Unliking restores retention eligibility without immediate deletion. Explicit manual deletion can delete favorites; logically deleted units disappear from personal favorites and coverage summaries. A changed personal revision/deletion generation from another client returns 409 and requires reconfirmation, never silent scope expansion.

Explicit ID arrays are capped at 100000 for HTTP payload protection; frozen selections do not require encoding the entire range in an array. Selection ranges allow at most nine days to accommodate a seven-day UI window expanded to full units. Acceptance includes the latest open-unit members and seals the target; later recording is excluded. Accepted work outlives the browser; closing the page does not roll back a durable intent.

Implementation: [selection endpoints](../apps/server/src/http/media-selection.ts), [selection store](../apps/server/src/archive/media-selection-store.ts), [favorites](../apps/server/src/archive/favorite-commands.ts), [deletion](../apps/server/src/archive/deletion-store.ts).

## Errors and cancellation

Business errors use stable codes translated by the UI. A 401 means the session is invalid; invalid parameters should not be retried forever. Respect rate-limit information on 429. Network/server failures use retries bounded by their owning operation. Cancelling a request is not proof that a server mutation did not commit; durable commands require idempotent identity and reconciliation when results are unknown.

Heavy metadata reads at their admission limit return 503 `{error: 'archive_busy'}` with `Retry-After: 1`. Keep existing content and retry within bounded policy. Reads not yet dispatched to the worker may be rejected; accepted writes are not timed out or cancelled by this protection.

A `GET /api/workbench` disconnect stops subsequent rows and read-only SQL. Issued statements and pool waits settle before transaction capacity is returned. A metadata admission error within the batch retains its 503 response and `Retry-After` header.

When changing endpoints, update schemas, server, client and boundary tests together. Never interpret an error as fabricated offline status, missing media or successful deletion.

Browser reads have a 15-second deadline and mutation submissions 30 seconds. Transport failures or uncertain server errors do not automatically replay mutations or imply rollback. Release the interaction lock, then perform bounded reconciliation: favorites by unit ID and deletion by the submitted plan ID. No observed result still means unknown, not definitely unexecuted. Explicit archive_busy admission rejection returns 503 so the UI can ask the user to retry later.

Individual favorite protection queries have a 15-second preparation budget. Changing range or unmounting cancels preparation, and late reads cannot submit writes. Preparation failure means no mutation was submitted. A submitted POST uses its own mutation budget, does not inherit preparation cancellation and is not automatically replayed.

Rebuildable playback sessions use the explicit client option `operation=session`, preserving transport/server errors for the player's bounded preparation retries. This option is not sent to the server. Aborted or incompletely delivered sessions are reclaimed server-side, with TTL and quantity limits as additional protection. Durable favorites/deletions do not use this policy and unknown outcomes do not enter session retries.
