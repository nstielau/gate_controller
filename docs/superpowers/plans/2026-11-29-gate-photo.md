# Shared gate photo implementation plan

**Goal:** Show a recognizable shared photo in a rounded card between the gate selector and hold controls. The user approved this layout and editing by assigned gate users.

**Architecture:** Separate callable photo APIs use the existing verified Google identity, App Check and exact enabled-device/access predicate. Store a bounded, normalized JPEG in a private `gatePhotos/<deviceId>` document. Do not put photo bytes in device lists, static assets, URLs, browser storage or service-worker caches. No image operation publishes MQTT or changes gate routing.

**Contract:** `getGatePhoto({deviceId})` returns `{deviceId, photo: null | {version, dataUrl}}`. `updateGatePhoto({deviceId, dataUrl})` accepts a JPEG/PNG/WebP data URL or null to remove and returns the same shape. Version is opaque. Maximum input is 1 MiB decoded, 16 million pixels, one frame; normalized output is JPEG at most 1280px on either edge and 300 KiB. Strip metadata and apply orientation before resizing. Access is checked before processing and inside a final transaction; reads are transactional with the device access record. Existing deny-all rules apply.

## Backend

- [x] Add behavior tests first: auth/access/topic/disabled rejection, valid photo shared between assigned users, invalid/oversized/animated/vector rejection, normalized output with metadata removed, revocation during processing, removal and no gate-field mutation.
- [x] Implement `firebase/functions/gate-photos.cjs` with real Sharp normalization and bounded Firestore storage, export the two callables from index.js with existing options. Pin Sharp in functions package and lockfile. Keep photo errors free of image data.
- [x] Add real local Firestore emulator tests for current access, transactional mutation and direct-client denial. Run focused unit/emulator suites.

## Browser

- [x] Add mobile browser tests first for empty state, upload/update/remove, gate/account/offline transitions, stale results, errors and no hold publication.
- [x] Add `web/gate-photo.js` to own image conversion and async generation guards; wire to gateway, app selection/auth/offline lifecycle, index and CSS. Add mocks only under web/test. Large phone photos are resized to JPEG before upload; reject unsupported browser decoding clearly.
- [x] Show a rounded full-width photo with Add/Change photo, replace/remove controls and shared-photo explanation. Preserve the full image when enlarged with native dialog. A photo failure never disables gate controls or displays a previous gate's image.

## Integration

- [x] Review both implementations and the authorization boundaries. Run `make test`, `make precommit`, `make web-test`; inspect the real test page on narrow/mobile layouts.
- [x] Update README/AGENTS with photo privacy and last-used-gate behavior. Commit and push approved changes, deploy production generated web/dist and Functions; run live production checks. Firmware base/native validation is tracked separately in the OTA-default plan.

Validated and deployed 2026-11-29: 157 host, 86 unit, 119 browser (one existing skip),
50 local Firestore emulator tests; pre-commit and production auth/API checks pass.
Commit e001044 contains the production feature. Real signed-in phone photo upload
and device Wi-Fi/registration remain user acceptance checks.

Approved refinement: use the Photo header design (third preview), with the image
across the top of the controls card, gate selector beneath, no visible Your gate
label, and a bottom-right 📷✏️ edit button retaining its accessible Change photo
name. Empty-state Add photo remains labeled.
