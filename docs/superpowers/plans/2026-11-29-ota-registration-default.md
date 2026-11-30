# Registration enables OTA by default

Approved: successful registration should make a board OTA-ready automatically,
while every firmware version remains explicitly assigned per board. Publishing
must never advance targets. New base 1.0.16; application 1.1.1/API2 includes
larger, branded TFT onboarding. CircuitPython major10/loader API2 remain aligned.

## Wire contract and server

New-base device registration requests include valid app_version, base_version,
board_id and `ota_auto: true` (false for explicit OTA_ENABLED=0). Automatic
provisioning requires base>=1.0.16, a known board, valid versions, explicit true,
and the existing physically bound private proof. Legacy requests stay unchanged.
The private device response may include:
`ota: {deviceId: <id>, boardId: <known board>, token: <random64hex>}`.
Never expose this through claim/status/browser/admin responses or URLs/logs.

Persist the token only inside the existing AES-GCM encrypted credential envelope;
store only its hash in devices/<id>.otaCredentialHash plus otaBoardId. Reuse the
same envelope/token on retries. New device firmwareTarget starts disabled with
no version and a monotonic initial sequence; preserve any existing target.
Support provisioning and authenticated maintenance for registered upgraded boards.
Existing manual OTA hashes must never rotate or be replaced. If a previous OTA
board/target exists but its hash was removed, treat this as revocation and do
not automatically recreate it. Also honor an explicit server-side disable marker.
Setup restart preserves identity, token and target; no MQTT publishes beyond the
existing credential-provisioning path. Check proof and registration generation
inside every relevant transaction. No automatic firmware assignment.

## Device/base

Parse/validate optional OTA credentials and bind them to actual device/board;
persist in NVM, independently from MQTT identity. Do not write secrets to app or
release artifacts. A lightweight USB-managed boot helper can read the existing
NVM format without importing code.py (which initializes hardware).

Explicit OTA_ENABLED=0 is an opt-out. Existing settings-based OTA identities keep
working. NVM automatic OTA is activated only after registration ACK; at an idle
safe point drain MQTT and recheck the hold lease before a deliberate activation
hard reset. Do not reset during active hold or on network failures. Never undo a
D1/D9 maintenance-recovery boot automatically: it retains USB write ownership
until an intentional hard reset. Boot chooses device/USB ownership before the
host mounts the drive; never bypass concurrent-write protection. NVM enabled
credentials then select normal OTA mode after the activation reset. Interrupted
activation safely resumes, without resetting identity or journals/sequence floor.

New firmware needs its one-time USB install. Do not enroll/update other boards,
change 990/37cc02 targets, or assign latest firmware implicitly. Validate on
attached26360e, preserving pairing proof/Wi-Fi/MQTT if already configured.

## Verification

TDD for server old/new eligibility, replay token stability, browser privacy,
revocation/manual enrollment preservation, registered maintenance and setup
restart. Host tests for token binding, legacy settings, explicit opt-out, NVM
boot selection, maintenance override, interrupted activation and active-hold
reset deferral. Bump protected base/version note together. Native CP probe on
26360e before USB install, full host/precommit/web suite, then physical boot/
registration/OTA-ready and passive connectivity checks. Do not actuate a gate.
