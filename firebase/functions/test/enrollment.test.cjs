const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createHash, randomBytes} = require("node:crypto");
const {createEnrollment, createRegistrationHandler, CLAIM_MS, PROVISIONING_LEASE_MS} = require("../enrollment.cjs");
const start = 1800000000000;
const auth = {uid: "owner", token: {email_verified: true, firebase: {sign_in_provider: "google.com"}}};
const digest = value => createHash("sha256").update(value).digest("hex");
const privateSecret = () => randomBytes(32).toString("hex");
function memoryDb(initial = {}) {
  const records = new Map(Object.entries(initial));
  const tx = {
    async get(target) { const value = records.get(target.path); return {exists: value !== undefined, data: () => structuredClone(value)}; },
    async getAll(...targets) { return Promise.all(targets.map(target => this.get(target))); },
    set(target, data) { records.set(target.path, structuredClone(data)); },
    update(target, data) { if (!records.has(target.path)) throw new Error("missing"); records.set(target.path, {...records.get(target.path), ...structuredClone(data)}); },
  };
  return {doc: path => ({path}), async runTransaction(fn) { return fn(tx); }, get: path => records.get(path), records};
}
function fixture() {
  const db = memoryDb(), secret = privateSecret(), code = digest(secret), id = "ab12cd", calls = [], hooks = {};
  db.records.set("devicePairingBindings/" + id, {pairingCode: code});
  let time = start;
  const broker = {async provision(value) { calls.push(value); if (hooks.provision) await hooks.provision(value); }, async remove() { throw new Error("Identity must never be deleted during retries"); }};
  const api = createEnrollment({db, broker, now: () => time});
  const request = {auth, data: {deviceId: id, pairingCode: code, nickname: "  Garden gate  "}};
  return {db, secret, code, id, calls, hooks, api, request, device: {device_id: id, device_secret: secret}, key: digest(id + ":" + code), advance(ms) { time += ms; }};
}

test("claims require verified Google identity, pairing code and a valid optional nickname", async () => {
  const f = fixture();
  await assert.rejects(f.api.claim({...f.request, auth: undefined}), {publicCode: "unauthenticated"});
  for (const token of [{email_verified: false, firebase: {sign_in_provider: "google.com"}}, {email_verified: true, firebase: {sign_in_provider: "password"}}]) {
    await assert.rejects(f.api.claim({...f.request, auth: {...auth, token}}), {publicCode: "permission-denied"});
  }
  for (const data of [{deviceId: f.id}, {...f.request.data, pairingCode: "bad"}, {...f.request.data, nickname: " "}, {...f.request.data, nickname: "x".repeat(81)}, {...f.request.data, nickname: "a\nb"}]) {
    await assert.rejects(f.api.claim({...f.request, data}), {publicCode: "invalid-argument"});
  }
  const result = await f.api.claim({...f.request, data: {...f.request.data, deviceId: " AB12CD "}});
  assert.deepEqual(result, {deviceId: f.id, state: "pending", expiresAtMs: start + CLAIM_MS});
  assert.equal(f.db.get("claims/" + f.key).nickname, "Garden gate");
  assert.equal(f.db.get("claims/" + f.id), undefined);
});

test("unrelated fake QR codes cannot reserve the real device's claim", async () => {
  const f = fixture();
  await assert.rejects(f.api.claim({...f.request, auth: {...auth, uid: "attacker"}, data: {...f.request.data, pairingCode: digest("fake")}}), {publicCode: "failed-precondition"});
  await f.api.claim(f.request);
  await assert.rejects(f.api.register({device_id: f.id}), {publicCode: "invalid-argument"});
  await assert.rejects(f.api.register({device_id: f.id, device_secret: f.code}), {publicCode: "failed-precondition"});
  assert.equal(f.calls.length, 0);
  const result = await f.api.register(f.device);
  assert.equal(result.deviceId, f.id);
  assert.deepEqual(f.db.get("devices/" + f.id).allowedUsers, [auth.uid]);
});

test("attacker-chosen secrets and matching forged claims cannot bypass the trusted USB binding", async () => {
  const f = fixture(), attackerSecret = privateSecret(), attackerCode = digest(attackerSecret);
  const request = {...f.request, auth: {...auth, uid: "attacker"}, data: {...f.request.data, pairingCode: attackerCode}};
  await assert.rejects(f.api.claim(request), {publicCode: "failed-precondition"});
  const fakeKey = digest(f.id + ":" + attackerCode);
  assert.equal(f.db.get("claims/" + fakeKey), undefined);
  // Even a legacy fake pending claim predating trusted binding enforcement cannot enroll.
  f.db.records.set("claims/" + fakeKey, {uid: "attacker", state: "pending", expiresAtMs: start + CLAIM_MS});
  await assert.rejects(f.api.register({device_id: f.id, device_secret: attackerSecret}), {publicCode: "failed-precondition"});
  assert.equal((await f.api.status(request)).state, "unknown");
  assert.equal(f.calls.length, 0);
  assert.equal(f.db.get("devices/" + f.id), undefined);
  f.db.records.delete("devicePairingBindings/" + f.id);
  await assert.rejects(f.api.claim(f.request), {publicCode: "failed-precondition"});
  await assert.rejects(f.api.register(f.device), {publicCode: "failed-precondition"});
  assert.equal(f.db.get("devicePairingBindings/" + f.id), undefined);
});

test("provisioned credentials replay privately without rotation and require device acknowledgment", async () => {
  const f = fixture();
  await f.api.claim(f.request);
  const first = await f.api.register(f.device);
  assert.equal(first.username, "gate-" + f.id);
  assert.equal(first.commandTopic, `gate/v1/devices/${f.id}/command`);
  assert.equal(first.statusTopic, `gate/v1/devices/${f.id}/status`);
  assert.equal(f.db.get("devices/" + f.id).name, "Garden gate");
  assert.equal(f.db.get("devices/" + f.id).enabled, false);
  const serialized = JSON.stringify([...f.db.records]);
  assert.equal(serialized.includes(first.password), false);
  assert.equal(serialized.includes(f.secret), false);
  assert.equal((await f.api.status(f.request)).state, "provisioning");
  assert.deepEqual(await f.api.register(f.device), first);
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.api.register({...f.device, device_secret: f.code, action: "complete"}), {publicCode: "failed-precondition"});
  assert.equal((await f.api.status(f.request)).state, "provisioning");
  assert.deepEqual(await f.api.register({...f.device, action: "complete"}), {deviceId: f.id, state: "registered"});
  assert.equal(f.db.get("devices/" + f.id).enabled, true);
  assert.equal((await f.api.status(f.request)).state, "registered");
  assert.deepEqual(await f.api.register({...f.device, action: "complete"}), {deviceId: f.id, state: "registered"});
  assert.deepEqual(await f.api.register(f.device), first);
  assert.equal(f.calls.length, 1);
  for (const result of [await f.api.claim(f.request), await f.api.status(f.request)]) {
    assert.equal(JSON.stringify(result).includes(first.password), false);
    assert.equal(Object.hasOwn(result, "username"), false);
  }
});

test("binding changes block both broker finalization and later acknowledgment", async () => {
  const f = fixture(); await f.api.claim(f.request);
  f.hooks.provision = async () => { f.db.records.set("devicePairingBindings/" + f.id, {pairingCode: digest("replaced")}); };
  await assert.rejects(f.api.register(f.device), {publicCode: "unavailable"});
  assert.equal(f.db.get("devices/" + f.id), undefined);
  await assert.rejects(f.api.register(f.device), {publicCode: "failed-precondition"});
  f.db.records.set("devicePairingBindings/" + f.id, {pairingCode: f.code});
  f.hooks.provision = undefined;
  await f.api.register(f.device);
  f.db.records.delete("devicePairingBindings/" + f.id);
  await assert.rejects(f.api.register({...f.device, action: "complete"}), {publicCode: "failed-precondition"});
  assert.equal(f.db.get("devices/" + f.id).enabled, false);
  f.db.records.set("devicePairingBindings/" + f.id, {pairingCode: f.code});
  await f.api.register({...f.device, action: "complete"});
  assert.equal(f.db.get("devices/" + f.id).enabled, true);
  assert.deepEqual(f.calls[0], f.calls[1]);
});

test("claim expiry and ownership never allow takeover of provisioned or existing devices", async () => {
  const f = fixture();
  await f.api.claim(f.request);
  await assert.rejects(f.api.claim({...f.request, auth: {...auth, uid: "other"}}), {publicCode: "failed-precondition"});
  f.advance(CLAIM_MS + 1);
  assert.equal((await f.api.status(f.request)).state, "expired");
  await assert.rejects(f.api.register(f.device), {publicCode: "failed-precondition"});
  assert.equal(f.calls.length, 0);
  await f.api.claim(f.request);
  await f.api.register(f.device);
  f.advance(CLAIM_MS + 1);
  await assert.rejects(f.api.claim({...f.request, auth: {...auth, uid: "other"}}), {publicCode: "failed-precondition"});
  await f.api.register({...f.device, action: "complete"});
  assert.deepEqual(await f.api.claim(f.request), {deviceId: f.id, state: "registered", owned: true});
  assert.equal((await f.api.status({...f.request, auth: {...auth, uid: "other"}})).state, "unknown");
  const old = fixture();
  old.db.records.delete("devicePairingBindings/" + old.id);
  old.db.records.set("devices/" + old.id, {enabled: true, allowedUsers: [auth.uid], commandTopic: `gate/v1/devices/${old.id}/command`});
  assert.deepEqual(await old.api.claim(old.request), {deviceId: old.id, state: "registered", owned: true});
  assert.equal(old.db.get("devices/" + old.id).name, undefined);
  await assert.rejects(old.api.register(old.device), {publicCode: "failed-precondition"});
});

test("broker failure and stale reservations retry identical credentials without deletion", async () => {
  const f = fixture();
  await f.api.claim(f.request);
  f.hooks.provision = async () => { throw new Error("private broker detail"); };
  await assert.rejects(f.api.register(f.device), {publicCode: "unavailable"});
  await assert.rejects(f.api.register({...f.device, action: "complete"}), {publicCode: "failed-precondition"});
  f.hooks.provision = undefined;
  const result = await f.api.register(f.device);
  assert.deepEqual(f.calls[0], f.calls[1]);
  assert.equal(result.password, f.calls[0].password);
  const g = fixture();
  await g.api.claim(g.request);
  let release, entered;
  const inBroker = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  g.hooks.provision = async () => { entered(); await blocked; };
  const first = g.api.register(g.device);
  await inBroker;
  await assert.rejects(g.api.register(g.device), {publicCode: "unavailable"});
  g.advance(PROVISIONING_LEASE_MS + 1);
  g.hooks.provision = undefined;
  const recovered = await g.api.register(g.device);
  release();
  await assert.rejects(first, {publicCode: "unavailable"});
  assert.deepEqual(g.calls[0], g.calls[1]);
  assert.deepEqual(await g.api.register(g.device), recovered);
  assert.equal(g.db.get("devices/" + g.id).enabled, false);
});

test("a lost database finalization retries the already-provisioned broker credentials", async () => {
  const f = fixture(); await f.api.claim(f.request);
  const transaction = f.db.runTransaction.bind(f.db);
  let loseFinalization = false;
  f.hooks.provision = async () => { loseFinalization = true; };
  f.db.runTransaction = async callback => {
    if (loseFinalization) { loseFinalization = false; throw new Error("database unavailable after broker acceptance"); }
    return transaction(callback);
  };
  await assert.rejects(f.api.register(f.device), {publicCode: "unavailable"});
  assert.equal(f.db.get("devices/" + f.id), undefined);
  f.hooks.provision = undefined;
  const recovered = await f.api.register(f.device);
  assert.equal(recovered.password, f.calls[0].password);
  assert.deepEqual(f.calls[0], f.calls[1]);
  assert.equal(f.db.get("devices/" + f.id).enabled, false);
});

test("ciphertext alteration and wrong device proofs never recover credentials", async () => {
  const f = fixture(); await f.api.claim(f.request); await f.api.register(f.device);
  const record = f.db.get("deviceEnrollments/" + f.id);
  record.envelope.ciphertext = Buffer.from("tampered").toString("base64");
  await assert.rejects(f.api.register(f.device), {publicCode: "unavailable"});
  await assert.rejects(f.api.register({...f.device, device_secret: privateSecret()}), {publicCode: "failed-precondition"});
  await assert.rejects(f.api.register({...f.device, action: "erase"}), {publicCode: "invalid-argument"});
  assert.equal(f.calls.length, 1);
});

test("HTTP handler forwards private proof and acknowledgment, uses no-store and generic errors", async () => {
  const f = fixture(); await f.api.claim(f.request);
  const handler = createRegistrationHandler(f.api);
  const response = {headers: {}, set(key, value) { this.headers[key] = value; }, status(value) { this.code = value; return this; }, json(value) { this.body = value; return this; }, send(value) { this.body = value; return this; }};
  await handler({method: "POST", body: {device_id: f.id}}, response);
  assert.equal(response.code, 400);
  assert.deepEqual(response.body, {error: "registration_unavailable"});
  assert.equal(response.headers["Cache-Control"], "no-store");
  await handler({method: "POST", body: f.device}, response);
  assert.equal(response.code, 200); assert.equal(response.body.username, "gate-" + f.id);
  await handler({method: "POST", body: {...f.device, action: "complete"}}, response);
  assert.deepEqual(response.body, {deviceId: f.id, state: "registered"});
  await handler({method: "GET"}, response); assert.equal(response.code, 405);
  await handler({method: "OPTIONS"}, response); assert.equal(response.code, 204);
});

async function registeredFixture() {
  const f = fixture(); await f.api.claim(f.request);
  f.credentials = await f.api.register(f.device);
  await f.api.register({...f.device, action: "complete"});
  return f;
}
function queueReset(f, generation = digest("reset-generation")) {
  const ref = "devices/" + f.id, device = f.db.get(ref);
  f.db.records.set(ref, {...device, enabled: false, setupReset: {id: generation, state: "pending", requestedAtMs: start, actor: "administrator"}});
  return generation;
}
test("maintenance authenticates private proof and supported versions and exposes only reset metadata", async () => {
  const f = await registeredFixture();
  const maintenance = {...f.device, action: "maintenance", app_version: "1.0.4", base_version: "1.0.13"};
  assert.deepEqual(await f.api.register(maintenance), {deviceId: f.id, restartSetup: null});
  assert.equal(f.db.get("devices/" + f.id).lastSeenAtMs, start);
  assert.deepEqual(f.db.get("devices/" + f.id).maintenance, {appVersion: "1.0.4", baseVersion: "1.0.13", lastSeenAtMs: start, supportsRestartSetup: true});
  for (const changes of [{base_version: "1.0.12"}, {base_version: "01.0.13"}, {app_version: "bad"}, {device_secret: f.code}]) {
    await assert.rejects(f.api.register({...maintenance, ...changes}));
  }
  const id = queueReset(f);
  assert.deepEqual(await f.api.register(maintenance), {deviceId: f.id, restartSetup: {id, state: "pending"}});
  f.db.get("devices/" + f.id).commandTopic = "other";
  await assert.rejects(f.api.register(maintenance), {publicCode: "failed-precondition"});
});
test("reset acknowledgment survives lost responses and only a fresh authorized generation claim replays credentials", async () => {
  const f = await registeredFixture(), id = queueReset(f);
  const resetDevice = {...f.device, setup_reset_id: id};
  assert.equal((await f.api.claim(f.request)).state, "pending");
  assert.notEqual((await f.api.status(f.request)).state, "registered");
  for (const action of [undefined, "complete"]) {
    await assert.rejects(f.api.register({...f.device, action}), {publicCode: "failed-precondition"});
    await assert.rejects(f.api.register({...resetDevice, action}), {publicCode: "failed-precondition"});
  }
  const ack = {...resetDevice, action: "restart_setup_complete"};
  assert.deepEqual(await f.api.register(ack), {deviceId: f.id, state: "awaiting_setup", setup_reset_id: id});
  assert.deepEqual(await f.api.register(ack), {deviceId: f.id, state: "awaiting_setup", setup_reset_id: id});
  assert.equal(f.db.get("deviceEnrollments/" + f.id).state, "awaiting_setup");
  assert.equal(f.db.get("claims/" + f.key).state, "expired");
  await assert.rejects(f.api.register(resetDevice), {publicCode: "failed-precondition"});
  const stranger = {...f.request, auth: {...auth, uid: "stranger"}};
  await assert.rejects(f.api.claim(stranger), {publicCode: "failed-precondition"});
  assert.equal((await f.api.status(stranger)).state, "unknown");
  assert.equal((await f.api.claim(f.request)).state, "pending");
  assert.equal(f.db.get("claims/" + f.key).setupResetId, id);
  f.advance(CLAIM_MS + 1);
  await assert.rejects(f.api.register(resetDevice), {publicCode: "failed-precondition"});
  await f.api.claim(f.request);
  const before = structuredClone(f.db.get("devices/" + f.id));
  assert.deepEqual(await f.api.register(resetDevice), f.credentials);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.api.status(f.request)).state, "provisioning");
  assert.equal(f.db.get("devices/" + f.id).name, before.name);
  assert.deepEqual(f.db.get("devices/" + f.id).allowedUsers, before.allowedUsers);
  await assert.rejects(f.api.register(ack), {publicCode: "failed-precondition"});
  await assert.rejects(f.api.register({...f.device, action: "complete"}), {publicCode: "failed-precondition"});
  await assert.rejects(f.api.register({...resetDevice, setup_reset_id: digest("old"), action: "complete"}), {publicCode: "failed-precondition"});
  assert.deepEqual(await f.api.register({...resetDevice, action: "complete"}), {deviceId: f.id, state: "registered"});
  assert.equal(f.db.get("devices/" + f.id).setupReset.state, "complete");
  assert.equal(f.db.get("devices/" + f.id).enabled, true);
  f.db.get("devices/" + f.id).enabled = false;
  assert.deepEqual(await f.api.register({...resetDevice, action: "complete"}), {deviceId: f.id, state: "registered"});
  assert.equal(f.db.get("devices/" + f.id).enabled, false);
  await assert.rejects(f.api.register(ack), {publicCode: "failed-precondition"});
  assert.deepEqual(await f.api.register(resetDevice), f.credentials);
});
test("reset claims cannot replay credentials after their authorized claimant loses device access", async () => {
  const f = await registeredFixture(), id = queueReset(f);
  await f.api.register({...f.device, action: "restart_setup_complete", setup_reset_id: id});
  await f.api.claim(f.request);
  f.db.get("devices/" + f.id).allowedUsers = ["remaining-owner"];
  await assert.rejects(f.api.register({...f.device, setup_reset_id: id}), {publicCode: "failed-precondition"});
  assert.equal(f.calls.length, 1);
});
test("HTTP forwards maintenance versions and reset generation without exposing errors", async () => {
  const f = await registeredFixture(), id = queueReset(f);
  const handler = createRegistrationHandler(f.api);
  const response = {set() {}, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; }};
  await handler({method: "POST", body: {...f.device, action: "maintenance", app_version: "1.0.4", base_version: "1.0.13"}}, response);
  assert.equal(response.code, 200);
  assert.deepEqual(response.body.restartSetup, {id, state: "pending"});
  await handler({method: "POST", body: {...f.device, action: "restart_setup_complete", setup_reset_id: id}}, response);
  assert.equal(response.code, 200);
  assert.deepEqual(response.body, {deviceId: f.id, state: "awaiting_setup", setup_reset_id: id});
});

test("an older retried maintenance request cannot replace a newer firmware snapshot", async () => {
  const f = await registeredFixture(), runTransaction = f.db.runTransaction.bind(f.db);
  const request = {...f.device, action: "maintenance", app_version: "1.0.1", base_version: "1.0.13"};
  f.db.runTransaction = async fn => {
    f.db.runTransaction = runTransaction;
    f.advance(100);
    await f.api.register({...request, app_version: "1.0.2", base_version: "1.0.14"});
    return runTransaction(fn);
  };
  await f.api.register(request);
  const stored = f.db.get("devices/" + f.id);
  assert.equal(stored.lastSeenAtMs, start + 100);
  assert.deepEqual(stored.maintenance, {appVersion: "1.0.2", baseVersion: "1.0.14", lastSeenAtMs: start + 100, supportsRestartSetup: true});
});

test("maintenance stores only known optional board metadata without inferring it from earlier snapshots", async () => {
  const f = await registeredFixture(), board = "adafruit_feather_esp32s3_reverse_tft";
  const request = {...f.device, action: "maintenance", app_version: "1.1.0", base_version: "1.0.15", board_id: board};
  await f.api.register(request);
  assert.equal(f.db.get("devices/" + f.id).maintenance.boardId, board);
  for (const board_id of ["unknown", null, {}, [board]]) await assert.rejects(f.api.register({...request, board_id}), {publicCode: "invalid-argument"});
  await f.api.register({...request, board_id: undefined});
  assert.equal(f.db.get("devices/" + f.id).maintenance.boardId, undefined);
  const handler = createRegistrationHandler(f.api);
  const response = {set() {}, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; }};
  await handler({method: "POST", body: request}, response);
  assert.equal(response.code, 200);
  assert.equal(f.db.get("devices/" + f.id).maintenance.boardId, board);
});

const FEATHER = "adafruit_feather_esp32s3_reverse_tft";
const XIAO = "seeed_xiao_esp32_s3_sense";
const autoMetadata = {app_version: "1.1.1", base_version: "1.0.16", board_id: FEATHER, ota_auto: true};
function autoDevice(f, changes = {}) { return {...f.device, ...autoMetadata, ...changes}; }

test("new registration privately provisions stable encrypted OTA identity with no firmware assignment", async () => {
  const f = fixture(); await f.api.claim(f.request);
  const first = await f.api.register(autoDevice(f));
  assert.match(first.ota?.token || "", /^[a-f0-9]{64}$/);
  assert.deepEqual(first.ota, {deviceId: f.id, boardId: FEATHER, token: first.ota.token});
  const device = f.db.get("devices/" + f.id);
  assert.equal(device.otaCredentialHash, digest(first.ota.token));
  assert.equal(device.otaBoardId, FEATHER);
  assert.deepEqual(device.firmwareTarget, {enabled: false, version: null, sequence: 1});
  assert.equal(device.enabled, false);
  const envelope = structuredClone(f.db.get("deviceEnrollments/" + f.id).envelope);
  assert.deepEqual(await f.api.register(autoDevice(f)), first);
  await f.api.register({...autoDevice(f), action: "complete"});
  assert.deepEqual(await f.api.register(autoDevice(f)), first);
  assert.deepEqual(f.db.get("deviceEnrollments/" + f.id).envelope, envelope);
  assert.equal(f.calls.length, 1);
  assert.equal(JSON.stringify([...f.db.records]).includes(first.ota.token), false);
  for (const result of [await f.api.claim(f.request), await f.api.status(f.request)]) {
    assert.equal(Object.hasOwn(result, "ota"), false);
    assert.equal(JSON.stringify(result).includes(first.ota.token), false);
  }
});

test("automatic OTA eligibility never infers opt-in, known boards or valid firmware metadata", async () => {
  const cases = [{ota_auto: undefined}, {ota_auto: false}, {ota_auto: "true"}, {ota_auto: 1}, {board_id: undefined}, {board_id: "unknown"},
    {board_id: {toString: "fake"}}, {base_version: "1.0.15"}, {base_version: "01.0.16"}, {base_version: "1.0.16/evil"},
    {base_version: "9007199254740992.0.0"}, {app_version: undefined}, {app_version: "bad"}];
  for (const changes of cases) {
    const f = fixture(); await f.api.claim(f.request);
    const result = await f.api.register(autoDevice(f, changes));
    assert.equal(result.ota, undefined, JSON.stringify(changes));
    assert.equal(f.db.get("devices/" + f.id).otaCredentialHash, undefined);
    assert.equal(f.db.get("devices/" + f.id).firmwareTarget, undefined);
  }
  for (const device_id of ["../other", "a/b", {}, "x".repeat(65)]) {
    const f = fixture(); await f.api.claim(f.request);
    await assert.rejects(f.api.register({...autoDevice(f), device_id}), {publicCode: "invalid-argument"});
    assert.equal(f.calls.length, 0);
  }
  const f = fixture(); await f.api.claim(f.request);
  f.db.records.delete("devicePairingBindings/" + f.id);
  await assert.rejects(f.api.register(autoDevice(f)), {publicCode: "failed-precondition"});
  assert.equal(f.calls.length, 0);
});

test("registered upgraded boards get OTA over authenticated maintenance without rotating MQTT or existing targets", async () => {
  const f = await registeredFixture(), target = {version: "1.1.0", enabled: true, sequence: 19};
  // Existing targets without a hash are revocations; a genuinely new upgrade has no target.
  const response = await f.api.register({...autoDevice(f), action: "maintenance"});
  assert.match(response.ota?.token || "", /^[a-f0-9]{64}$/);
  assert.equal(response.restartSetup, null);
  const device = f.db.get("devices/" + f.id);
  assert.equal(device.otaCredentialHash, digest(response.ota.token));
  device.firmwareTarget = target;
  const envelope = structuredClone(f.db.get("deviceEnrollments/" + f.id).envelope);
  assert.deepEqual(await f.api.register({...autoDevice(f), action: "maintenance"}), response);
  assert.equal((await f.api.register(autoDevice(f))).password, f.credentials.password);
  assert.deepEqual(f.db.get("devices/" + f.id).firmwareTarget, target);
  assert.deepEqual(f.db.get("deviceEnrollments/" + f.id).envelope, envelope);
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.api.register({...autoDevice(f), action: "maintenance", device_secret: f.code}), {publicCode: "failed-precondition"});
});

test("manual OTA identities, revocation and server disable cannot be replaced by automatic registration", async () => {
  for (const fields of [{otaCredentialHash: digest("manual-token"), otaBoardId: FEATHER}, {otaBoardId: FEATHER},
    {firmwareTarget: {version: null, enabled: false, sequence: 8}}, {otaAutoDisabled: true}, {otaDisabled: true}]) {
    const f = await registeredFixture(); Object.assign(f.db.get("devices/" + f.id), fields);
    const before = structuredClone(f.db.get("devices/" + f.id));
    const result = await f.api.register({...autoDevice(f), action: "maintenance"});
    assert.equal(result.ota, undefined);
    assert.equal((await f.api.register(autoDevice(f))).ota, undefined);
    for (const key of ["otaCredentialHash", "otaBoardId", "firmwareTarget"]) assert.deepEqual(f.db.get("devices/" + f.id)[key], before[key]);
  }
});

test("stale encrypted tokens, opt-out and board mismatch never escape or overwrite current enrollment", async () => {
  for (const change of [device => delete device.otaCredentialHash, device => device.otaCredentialHash = digest("replacement"),
    device => device.otaBoardId = XIAO, device => device.otaAutoDisabled = true]) {
    const f = fixture(); await f.api.claim(f.request); const first = await f.api.register(autoDevice(f));
    assert.ok(first.ota);
    change(f.db.get("devices/" + f.id));
    const before = structuredClone(f.db.get("devices/" + f.id));
    assert.equal((await f.api.register(autoDevice(f))).ota, undefined);
    assert.equal((await f.api.register({...autoDevice(f), action: "maintenance"})).ota, undefined);
    for (const key of ["otaCredentialHash", "otaBoardId", "firmwareTarget"]) assert.deepEqual(f.db.get("devices/" + f.id)[key], before[key]);
  }
  const f = fixture(); await f.api.claim(f.request); const first = await f.api.register(autoDevice(f));
  assert.ok(first.ota);
  assert.equal((await f.api.register(autoDevice(f, {ota_auto: false}))).ota, undefined);
  assert.equal((await f.api.register(autoDevice(f, {board_id: XIAO}))).ota, undefined);
  assert.equal(f.db.get("devices/" + f.id).otaBoardId, FEATHER);
});

test("broker retries keep the same automatic OTA encrypted envelope", async () => {
  const f = fixture(); await f.api.claim(f.request);
  f.hooks.provision = async () => { throw new Error("uncertain"); };
  await assert.rejects(f.api.register(autoDevice(f)), {publicCode: "unavailable"});
  const envelope = structuredClone(f.db.get("deviceEnrollments/" + f.id).envelope);
  f.hooks.provision = undefined;
  const result = await f.api.register(autoDevice(f));
  assert.ok(result.ota);
  assert.deepEqual(f.db.get("deviceEnrollments/" + f.id).envelope, envelope);
  assert.deepEqual(f.calls[0], f.calls[1]);
});

test("setup restart keeps automatic OTA identity and target behind its existing generation fence", async () => {
  const f = fixture(); await f.api.claim(f.request); const first = await f.api.register(autoDevice(f));
  assert.ok(first.ota);
  await f.api.register({...autoDevice(f), action: "complete"});
  const target = {version: "1.1.1", enabled: true, sequence: 23};
  f.db.get("devices/" + f.id).firmwareTarget = target;
  const envelope = structuredClone(f.db.get("deviceEnrollments/" + f.id).envelope), id = queueReset(f);
  await f.api.register({...autoDevice(f), action: "restart_setup_complete", setup_reset_id: id});
  await f.api.claim(f.request);
  await assert.rejects(f.api.register(autoDevice(f)), {publicCode: "failed-precondition"});
  assert.deepEqual(await f.api.register({...autoDevice(f), setup_reset_id: id}), first);
  await f.api.register({...autoDevice(f), setup_reset_id: id, action: "complete"});
  assert.deepEqual(f.db.get("devices/" + f.id).firmwareTarget, target);
  assert.equal(f.db.get("devices/" + f.id).otaCredentialHash, digest(first.ota.token));
  assert.deepEqual(f.db.get("deviceEnrollments/" + f.id).envelope, envelope);
  assert.equal(f.calls.length, 1);
});

test("private HTTP forwards explicit automatic OTA request metadata", async () => {
  const f = fixture(); await f.api.claim(f.request);
  const handler = createRegistrationHandler(f.api);
  const response = {set() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }};
  await handler({method: "POST", body: autoDevice(f)}, response);
  assert.equal(response.code, 200);
  assert.match(response.body.ota?.token || "", /^[a-f0-9]{64}$/);
});
