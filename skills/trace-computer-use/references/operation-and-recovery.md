# Native operation and recovery

## Ground the action

A full-mode TRACE observation belongs to one exact session/window, authorizes one action, and expires after 60 seconds. When the connected schema offers `screenshot: "none"`, full mode still authorizes one action without returning an image. The separate `accessibility` and `screenshot` modes return evidence only and revoke prior input authority. Observe again in full mode before input. Any observation mode can restore or focus the target.

Select elements from the current observation. Keep integer window-local physical coordinates distinct from physical screen element bounds, resized image previews, and browser CSS pixels. For coordinate input, retain a current full-mode image at the resolution the action needs. Multiply scaled image pixels by `scale.factor` to get window-local physical pixels. Changed geometry or identity requires fresh evidence.

Use an enabled element for suitable `invoke` or `set_value`; otherwise ground a coordinate action in the PNG. In a Windows file dialog, type the File name in one call without the pointer: `accessibility_action` `focus` on the box, `then` ctrl+a and `type_text`. TRACE refuses `set_value` there because the dialog would save under its previous name. Read a value back before relying on it. When `accessibility.truncated` is true and relevant controls are deeper, request a larger `accessibilityDepth` within 1–32, or scope the observation to the relevant subtree with `rootElementId`. The server retains the depth, scope and `interactiveOnly` filter for action validation. An element outside the observed scope is not targetable until it is observed. A `documentElementId` outside the observed tree fails with `stale_element` and `reason: "not_in_observed_tree"`: raise `accessibilityDepth` until the control is listed, or set `rootElementId` to its parent. After a miss, measure the target again; nearby repeated guesses do not repair the evidence.

Before literal text, Ctrl+A, Space, or another shortcut, establish the intended control's focus. Inspect the available `focused` envelope and its provenance/unavailable reason. Foreground-window identity alone cannot prove which field receives input. If focus evidence is unavailable or ambiguous, deliberately focus the intended control and inspect current evidence before typing; gather another structured read if necessary.

Activation and native input use the active unlocked desktop. Plan before claiming ownership and keep desktop blocks bounded. A separate account or Task View is not background isolation. Retain observed physical monitor/DPI/capture configuration for coordinate acceptance. Topology changes invalidate affected evidence.

## Dispatch, effect, and cleanup

Keep preparatory activation/restoration, primary input, observed effect, and physical cleanup separate.

| Outcome | Continuation |
| --- | --- |
| `not_dispatched` | Resolve the condition, obtain fresh evidence, then permit at most one corrective retry for the same step |
| `completed` with fresh state | Independently inspect the declared effect; delivery alone does not complete the requested result |
| `unknown`, missing receipt, native failure, or failed post-action capture | Reinspect the original target/effect; it may already have happened |
| `unknown` with `text_not_delivered` | The changed text holds only `textDelivery.prefixFound` leading characters of the typed text; the control may have dropped or changed input. Read the control from the returned observation before typing again |
| Recovery required, cleanup uncertain, or native exit unconfirmed | Preserve quarantine; stop affected desktop input until independent recovery verification |

If a fresh read proves the intended effect occurred, continue without replay. If it proves absence and cleanup is safe, changed preconditions/evidence can justify the one corrective retry. Keep unresolved effects pending. A different provider or restarted process cannot clear them.

A real modal can disable its parent even when the parent's UIA children appear enabled. When `observe` or `act` reports the expected `ownedModal` with a single candidate and the schema exposes `followModal`, request a full observation with `followModal: true` under the same lease. TRACE picks the first eligible dialog at follow time. Verify the returned `window.id` against the expected `ownedModal.windowId` before acting. A reported `ownedModal.count` greater than one requires exact discovery instead of following the first candidate.

`target_closed_after_dispatch` means input was sent and the target window then closed. With `returnedToOwner: true`, the session is already back on the owner in `windowId` with a fresh observation. Verify the effect and continue from the owner's evidence under the same lease. For full act results, read `observation.observationId` and any `observation.ownedModal`. For summary or none, read `observationId` and any `ownedModal` at the top level. If the window closed without a return, close the session and verify the effect in the remaining window or artifact.

If following is unavailable or the target cannot be confirmed, use a separate session only when cleanup is safe. This also applies to a proven `not_dispatched` `window_blocked` result. Use current discovery to identify the exact enabled dialog owned by the blocked parent. Close the current session, open and observe that dialog by ID, then rediscover and observe the parent if needed after the dialog closes. Keep the same user effect and give each grounded action step its own retry history. Leave the effect pending if exact discovery cannot resolve the target.

Physical quarantine follows the affected desktop across controllers/sessions. Independent reads may continue. A ready application API may complete an unrelated effect when it neither activates/sends input to that desktop nor changes or depends on the unresolved effect. Preserve the original uncertainty and cleanup obligation.

## Clipboard transactions

Use an available clipboard adapter only within its declared format support. TRACE's text-only adapter rejects unsupported formats before mutation; a clipboard containing text can also contain rich or application formats. Preserve a rejected clipboard rather than stripping those formats to make a test pass.

Keep original clipboard bytes and metadata private. Verify the synthetic/requested text and current clipboard ownership immediately before paste. Establish exact target focus and send one paste; after an uncertain reply, inspect the original target before considering another action.

Before any native input can use the temporary clipboard, durably defer automatic restoration with the adapter's `deferAutomaticRestore` operation. Restore originals only after owned native work has drained/exited, the session is closed, input is independently released and quarantine is clear. The host's `inputQuiescent` acknowledgement must describe that actual proof. A helper EOF, failed close or a new controller cannot supply it. If the clipboard changed or cleanup remains uncertain, retain protected recovery and do not abandon it automatically. Fresh supported-byte comparison verifies restoration; it does not recreate clipboard history or original ownership.

## Recover and release

Marker loss stops input. Establish delivery/cleanup and close the failed session before reopening; a new capture alone does not restore the marker. Use the installed executor's documented recovery command and current diagnostics. `computer recover --check` is inspection; `--apply`, where implemented, must establish owned-process exit and released input before clearing recovery state. Retain an unresolved result instead of switching servers around it. After `--apply` clears recovery, call `close_session` on the stuck session again: it re-checks recovery and native owner exit, then returns `recoveredExternally: true` and frees the desktop with no server reconnect. Doctor's `supervision.code: "release_pending_recovery"` marks that state.

Claim native supervision, durable per-user quarantine, keyboard/mouse balancing, or physical Escape only at their actual tested scope. A source implementation, simulated coordinator, or MCP close receipt cannot independently prove physical input release or crash-safe ownership. Physical stop and interruption acceptance remain separate from ordinary successful actions.

Close owned sessions on completion, target transition, or inability to continue. A failed close leaves cleanup unresolved. Close only task-created applications/tabs/profiles; preserve attached user resources. Record human interruption separately from product failure.

For handoff/resume, keep minimal nonsecret structure: requested effects/steps, provider/target binding, retry budget, verification, artifacts, uncertainty, and cleanup obligations. Rebind current identities and reinspect effects, including previously completed ones. Keep credentials, arbitrary provider messages, typed payloads, and screenshot bytes out of generic checkpoints. Checkpoint recovery is not rollback of external service changes.
