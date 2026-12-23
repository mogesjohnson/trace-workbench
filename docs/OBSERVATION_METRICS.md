# Observation cost measurements (V1 development)

Since 2.0.0, metrics are opt-in: pass `metrics: true` to `trace_computer_observe`. Successful native observations then expose `metrics`, and an action refresh exposes the same object under `observation.metrics` only when the consumed observation asked for them. Without the flag an observation omits `metrics` and `_meta['trace/projection']` (about 700 characters less in the 2.0 test). These are diagnostics, never observation authority, effect proof or an input retry decision. Observation timestamps, TTL, identity/geometry checks and native supervision remain unchanged.

## What is measured

- Version 1 uses process-local monotonic elapsed milliseconds, rounded to three decimals. `stages` has fixed labels with `calls`, `failures` and inclusive `durationMs`.
- Controller stages cover observation, current identity, backend work, file stat/read, hash/base64 encoding and journal write. Provider instrumentation adds identity, UIA, geometry, restore/settle, screenshot request, PNG read/header and focus where those operations occur.
- Stages nest: provider time overlaps identity/UIA/capture, which overlap backend and observation. **Do not sum stage durations.** Geometry settlement includes intentional waits. A missing stage is not a measured zero.
- `counts` records provider request attempts, supervised/direct routes, capture requests and element count. These are not confirmed process launches or successful captures. No helper-startup or isolated native-execution timing is inferred from round trips.
- `bytes` counts existing backend/controller PNG reads and base64 output. The two PNG read counts describe the current separate reads; instrumentation adds no capture or file read.
- `sample` distinguishes first and later controller observation attempts, including failed first attempts. It does not prove OS caches, application state or providers are cold/warm. Model time is excluded.
- Helper startup, isolated provider execution, wire transport, client latency and model time are explicitly unavailable in observation metrics. Ignore timing samples with `counts.invalidTimingSamples`; nonfinite/backward injected clock values cannot be treated as real zero-duration work.
- A failed full observation retains its existing error rather than publishing partial metrics. A caught optional-focus failure can appear as a failed nested span in an otherwise successful observation.

MCP observations that request metrics also provide `_meta['trace/projection']` when projection instrumentation is present. Its duration covers server projection and the one existing text serialization. `jsonTextBytes` measures that text; `imageBase64Bytes` measures the image strings. They exclude metadata/envelope overhead and duplicated structured serialization, so they are not total wire bytes. Text/structured state and image indexes are unchanged. Client/network/model time is outside this boundary.

Metrics accept only fixed labels and finite bounded numbers. They record no arguments, paths, window inventory, titles, typed text, clipboard data, errors, image contents or hashes. Source PNGs and ordinary observation state retain their existing separate privacy obligations. Metrics are not automatically written to a new log or uploaded.

## Fixed measurement recipe

Actual desktop measurement needs a separately scheduled owned-window slot; preparing this guide does not run one.

1. Pass `metrics: true` on every measured observation (2.0.0 and later). Record exact source/runtime/engine versions, fixture state, display geometry/DPI/topology and observation depth in a sanitized manifest. Pin these for all comparisons. Distinguish built/pinned source from the source actually loaded by the client server.
2. Use one owned synthetic fixture already foreground, restored and idle. Keep its content, size and focus unchanged. Do not reuse unrelated app inventories or private screenshots as benchmark artifacts.
3. Start a fresh controller, open its exact target once, and collect one first observation plus three later observations at the same depth. No mutation, export, recovery test or old acceptance rerun is required. Stop on targeting, capture or cleanup uncertainty; record the failed prerequisite instead of expanding the campaign.
4. Store only each result's numeric metrics, projection metadata, sample label and pass/fail status. Do not save the full tool result, screenshot, title or target/session IDs into the performance report. Record actual cache/app initialization conditions separately; do not relabel first/later as cold/warm proof.
5. Compare first observations separately from later observations. Report sample count and later min/median/max. Use stage counts and bytes to identify a measured candidate; do not claim a wall-clock speedup from fewer operations alone.
6. Close the owned session using its existing cleanup contract. Native input/recovery acceptance stays at its compatible recorded scope. A changed display, depth, fixture or runtime needs a new labeled measurement group, not an unlabeled retest.

An existing connected MCP client can extract a planned observation without retaining its pixels:

```javascript
const started = performance.now();
const result = await client.callTool({ name: 'trace_computer_observe', arguments: { sessionId, accessibilityDepth: 8 } });
const clientRoundTripMs = performance.now() - started;
const sample = {
  status: result.isError ? 'failed' : 'completed',
  clientRoundTripMs,
  observation: result.structuredContent?.metrics ?? null,
  projection: result._meta?.['trace/projection'] ?? null,
};
// Persist only sample, not result. Caller round trip is distinct from server spans.
```

The caller measurement includes client processing and transport; it cannot isolate either. It does not include model thinking unless the caller explicitly measures that separately. No comparative latency result is claimed by this instrumentation change.

## Summarize existing numeric samples

Save an array of the `sample` objects above for one pinned source/runtime/display/depth/mode group, then run `node scripts/observation-profile.cjs samples.json > profile.json`. This offline command does not connect to a server, capture pixels or control the desktop. Keep the source manifest separately; the report cannot verify that samples came from equivalent environments or real captures.

The report separates first/later attempts and gives per-metric sample count, minimum, median and maximum. Missing stages stay absent, never measured zero; failed samples are counted and excluded from aggregates. Observation and supplied projection metadata must declare version 1 and `process-monotonic` clock. Version/clock mismatches, invalid numeric fields and invalid timing samples reject the input. Only fixed numeric stage/count/byte/caller/projection fields are emitted; arbitrary fields and labels are ignored, and CLI errors omit input contents and paths. Caller round trip remains separate from nested stage timings, which must not be summed. Output is diagnostic aggregation, not a benchmark result or evidence of optimization, provider startup, cold caches or model speed.

## Adjacent identity consolidation (V2 development)

Initial observation validates engine status first, then obtains bounds and checks the pinned process lifetime/session from that same native receipt. The backend also reuses the immediately preceding bounds receipt at the pre-capture identity check. The independent native identity read after capture and all status/UIA/geometry/focus/restore checks remain. A malformed or mismatched pinned receipt rejects without retrying another identity request or publishing a capture. This is transient receipt reuse within one observation, not an identity cache across captures.

The non-minimized synthetic pinned-window path now makes 11 backend provider requests (12 after the first consolidation, 13 originally): three status, one independent native identity, three bounds, two UIA, one screenshot and one focus request. Unpinned paths retain 10 requests. Controller/discovery/session calls and restoration branches are separate. The initial native identity sample follows its status read; the later pre-capture bounds sample precedes its adjacent status read. These checks are not atomic. This request-count result is not a measured wall-clock speedup; native providers, input dispatch and recovery are unchanged.

The initial identity timing now includes the nested geometry/provider timing. Those inclusive stage durations overlap and must not be summed. A lazy bounds read is scoped to one observation; an injected identity override that ignores it retains the original identity-then-bounds sequence. Read failures and cancellation propagate without a fallback retry; observing an abandoned promise rejection does not turn its failure into success.

## Bounded backend PNG read (V2 development)

The backend now reads at most 33 bytes from each regular capture file for its existing signature/IHDR/dimension checks, handling short reads and closing the descriptor before continuing. `backendPngRead` keeps its stage/byte labels but reports the bytes actually returned, rather than the entire PNG size. Provider requests remain 11 on the normal pinned path. The controller still independently stats and reads the full file, checks its signature/dimensions and size limit, hashes it and encodes it; neither layer claims complete PNG decoding or integrity validation.

No native, input, geometry, recovery or retention behavior changes. The optimization does not make the two reads atomic, preserve errors in unread trailing data, or establish a wall-clock speedup. Special files and concurrent external mutation are outside the regular capture-file claim.

## Internal selective capture (V2 development)

The backend's internal `includeScreenshot:false` option omits screenshot capture, PNG reads and pixel-provenance fields, retaining initial/adjacent bounds identity checks, independent final identity, UIA, geometry, restore and focus checks. Full capture remains the default and uses the bounded header read above. Public selective modes and their evidence-only authority contract are a separate dependent change; this internal option alone does not expose them through MCP or permit image-free input.

## Controlled diagnostic profile, 31 October 2026

At source `593e309`, [four owned-fixture observations](../evidence/v2-observation-profile/completed-2026-10-31.json) completed at full depth 8 on one 1920×1080/144-DPI display. Caller first was 2939.721 ms; later minimum/median/maximum were 3061.396/3206.032/3457.710 ms. Each used 13 supervised provider attempts: the documented 11-request backend path plus the controller's current-window status and native identity pair. Each made one capture request, read 33 backend PNG bytes and 31444 controller PNG bytes. Effective retention was preserve/0. Cleanup was confirmed; no input actions were sent.

The two earlier precondition stops remain [blocked evidence](../evidence/v2-observation-profile/blocked-2026-10-31.json). After explicit renewed owner readiness, one preparatory fixture activation established foreground for the completed run. No accepted desktop workflow was repeated.

For 1.1.0, retain the remaining independent controller/backend status and identity checks. Provider time dominates this small sample, but inclusive aggregate spans do not isolate status or startup savings, nor prove a safe shared receipt lifetime. Additional consolidation needs a separate freshness design and targeted measurement. These four observations close the diagnostic selection gate; they are not comparative speedup, isolated helper-startup, cold/warm or model-latency evidence.

## Helper start cost, 22 December 2026

One Calculator window, one PC, .NET 10, caller-side times of the controller (no MCP transport, no model time). Every act starts 15 helper processes in sequence, so the cost per start dominates. The supervisor added 15 to 20 ms per start: a hidden console host that stayed in the job after the helper ended, and a 10 ms poll that Windows rounds up to 15.6 ms. Helpers now start without a console, the supervisor waits on the process handle, and the window bridge skips loading culture data (`InvariantGlobalization`).

| Step | Before (3 runs) | After (5 runs) |
| --- | --- | --- |
| act `invoke`, summary | 1489 to 1567 ms | 1146 to 1175 ms |
| observe, full image | 1162 to 1285 ms | 923 to 1024 ms |
| observe, no image | 868 to 869 ms | 653 to 665 ms |

The job, suspended start, durable identity, integrity check and every identity guard are unchanged. Dropping the identity read before activation would save about 65 ms more; it was tried and put back, because it would bring a replaced window to the front before refusing. Running UIA reads in parallel is no option: five at once took 2.1 s instead of 0.08 s each.

## Resident window bridge, 22 December 2026

The supervisor starts the window bridge once per session (`TraceWindowBridge serve`) and sends it one JSON argument array per line. Served verbs: identity, identities, bounds, activate, document, capture, related, hit. Pointer input, release, package calls and every `winapp` call keep a process of their own. The start is unchanged (pinned file, suspended, own kill-on-close job, exact identity); each request still passes the file check, the cancellation gate, the deadline and, for activation, the durable intent record. A request that is stopped or late ends the helper with its job; the next request starts a new one.

Calculator, one PC, caller-side times of the controller, 5 rounds, old and new build run one after the other:

| Step | Old median (range) | New median (range) |
| --- | --- | --- |
| act `invoke`, summary | 1143 ms (1139 to 1175) | 515 ms (509 to 530) |
| observe, full image | 932 ms (914 to 944) | 540 ms (526 to 563) |
| observe, no image | 607 ms (585 to 614) | 277 ms (276 to 362) |

A bridge call costs about 4 ms instead of 66 ms. What is left is `winapp`: inspect about 119 ms (2 per observe, 3 per act), screenshot 261 ms, invoke 93 ms, get-focused 58 ms. Checked live: cancel, a killed helper, a closed window, no helper left after close, no recovery pending. The physical stop keys were not pressed on this build. In one run of the old build a refresh ended with `frame_bounds_unavailable`; cause unknown, not seen again.

The suite reports 20 failures when TEMP is a short 8.3 path, because real-path checks see a redirected folder. With the long path in TEMP and TMP: 833 pass, 0 fail, 7 not run.

## Resident UI Automation, 22 December 2026

While a native session is ready, the resident bridge also reads the control tree, the root bounds, the focused element and the window picture, and performs `invoke` (`native/TraceWindowBridge/Uia.cs`; verbs `tree`, `root`, `focus`, `capture`, `invoke`). A tree is one cached UI Automation request instead of several calls per element. Ids follow the pinned engine's rule, because its click, value and scroll commands resolve the same ids. When the bridge refuses before any effect (`uia_not_served`, `capture_blank`, `capture_failed`), the engine is asked as before; every other failure ends the step. Scoped reads, ancestor chains, clicks, keys, values and named accessibility actions still use the engine.

Calculator, one PC, 7 rounds, caller-side times of the controller. The two older columns are the sections above, measured with 5 rounds earlier the same evening:

| Step | One process per call | Resident bridge | Resident UI Automation (range) |
| --- | --- | --- | --- |
| act `invoke`, summary | 1143 ms | 515 ms | 108 ms (107 to 125) |
| observe, full image | 932 ms | 540 ms | 59 ms (55 to 107) |
| observe, no image | 607 ms | 277 ms | 41 ms (39 to 186) |

Compared with the engine on open windows, depth 8 and 32: Calculator 54 nodes, Settings 8, Windows Terminal 23, Notepad 76 equal in 16 fields per node. File Explorer (209 and 146 nodes) differed in the expand state of 2 or 3 tree items on the first read of a new window and was equal on the next; a change in the window between the two reads is the likely cause, not proven. Pictures have the same size and content; only the 1 to 2 pixel window frame differs. All 7 timed presses reached Calculator exactly once.

`invoke` differs from the engine in two ways: it uses only the first pattern the element offers and tries no other after a failure (`invoke_failed`, outcome unknown), and it does not take the engine's own cross-process desktop turn. Not checked on this build: the physical stop keys, and a helper killed during an invoke.

With the display off, Windows suspends Store applications and no window is in front; Calculator then shows only its title bar, and sessions stop with `foreground_unavailable`.

## Input through the resident bridge (2026-12-22, evening)

One PC, caller-side times of the controller, median ms. Old: the build before clicks, keys, wheel and drag moved into the bridge. Calculator, 5 rounds; every result was read from the display.

| Action | old | new |
|---|---|---|
| click on an element | 402 | 77 |
| click at a point | 755 | 76 |
| invoke | 104 | 90 |
| press_key | refused | 81 |
| type_text (3 characters) | refused | 102 |
| observe with picture | 57 | 48 |

`press_key` and `type_text` were refused in every Store app (`focus_not_acquired`): the focused control belongs to the hosted process, not to the frame window. The bridge now accepts it only inside a `Windows.UI.Core.CoreWindow` that is a child of that exact `ApplicationFrameWindow`.

The WinForms fixture (tests/fixtures/computer-app), 3 rounds, all 21 effects read from its receipt; no key or button stayed down:

| Action | old | bridge input | and one tree request |
|---|---|---|---|
| click on an element | 911 | 661 | 355 |
| click at a point | 1299 | 655 | 353 |
| press_key | 793 | 660 | 353 |
| type_text (23 characters) | 1147 | 1034 | 702 |
| wheel | 949 | 664 | 358 |
| drag | 1311 | 1133 | 836 |

Known cost: once a document read has run (the text check around typing), each later tree read of this window takes about 150 ms instead of 47. Without typing, clicks there take about 150 ms. The tree after the change equals the engine's in Calculator (54 nodes) and Windows Terminal (23), depth 8 and 32.

## One control instead of the whole tree (2026-12-22, night)

Same PC and benches, median ms. Before each action the bridge now reads the one observed control again instead of the whole tree; document text is read through the COM client; the process checks no longer list all processes; a window already in front is not activated again; the drag rests are shorter; the steps of opening a session overlap. Calculator 7 rounds, fixture 5 rounds with all 35 effects read from its receipt.

| Action | Calculator before | now | Fixture before | now |
|---|---|---|---|---|
| click on an element | 77 | 29 | 355 | 67 |
| click at a point | 76 | 29 | 353 | 64 |
| invoke | 90 | 38 | | |
| press_key | 81 | 32 | 353 | 65 |
| type_text (3 / 23 characters) | 102 | 41 | 702 | 139 |
| wheel over an element | | | 358 | 108 |
| drag | | | 836 | 262 |
| observe with picture | 48 | 33 | | |

Opening a session took 480 and now 183 (9 rounds; the first in a new process 249), the first observation after it 193 and now 74. Not checked on this build: several monitors, the physical stop keys, a stop during a drag, drags between other applications.
