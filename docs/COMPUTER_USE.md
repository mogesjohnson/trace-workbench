# Computer Use

TRACE's `trace-computer` MCP server exposes seven tools for a Windows agent: diagnostics, window discovery, application launch, session opening, observation, one action, and session closing. The companion [skill](../skills/trace-computer-use/SKILL.md) explains the observe/act workflow.

## Install and connect

Requires Windows x64, a Node.js version allowed by `package.json`, .NET 10 SDK with Windows Desktop reference pack, and .NET 10 Desktop runtime. Run from the repository:

```powershell
npm ci
npm run computer:setup -- --plan
npm run computer:setup -- --apply
npm run computer:doctor
npm run computer:config -- --plan
npm run computer:config -- --apply
```

Engine setup downloads Microsoft winapp CLI `0.7.1`, checks the pinned archive and native-file hashes, and builds TRACE's public Win32 window bridge, screen-edge activity marker, native input supervisor and text-only clipboard helper under ignored `.runtime/` storage. Helpers build against an empty local package feed. Setup does not install global tools or change PATH. After helper source changes, rerun setup before using them; diagnostics verify source/output hashes without opening UI or reading clipboard contents.

Configuration adds `trace-computer` to Codex, Claude Code, Grok Build and Gemini CLI. It preserves unrelated parsed settings and refuses conflicting server entries or skill content. Client settings retain exact-byte `.trace.backup.*` files. Complete skill bundles use per-file ownership hashes and exact backups under the private `.trace/skill-backups` directory outside skill discovery. TOML layout is preserved where possible; inline-table layouts may be normalized. Inspect reported partial progress before retrying a failed write.

**Codex `enabled = true`.** Codex adds `enabled = true` to `[mcp_servers.trace-computer]` in `~/.codex/config.toml` when the server is turned on in Codex. Plan, apply and `scripts/sync-computer-skill.cjs` discovery ignore that key for Codex and report `unchanged`. `enabled = false`, or any other difference in the entry, is still a `different_server_entry` conflict for the owner to resolve.

Use identical repeated `--client` options with both plan and apply to narrow the scope. Client names are `codex`, `claude_code`, `grok_build`, and `gemini_cli`.

The configured command is the installed Node executable plus this checkout's absolute `bin/trace.cjs computer mcp` path. Keep the checkout and locked dependencies available. Reconnect the host's MCP connection after installation or code updates. The server runs over stdio; it does not supply a reasoning model.

## Use the tools

1. Check `trace_computer_doctor`, then discover windows with `trace_computer_list_windows`. Narrow it with `processName` or `title`; tiny, shell and helper windows are omitted unless `verbose` is true. When the app is not running, `trace_computer_launch { app }` starts a registered App Paths name (such as `notepad`), a packaged app (`settings` or an AUMID such as `windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel`) or an allowlisted Settings page (such as `ms-settings:display`) with no session open, and returns its windows in the listing form.
2. Open a session for the exact returned `windowId`. An ID missing from the last listing, such as a just-launched window, is looked up once without a new listing. A cyan-to-violet screen-edge glow indicates TRACE owns a desktop session. It stays above activated windows until session cleanup.
3. Observe and inspect the returned PNG and accessibility elements. `accessibilityDepth` (1–32, default 8) reads deeper trees; start at 2 and deepen only when needed. The response reports the effective depth and truncation, and the action reuses that depth. The focused control and its ancestors are always included. `rootElementId` limits the tree to one observed element's subtree and `interactiveOnly` to interactive controls; the action reuses both. Prefer depth 2–3 with `rootElementId`; use `interactiveOnly` to find controls rather than on whole windows at depth 6 or more. `screenshot` chooses the image: `full` (default), `scaled` (longest edge at most 1280 px, with `screenshot.scale.factor`; multiply image pixels by it for window coordinates) or `none`. A full-mode observation with `screenshot: "none"` still authorizes one action: dispatch guards use UIA bounds and DWM geometry, not pixels.
4. Perform one action with that `sessionId` and latest `observationId`. Action points are integer window-local physical pixels. For a full image these equal image pixels; for a scaled image multiply by `coordinates.image.physicalPerImagePixel`. Element bounds are physical screen coordinates; subtract `coordinates.windowOrigin` to get an action point. `coordinates.logical` reports the window DPI for reference only, and only for a per-monitor DPI-aware window; otherwise it is `available: false` with the window's `dpiAwareness`, because Windows virtualizes an unaware or system-aware window's DPI. Input never accepts logical pixels. Live evidence covers one display at a time at 144 DPI; wider DPI and monitor support is not claimed.
   When another window covers the point, `target_occluded` names it and the covered area. A covered text field (Edit, Document, ComboBox) can still be
   reached with `accessibility_action` `focus`, which uses no pointer; then type into it.
   Menus, tooltips and owned popups are separate windows, so the window image omits them. Full and screenshot observations list them in `relatedWindows`: each entry has `windowId`, `pid`, `relation` (`owned`, `thread-menu` for a Win32 menu its thread reports, or `same-thread-popup`), `kind` (`menu`, `tooltip`, `window` or `other`), physical screen `bounds`, `offset` in action-point space, `coversWindow`, `zOrder` (0 is topmost), DPI, `topmost` and a bounded UIA control type and name. `coverage` states what was searched; unowned popups of other threads or processes are never attributed to the window, so their absence proves nothing. A failed read is `available: false` with a code and leaves the observation intact. `relatedImages: true` adds each popup's own PNG at one physical pixel per image pixel; a failed capture is unavailable per window. Related windows are context only (`authority: "context-only"`): they have no element IDs, and a point one of the window's own popups covers is refused as `target_occluded` with `not_dispatched`. For a left click, element click, drag or wheel, TRACE checks each screen point after its activation step (an element click is checked at the element centre). With a ready native session every click, drag start and wheel is then sent by the resident bridge, which checks again immediately before input and refuses any covering window, also one of another application, as `target_occluded` with `not_dispatched`: a press there would reach the covering application. Close the popup (for example with escape) or choose its item with the keyboard; acting inside a popup by pointer needs its own discovery, session and fresh observation. The act summary repeats a non-empty or unavailable list, so a menu an action opened is visible without another observe.
   Several actions that are all grounded in this observation can go in one call: `action`, then up to 15 more in `then`. Each step runs the whole single-action path, including a fresh observation without an image; `returnObservation` applies after the last one. A later step runs only while its control is still the same unique one, and a position step only while the window, its popups and the control under the point are unchanged. Before the first input TRACE also asks UI Automation what lies on top at every later pointer target and asks again before each of those steps, so a menu drawn inside the window that now covers a target stops the sequence with `sequence_point_changed`. `invoke`, `set_value` and keys use no pointer and are not checked for a cover. Otherwise the sequence stops with `outcome` `partial` (or `unknown`), `sequence.steps`, `sequence.stoppedAt` and an error such as `sequence_popup_changed`. When the stop came from such a check, the returned `observationId` still authorizes one action. Doctor advertises this as `actResult.sequence`. A menu or other popup that opened stops every later pointer step, also a click on a control, because it takes the next click; a tooltip, or a popup that closed, stops a step only where it covers the target. WinUI and WPF tooltips and menus are named by what their host window holds, so `uia.name` is the tooltip's text.
5. Read the act result before continuing. Since 2.0.0 it is compact by default (`returnObservation: "summary"`): outcome, `nativeResult`, the next `observationId`, and a `summary` with the compact focus, target state, a changed title, the element count and a bounded element diff (`changes`, at most 15 entries per kind). TRACE always re-observes server-side after the action, so that `observationId` authorizes one further action. Request `returnObservation: "full"` for the 1.x result with the complete `observation` (and the image setting of the consumed observation), or `"none"` for only the outcome and `observationId`. Observe again when the summary is not enough. `not_dispatched` means the requested input was never sent (any preparatory activation is listed separately); `unknown` means it may have been. After either, observe again before deciding; never replay automatically.
6. When `observe` or `act` reports `ownedModal`, the session window is disabled by its own dialog. Observe with `followModal: true` to retarget the session at that dialog under the same lease. When the dialog closes after an action, the result is `target_closed_after_dispatch` with `returnedToOwner: true` and a fresh `observationId` for the owner.
7. Close the session to release desktop ownership. The target application remains open.

### Cleanup result contract (V1)

A successful close returns `{ sessionId, closed: true, cleanup: 'confirmed' }`. Native confirmation and normal owner exit are both required. Process exit alone, a missing acknowledgment, or a transport/projection failure cannot confirm cleanup. Uncertain cleanup returns a tool error with `cleanup: 'unknown'`, `inputRecoveryRequired: true` and available bounded recovery details. Recovery codes and boolean fields are allowlisted; private native payloads are omitted.

The method adapter requires explicit confirmation, including when connected to an older server. It retains uncertain close results across repeated calls and blocks further observations through that provider. Independently resolve recovery, then discard the failed provider and reconnect its server before starting a new session. Reconnection alone does not resolve recovery. Whole-controller shutdown also retains its original failed result across repeated calls.

Cleanup confirmation concerns the owned session and input lifecycle. It does not prove the intended application effect or settle a deferred clipboard transaction. Existing observation freshness, input quarantine and clipboard obligations still apply. The supported Windows/display scope remains unchanged; the [V1 release notes](RELEASE_1.0.0.md) distinguish candidate readiness from publication.

The server supports activation, coordinate/element clicks, typing, allowed key chords, wheel scrolling, dragging, accessibility invocation and editable values. Supervised buttons/double-click and opt-in point/horizontal wheel, published since 2.0.0, are described below. Actual tested coverage and limitations are recorded in [verification](VERIFICATION.md) and [the specification](../SPEC.md).

### Effective action limits (V1)

Literal text accepts 1–8192 UTF-16 code units; editable values accept 0–8192. Neither accepts NUL. Element IDs accept 1–512 units. Keys accept case-insensitive Ctrl/Control, Alt and Shift chords with letters, digits, F1–F12 and the existing navigation/edit keys; Return maps to Enter. INSERT, Windows-key chords and multi-command key scripts are unsupported. The shared validator applies the same limits to the method adapter, controller and native backend before native helper work.

Omitting wheel `placement` preserves legacy input: `deltaX: 0`, nonzero `deltaY` in 120-unit steps from -2400 to 2400, positive down. Its requested point selects the smallest enabled onscreen observed element; input occurs at the element center. This default is unchanged.

Item 12 adds `placement: 'point'` with both deltas in bounded 120-unit steps,
allowing zero on one axis but not both. Positive X is right and positive Y is down.
One action inserts Y then X at the requested image point, converted to physical screen
coordinates without replacing it with a UIA element center. A matching element is not
required, but observation still requires a readable UIA root. This mode requires the
native supervisor and rebuilt source-matched helpers, with no unsupervised fallback.
Discover the connected schema and optional `support.actions.scroll.point`; older servers
reject the field and cannot acquire invented support through the adapter.

Item 11 adds optional click `button: 'left' | 'right' | 'middle'` and
`count: 1 | 2`, with count 2 left-only. Omitted/default single-left forms retain old
paths. New variants require supervision and use one complete native event sequence
per observation; element targets use their revalidated physical center. See the
[pointer foundation](POINTER_INPUT.md) for admission, selected-button recovery and limits.

Unsupported static requests reject before consuming observations/attempts. Identity,
geometry, modal, activation and target-hit guards remain; partial insertion or lost
receipts remain unknown, without automatic replay. New source/synthetic checks do not
establish live menu, middle/double-click, two-pane wheel or interruption acceptance.

### Scoped V4 live checkpoint — 31 October 2026

An owner-approved corrected visible-fixture attempt tested cumulative source
`c61da3aeaecb996857de983e32b0d1b9fe2ed83e`, including items 11/12. Node 26.2.0,
Windows x64, verified winapp 0.7.1 and one 1920×1080 display at 144 DPI were used.
Source/runtime hashes matched before/after; root reviewed initial pixels and retained
before/after frames plus independently published app state.

| Case | Independently checked result | Status |
|---|---|---|
| right-menu | Left-pane right count 0→1; actual context menu visible | pass |
| middle | Left-pane middle count 0→1 | pass |
| left-double | Double count 0→1; two native downs and ups | pass |
| left-y-down | Left Y 500→620; other pane unchanged | pass |
| right-y-up | Right Y 500→380; other pane unchanged | pass |
| left-x-right / left-x-left | Left X 500→620→500; other pane unchanged | pass |
| right-xy | Right X 500→620 and Y 380→500 | pass |
| held-right / held-middle cancellation | Unknown delivery retained; owned child exit and declared release confirmed; independently all-up | pass |
| distinct fresh right/middle followups | Right-pane selected count 0→1 for each, after cleanup and fresh observation | pass |

Session close, native owner/marker/fixture exits, fixture exit 0, all-up input and clear
recovery were confirmed. One preparatory fixture activation occurred. No compatible
old workflow was repeated. Successful private receipt SHA-256:
`8c2cfeaafe9993ef0cc9e90d93755da1db3371d54881cb19610980fa09d237e3`.

The original and corrective preflights both stopped before session/input because the
hidden fixture was absent from discovery; both remain blocked. Direct owner approval
preceded the new visible-fixture attempt. Its private launcher adds a native-visibility
gate; product code was unchanged between the blocked and successful runs.

Scope limits: live click variants used points; element variants have synthetic routing
checks. Menu visibility is app-state evidence: the retained root-window PNG omits the
popup. The element-center contrast is a geometry inference, not an old-wheel rerun.
Cancellation uses a private held-input replacement through production MCP/controller/
supervision; this is not every failure cell or interrupted-double acceptance. The driver
was explicitly interrupted after its saved receipt and confirmed native cleanup because
terminal stdin stayed open; no natural driver exit is claimed. Publication remains separate.

`trace_computer_doctor.support` declares version 1 of TRACE's wrapper contract for pinned winapp 0.7.1: action forms, limits, key syntax, coordinate origin and observation requirements. It describes intended support, not installed provider identity or successful target control. The diagnostic's existing engine/version and `readiness.native` report the actual backend check; `readiness.target.ready: null` means the target has not been checked.

The method adapter separately reports configured transport/schema compatibility, native runtime readiness and unchecked target readiness. Missing providers retain an unavailable reason. An older server without a support descriptor remains usable under local conservative validation, with support explicitly unknown. Incomplete, contradictory or unsupported descriptors disable the adapter; compatible descriptors expose only the known local contract. This does not install browser, application or artifact providers. JSON Schema string lengths count Unicode code points, so field descriptions declare UTF-16 units and the MCP handler enforces the shared runtime limit before reaching the controller.

The adapter reports the accepted server's observation TTL; the native server enforces it. The method coordinator retains its separate freshness guard. Capability discovery does not certify that an individual capture is still fresh at dispatch.

## V2 compatibility boundary (2.0.0)

Package `2.0.0` changes the default `trace_computer_act` result, which the V1 boundary below treats as a major change ([token cost incident](https://github.com/mogesjohnson/trace-workbench/pull/97), P0-3). The six 1.x tool names, action forms, units, authority, outcome and cleanup meanings are otherwise unchanged, `support.contractVersion` stays 1, and `trace_computer_launch` is added.

- **Act result.** `returnObservation` is `summary` by default. A completed result no longer contains `observation`; it contains `observationId` and `summary` instead, and no image. `returnObservation: "full"` restores the 1.x result. `"none"` returns only `actionId`, `outcome`, `verification` and `observationId`. Not-dispatched and unknown results are unchanged.
- **Observation image.** `trace_computer_observe` accepts `screenshot: "none" | "scaled" | "full"` (default `full`, so the 1.x form is unchanged). Accessibility mode allows only `none`; screenshot mode does not allow `none`.
- **Windows confirmation boxes (after 2.3.0).** "Destination Folder Access Denied", "Replace or Skip Files" and File Explorer's Yes/No boxes open with the focus on the button that says yes, so Enter confirms them unread. `type_text` and every key except escape and tab are refused there with `confirmation_box` (`not_dispatched`). Click or invoke the button you mean. The Run box, Properties, one-button messages and other applications' dialogs are unchanged.
- **Capture retry (after 2.3.0).** winapp's `GetDIBits` failure during a screenshot is repeated once; any other capture failure is reported at once.
- **System-reserved keys.** winapp 0.7.1 refuses system-reserved combos (alt+f4, win+<key>, alt+tab, ctrl+esc, ctrl+alt+del) before sending any input. TRACE reports the refusal as `not_dispatched` with `invalid_arguments`, and the session stays usable. Close a window with its Close button.
- **Scoped observation.** `trace_computer_observe` accepts `rootElementId` (one subtree) and `interactiveOnly`. Coordinates, bounds and the image stay window-level.
- **interactiveOnly filter.** TRACE filters the normal UIA read; it does not use winapp `-i`, which drops Documents. It keeps control types (buttons, menu, tab, list, tree and data items, edits, combo boxes, links, check and radio buttons, sliders, spinners, header items), Documents, Text with a value and nodes with a toggle or expand state. `isInvokable` counts only outside structural types, because Firefox (Gecko) reports it on every node. It drops Separators, ScrollBars with their parts, Edit and Text fields inside list, tree and data items, and a ComboBox's own Open button. File dialogs list each date group twice, as the group and its header, so a Group with the same name and expand state as its nearest kept Group is dropped with that header's Buttons; the kept Group still offers expand and collapse. The rule does not match on names, so it works in any language, and a same-named folder inside a folder stays. Kept controls hang under their nearest kept ancestor.
- **Lean elements.** With `interactiveOnly`, elements omit `className`, and omit `enabled`, `offscreen` and `secondaryActions` when they are `true`, `false` and `[]`. The server keeps the full element for dispatch and stale checks. Since the 2.1.0 rerun fixes (M7), a lean element also omits `automationId` when it equals the element `id`, and an `interactiveOnly` observation returns a lean envelope: `window` keeps only `id`, `pid`, `processName` and `title` (open_session returned the full identity, and `bounds` stays top-level), `focused` takes the compact act-summary form plus `available: true` (no `provenance`, `focusPath` or `nativeSelector`), and `targetState` omits its constant `provenance`. The default mode is unchanged. On the rerun's Firefox depth-2 read (7,340 characters) the element and window trims alone remove 892. Measured on synthetic trees shaped like live captures: Firefox at depth 6 is 7,624 characters (was 18,094); Save As at depth 3 is 4,440 and at depth 8 is 10,060 (was 20,882 live at depth 8); Notepad keeps its `Text editor` Document. Each further Save As row adds about 175 characters.
- **Out-of-tree document reads.** A `documentElementId` that is not in the observed tree fails with `stale_element` and `reason: "not_in_observed_tree"`; the message says to raise `accessibilityDepth` or set `rootElementId` to the control's parent. Dispatch and the post-action refresh reuse the scope; a refresh whose scope root was removed covers the whole window and reports `scopeLost: true`.
- **Window listing.** `trace_computer_list_windows` returns `id`, `pid`, `processName`, `title`, `width`, `height` and, when set, `foreground` and `ownerWindowId`. Tiny, shell and helper windows are omitted and counted. `verbose: true` restores every window and every 1.x field. `processName` and `title` filter the list. `open_session` looks up an ID missing from the last listing once.
- **Closed target.** `target_closed_after_dispatch` reports input that completed before its window closed; it replaces `unknown`/`internal_error` for that case only. A keyboard close (ctrl+w, ctrl+shift+w, alt+f4) can leave no foreground window for a moment. After an owned input process exits, the native owner waits for a foreground, polling every 25 ms for up to 1,000 ms, before it proves input release; the desktop, process access, integrity and stable-foreground checks then run unchanged. A foreground still missing after 1,000 ms keeps today's `foreground_unavailable` quarantine. The input-busy check before dispatch and `computer recover` do not wait.
- **Typed text check (2.1.0, M7).** `type_text` reads the focused control's text before input and polls it for up to 1,500 ms afterwards. winapp 0.7.1 sends text longer than 16 characters in paced 16-character chunks, and in the 3 November rerun Notepad dropped the second chunk while SendInput reported success. The bridge therefore types one character per call, 15 ms apart, when the focused control is Notepad's (`RichEditD2DPT`) and the text has at most 800 characters; other controls and longer texts keep the chunks. Only the changed part of the text counts: TRACE fits the typed text into one changed span (the caret, or a replaced selection), so text already in the control cannot stand in for a dropped chunk. When the typed text does not fit, the act still refreshes the observation and returns `outcome: "unknown"` with `error.code: "text_not_delivered"`, `error.textDelivery: { status: "missing", prefixFound }` (how many leading characters of the typed text the changed span holds; `prefixFound: 0, unchanged: true` when the text did not change) and the usual `observationId` and summary, which authorize the next action. A control can also change typed text (autocorrect, an input mask, a length limit), so read the control before typing again. A completed result carries `nativeResult.textDelivery`: `verified`, or `not_checked` with `reason` `control_characters` (the text holds Enter or Tab, which may submit or move focus), `text_unreadable` (no TextPattern, a password field, more than 4,096 characters, or a changed control; polling stops at the first unreadable read) or `text_unchanged` (the text did not change but already holds the typed text, as when retyping an identical selection). The text is read before focus is verified, or focus is verified again after the read, so input cannot go to a control focused in between. The check costs one document read before input and at least one after.
- **Response size.** Every result carries `_meta["trace/response"].responseBytes`.
- **Compact doctor (P2-1).** `support` is compact by default: the action names, `detail: "compact"` and `sha256` of the full descriptor (2,431 characters for a ready doctor in the test, against 5,957 before). `verbose: true` returns the full 1.x descriptor. A compact declaration is compatible only when its digest matches the local descriptor; a full one is compared as before.
- **Opt-in metrics (P2-1).** `trace_computer_observe` returns `metrics` and `_meta["trace/projection"]` only with `metrics: true`; an act refresh follows the consumed observation. See [observation metrics](OBSERVATION_METRICS.md).
- **Observe speed (2.1.0, [PR 118](https://github.com/mogesjohnson/trace-workbench/pull/118)).** The native owner hashes each provider once per session, through a handle that refuses writes, deletion and renames until the session closes; each later launch only confirms that the path still names that file. A pinned window's identity is proved by the bridge's guarded bounds receipt, so the winapp `status` read and the back-to-back identity checks are gone. A no-image observe now makes 8 provider launches instead of 12. Measured live on 3 November 2026 (`metrics: true`, `screenshot: none`, four samples each): Notepad at depth 2 took 1,652–1,899 ms (median 1,700) against 2,849–4,367 ms (median 2,916) before; Save As at depth 3 with `interactiveOnly` took 1,939–2,417 ms (median 2,248) against 2,741–2,789 ms (median 2,758). The identity stage fell from 1.29–1.41 s to 0.36–0.43 s. In one session, the first two observes after a launch failed with `native_timeout` for a reason not yet known; a new session then passed every sample.
- **Field values.** A look and `read "*"` give what an Edit, ComboBox, Spinner or Slider holds as `value`, cut at 500 characters with "…". A password field (`IsPassword`), and everything inside one, gives no value. When the native bridge cannot serve and the pinned engine answers, no values are given, since that engine does not say which field is a password.
- **Document readback (P2-2).** `documentElementId` reads a `Document`/`Edit` control without an AutomationId (Notepad's RichEdit) through `winapp ui get-value`, after `get-property` confirms the same element, a non-password control and TextPattern support. The text is cut at 4,096 UTF-16 units. The supervisor allow-list gained both read-only verbs, so 2.0 needs `computer setup` rerun.
- **Launch (P2-3).** `trace_computer_launch { app }` starts an App Paths EXE, or a program of the Start menu by its exact shown name or file name, by name without a shell and returns its windows in the listing form; `open_session` takes their IDs. It holds the desktop lease, so it fails with `desktop_busy` while a session is open. URIs and paths are `application_unsupported`; an `unknown` launch is not repeated automatically (`application_already_attempted`). The Start menu is read only when App Paths has no such name. Entries with arguments, console programs, terminals, Claude and uninstallers are refused with the reason; two different programs of one name are `ambiguous_application`; an unknown name returns near names.
- **Packaged apps (2.1.0, M3).** `trace_computer_launch` also starts packaged apps by AUMID through `IApplicationActivationManager` in the window bridge, with no shell process. `settings` is the one friendly name; any other packaged app takes its exact AUMID (`PackageFamilyName!AppId`), which must be declared by a package installed for the current user. Settings pages launch through protocol activation on the Settings AUMID, limited to an exact allowlist: `ms-settings:display`, `sound`, `notifications`, `power`, `storage`, `about`, `bluetooth`, `network-status`, `personalization`, `dateandtime` and `windowsupdate`. Every other URI stays `application_unsupported`. Settings runs in an `ApplicationFrameHost.exe` frame, so a window is accepted only when it is new since the pre-launch snapshot and its own process, or the `CoreWindow` it hosts, reports the activated AUMID; the result then has `handedOff: true`. Anything less stays `unknown`. If the app already has a window before the launch, that window is brought to the front and returned with `alreadyOpen: true`; nothing is started again. A terminal or Claude is refused with `protected_window`. A sleeping Store app keeps a cloaked frame, which does not count as open: the launch wakes it. Doctor reports `launch: { catalog: ["app-paths", "packaged"], shell: false, uri: "allowlist" }`.
- **Owned modals (P2-4).** `observe` and `act` report `ownedModal` when the session window is disabled by a dialog it owns (same process lifetime). `observe { followModal: true }` retargets the session; when the dialog closes after an action the session returns to the owner (`returnedToOwner: true`).
- **Discovery.** `trace_computer_doctor` advertises `actResult.returnObservation`, `observationModes.screenshotModes`, `observationScope`, `windowListing` and `responseSize`. Older servers reject the new input fields under their strict schemas.

**Migration.** A client that reads `result.observation` after `trace_computer_act` must pass `returnObservation: "full"`, but only when doctor advertises `actResult.returnObservation` containing `full`. `src/computer/act-compat.cjs` implements this check. The method adapter (`src/method/trace-adapter.cjs`) and the acceptance scripts use it, so they keep their post-action evidence against 2.x servers and stay compatible with 1.x servers. Agents that only need the next `observationId` can use the default. A client that reads identity fields from the window listing passes `verbose: true` once doctor advertises `windowListing.verbose`. A client that reads `support.actions` from doctor passes `verbose: true`, and one that reads `metrics` passes `metrics: true` to observe. The [2.0.0 release notes](RELEASE_2.0.0.md) repeat this.

## V1 compatibility boundary

For the opt-in current-session capture policy, see [capture retention](CAPTURE_RETENTION.md).

The compatibility contract now lives in [COMPATIBILITY.md](COMPATIBILITY.md): covered surfaces, version rules, result fields, identifier lifetimes, error codes, deprecation and support. Published `1.x` and `2.x` archives keep the text they shipped with. The heading stays because release notes link here.

## Selective observations

`trace_computer_observe` accepts optional `mode: 'full' | 'accessibility' | 'screenshot'`. Omission or `full` preserves the existing combined PNG/controls response and single-use input authority. Both selective modes return a fresh evidence ID with `mode` and `actionable: false`; they revoke the prior full observation and cannot authorize any action, including activation, keys or element actions. Request and inspect a fresh full observation before input. Failed selective capture also leaves prior authority revoked; invalid mode/depth rejected before observation does not consume it.

`accessibility` returns controls/depth, focus, target state and physical bounds without screenshot, capture-method or pixel-coordinate provenance. The backend skips the screenshot command; no PNG file, stat/read, hash/base64 or MCP image is produced. `screenshot` returns PNG evidence plus window/focus/target metadata, omitting public `elements` and `accessibility`. Since item 15 it performs no UIA work; see [visual observation](VISUAL_OBSERVATION.md).

Full and accessibility modes retain readable UIA root, identity, ownership, geometry and focus checks. Screenshot mode retains native lifetime and geometry checks and needs no readable UIA root. Observation can restore/focus the target; evidence-only does not mean free of desktop side effects. An app without a readable UIA root can be seen in screenshot mode, but input still needs a full observation with a readable root. Action refresh stays full at the retained depth; the existing method adapter continues requesting full and keeps strict image validation. Discover the live `mode` schema and additive `doctor.observationModes` metadata before using selective modes; older servers reject the new input. The V1 action-support descriptor and published v1.0.0 archive are unchanged.

Synthetic tests verify omitted native capture/PNG work, authority invalidation, retained guards and MCP image projection. No live latency improvement or new native acceptance is claimed.

## Storage and recovery

Frames and a metadata journal are stored locally under the OS user's TRACE computer-data directory. `TRACE_COMPUTER_RUNTIME` can select another absolute artifact directory; this does not change the global per-user desktop lease. Journals omit typed text, editable values and screenshot bytes. Frames themselves can contain private content.

The current implementation starts a detached native supervisor per desktop session. It owns the global per-user lease and marker and assigns each operation child to a kill-on-close job while suspended. Mutating input has a durable encrypted recovery record before execution. Session readiness and operation completion are published only after their corresponding native lifecycle gates. Cancelled/failed input returns an unknown outcome when delivery cannot be established; re-observe before deciding whether to retry. Human activity or other automation can still change the desktop.

The marker does not activate a window or intercept clicks. If it cannot start, the session is rejected. If it exits unexpectedly, TRACE stops further input and cancels in-flight work. Verify the action outcome and cleanup, then close the failed session before reopening. The glow shows desktop ownership; it does not isolate the user from input. [Background worker research](BACKGROUND_WORKER.md) records the separate VM/PC proposal and acceptance requirements.

Interrupted operations get a bounded drain interval, job termination and exit verification before declared keyboard/buttons are balanced. Failed or unconfirmed cleanup retains per-user recovery state across controllers and artifact directories. Restarting a server does not clear it. Inspect and apply recovery with:

```powershell
node bin/trace.cjs computer recover --check
node bin/trace.cjs computer recover --apply
```

If the native owner itself dies while its controller lives (a crash, or a kill in Task Manager), the controller runs that same apply once, so that no button or key stays down. The action still reports `supervisor_exited` with outcome `unknown`, `recovery.reason` is `owner_exited`, and the session has to be closed and reopened. After a stop that the owner reported, such as Escape, nothing is applied automatically; a failed apply keeps the quarantine.

A failed session release is cached by the running server. From 2.1.0, a later `close_session` on that session re-checks durable state: when the native owner has exited and `recover --check` reports no recovery required, it confirms with `recoveredExternally: true` and frees the desktop lease without an MCP reconnect. While the cached failure waits for that close, doctor reports `supervision.code: "release_pending_recovery"`. A present recovery record, an owner that has not exited or an unreadable recovery state still returns the original error.

Inspection does not clear state. Apply validates recorded process creation/user/session identity, confirms owned-process exit and verifies input release before clearing. Unavailable foreground/desktop input access remains unresolved. Physical Escape during held mouse and keyboard input has passed scoped acceptance; a separate injected Escape case remained an ordinary action. [The gap-closure checkpoint](GAP_CLOSURE_STATUS.md) distinguishes source, ordinary operation and recovery receipts. Controlled held-mouse timeout, chord cancellation and failed-acknowledgement mouse quarantine also have passing MCP evidence with independent release and exact follow-up; other recovery cells remain incomplete. The historical alpha.3 primitive is not substituted for those cases.

The [method library](../src/method/README.md) composes six of these tools, all but `trace_computer_launch`, with ready structured-browser, application-recipe and artifact providers. Its canonical guidance is installed as one manifest-owned skill bundle. A supplied Playwright Page and host-specific application ownership inspector remain explicit runtime dependencies; installing instructions alone cannot provide them. Clipboard transactions are explicitly text-only and reject unsupported formats before mutation. Before any native paste, durably defer automatic restoration; acknowledge input quiescence only after owned native cleanup is independently confirmed. Helper EOF or close then preserves recovery instead of exposing private original bytes to an uncertain late paste. Actual paste/restoration acceptance is separate from native input acceptance.

To recover configuration, close the affected host, restore its matching backup, and reconnect. Restore the shared skill and discovery copies together if rolling back. Existing differing entries are reported as conflicts rather than silently replaced.

## Known issue: observation token cost

On 2 November 2026 a 3-task desktop run consumed most of a 420k-token context. Causes and measurements are in [the incident report](OBSERVATION_TOKEN_COST_INCIDENT.md). 2.0.0 made the act result compact by default and 2.1.0 made `interactiveOnly` leaner. Keep requests small: request the smallest `accessibilityDepth` that contains your target (start at 2) and prefer `mode: "accessibility"` for checks that do not need input authority.

## Verify

[Observation metrics and the fixed measurement recipe](OBSERVATION_METRICS.md) describe numeric cost diagnostics. Preparing instrumentation does not establish a latency improvement or start a desktop benchmark.

```powershell
npm run check
npm test
npm run test:computer:mcp
```

The stdio check discovers tools and calls diagnostics without controlling an app. The opt-in `npm run test:computer:live` builds and opens an owned WinForms fixture, operates only that window, records local frames and shuts it down. Each run gets a fresh evidence directory; explicit report paths also require a new directory so failed attempts remain intact. It is separate from normal CI and from a live model-host acceptance test.
