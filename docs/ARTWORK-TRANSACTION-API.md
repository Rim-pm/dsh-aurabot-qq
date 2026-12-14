# Trusted artwork delivery API

`api.core.hub.deliverArtwork(chatId, { artworkId, image, text }, opts)` is available only to the `purpose` module, including a supported user-source replacement of that module. It does not expose a general ungoverned sender.

Options: `{ enginePolicy: engineCredential(), enginePolicyName: "purpose", itemId }`. The module wrapper binds `sourceModule` itself. The Hub requires object identity with the policy registered by its existing outbound engine resolver under `purpose`; a lookalike object with `reserve` is rejected. Missing policy fails closed.

Only the current configured owner private chat is accepted. `image` must resolve directly inside the current Aurabot data root `modules-data/daily/images`, with the existing paint PNG filename pattern. Symlinks escaping that directory, empty images, invalid artwork IDs and blank captions fail before reservation.

One policy reserve owns exactly one OneBot message containing one image and one text segment. After normal cleaning and send hooks, the original image payload and a nonempty text segment must remain; stripping or replacing the image stops the send. Send hooks and sanitizers remain active. The transaction repeats total-switch, dryRun, owner and mute checks after awaited hooks.

The endpoint forces `sensitive:true`, `throwOnError:true` and private `strictArtwork` checks at `sendSegments`. No automatic outbox entry or path/base64 fallback is attempted. Caller-supplied `force` or `outboundDone` is not forwarded.

Results: `sent` only after a nonempty scalar message_id; `failed` only for local pre-send failure or definite gateway rejection; `blocked` for switches, mute, policy or hook rejection; `dry-run` for capture or dry-run; `unknown` for timeout, queued/missing/malformed receipt. `partial` is reserved for future explicit gateway partial confirmation; this single-message implementation does not invent it. No result retries automatically.

One finally commit uses sent / failed / uncertain. Timeout or malformed receipt is uncertain and cannot refund into a resend. A commit exception is logged but does not retransmit or erase the real sending result. Only strict valid receipts increment successful-send accounting and proactive chat history. Simulation returns before reserve/commit.

Validation: direct execution `node test/artwork-delivery.test.mjs` runs helper tests plus real sendSegments and module-wrapper source extracted into isolated VM fixtures. Network, filesystem image source, policy, hooks and OneBot are fixtures; no real QQ or personality calls.

Base commit: c69fb73c67c7265f9329495f8e3cb8cb4522ce56. This patch is source-only; it is not installed into the local running package.
