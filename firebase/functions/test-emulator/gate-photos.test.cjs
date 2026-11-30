const {test, after} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const sharp = require("sharp");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {createGatePhotos, normalizePhoto} = require("../gate-photos.cjs");
const {createController} = require("../controller.cjs");
const {createStore} = require("../store.cjs");
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) throw new Error("Local emulator required; never test against production");
const app = initializeApp({projectId: "demo-drawbridge"}, "gate-photos"), db = getFirestore(app);
after(async () => { await db.terminate(); await deleteApp(app); });
const image = async color => "data:image/png;base64," + (await sharp({create: {width: 80, height: 40, channels: 3, background: color}}).png().toBuffer()).toString("base64");
async function fixture(normalize) {
  const id = randomUUID(), uid = randomUUID(), guest = randomUUID();
  const ref = db.doc("devices/" + id), photoRef = db.doc("gatePhotos/" + id);
  const device = {name: "Garden gate", enabled: true, allowedUsers: [uid, guest], commandTopic: `gate/v1/devices/${id}/command`, holdCount: 3, activeHold: {startedAtMs: 1000, durationSeconds: 60}};
  await ref.set(device);
  const request = {auth: {uid, token: {email_verified: true, firebase: {sign_in_provider: "google.com"}}}, data: {deviceId: id}};
  return {id, uid, guest, ref, photoRef, device, request, api: createGatePhotos({db, ...(normalize ? {normalize} : {})})};
}
test("photos are shared with current assigned users and preserve all gate fields", async () => {
  const f = await fixture();
  assert.deepEqual(await f.api.getGatePhoto(f.request), {deviceId: f.id, photo: null});
  const result = await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: await image("red")}});
  assert.deepEqual(await f.api.getGatePhoto({...f.request, auth: {...f.request.auth, uid: f.guest}}), result);
  assert.deepEqual((await f.photoRef.get()).data(), result.photo);
  const controller = createController({store: createStore(db), publish() { throw new Error("photos must never publish"); }});
  const listed = (await controller.listDevices(f.request)).devices.find(device => device.id === f.id);
  assert.deepEqual(Object.keys(listed).sort(), ["hold", "holdCount", "id", "name"]);
  assert.deepEqual((await f.ref.get()).data(), f.device);
  assert.deepEqual(await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: null}}), {deviceId: f.id, photo: null});
  assert.equal((await f.photoRef.get()).exists, false);
  assert.deepEqual((await f.ref.get()).data(), f.device);
});
test("current access, enabled state, canonical topic and setup state guard reads, writes and removal", async () => {
  for (const changes of [{allowedUsers: []}, {enabled: false}, {commandTopic: "other"}, {setupReset: {state: "pending"}}, null]) {
    let processed = 0;
    const f = await fixture(async value => {processed++; return normalizePhoto(value);});
    await f.photoRef.set({version: "old", dataUrl: "private"});
    if (changes) await f.ref.update(changes); else await f.ref.delete();
    for (const method of ["getGatePhoto", "updateGatePhoto"]) {
      for (const dataUrl of [null, await image("red")]) await assert.rejects(f.api[method]({...f.request, data: {...f.request.data, dataUrl}}), {publicCode: "permission-denied"});
    }
    assert.equal(processed, 0);
    assert.deepEqual((await f.photoRef.get()).data(), {version: "old", dataUrl: "private"});
  }
});
test("revocation during actual normalization blocks the final transactional write", async () => {
  for (const changes of [{allowedUsers: []}, {enabled: false}, {commandTopic: "other"}, null]) {
    let f;
    f = await fixture(async value => {
      const output = await normalizePhoto(value);
      if (changes) await f.ref.update(changes); else await f.ref.delete();
      return output;
    });
    await f.photoRef.set({version: "old", dataUrl: "private"});
    await assert.rejects(f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: await image("red")}}), {publicCode: "permission-denied"});
    assert.deepEqual((await f.photoRef.get()).data(), {version: "old", dataUrl: "private"});
  }
});
test("concurrent shared edits commit a whole photo/version pair and removal does not affect gate state", async () => {
  const f = await fixture();
  const results = await Promise.all(["red", "green", "blue"].map(async color => f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: await image(color)}})));
  const stored = await f.api.getGatePhoto(f.request);
  assert.ok(results.some(result => result.photo.version === stored.photo.version && result.photo.dataUrl === stored.photo.dataUrl));
  await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: null}});
  assert.deepEqual((await f.ref.get()).data(), f.device);
});
test("photo and access reads share one transaction and serialize concurrent revocation", async () => {
  const f = await fixture();
  const saved = await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: await image("red")}});
  let revocation, transactions = 0;
  const reads = [];
  const wrappedDb = {doc: path => db.doc(path), runTransaction: fn => {
    transactions++;
    return db.runTransaction(tx => fn({async get(ref) {
      reads.push(ref.path);
      // Firestore's server transactions lock the device read. This concurrent
      // ACL mutation must serialize after the photo snapshot, then block reads.
      if (ref.path === "gatePhotos/" + f.id && !revocation) revocation = f.ref.update({allowedUsers: []});
      return tx.get(ref);
    }}));
  }};
  assert.deepEqual(await createGatePhotos({db: wrappedDb}).getGatePhoto(f.request), saved);
  await revocation;
  assert.equal(transactions, 1);
  assert.deepEqual(reads, ["devices/" + f.id, "gatePhotos/" + f.id]);
  await assert.rejects(f.api.getGatePhoto(f.request), {publicCode: "permission-denied"});
});
test("direct clients cannot read or write private gate photo documents", async () => {
  const f = await fixture();
  await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: await image("red")}});
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = encode({alg: "none", typ: "JWT"}) + "." + encode({aud: "demo-drawbridge", iss: "https://securetoken.google.com/demo-drawbridge", sub: f.uid, user_id: f.uid, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, firebase: {sign_in_provider: "google.com"}}) + ".";
  for (const auth of [null, token]) {
    const headers = {"Content-Type": "application/json", ...(auth ? {Authorization: "Bearer " + auth} : {})};
    const url = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/demo-drawbridge/databases/(default)/documents/gatePhotos/${f.id}`;
    assert.equal((await fetch(url, {headers})).status, 403);
    assert.equal((await fetch(url, {method: "PATCH", headers, body: JSON.stringify({fields: {dataUrl: {stringValue: "private"}}})})).status, 403);
  }
});
