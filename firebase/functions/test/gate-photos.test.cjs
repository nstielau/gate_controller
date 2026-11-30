const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomBytes} = require("node:crypto");
const sharp = require("sharp");
const {crc32} = require("node:zlib");
const {readFileSync} = require("node:fs");
const {runInNewContext} = require("node:vm");
const {createGatePhotos, normalizePhoto} = require("../gate-photos.cjs");
const auth = {uid: "operator", token: {email_verified: true, firebase: {sign_in_provider: "google.com"}}};
const dataUrl = (bytes, type = "png") => `data:image/${type};base64,${bytes.toString("base64")}`;
const image = (width = 40, height = 20) => sharp({create: {width, height, channels: 3, background: "#419763"}}).png().toBuffer();
function fixture(normalize) {
  const device = {name: "Garden", enabled: true, allowedUsers: ["operator", "guest"], commandTopic: "gate/v1/devices/test-device/command", holdCount: 3, activeHold: {startedAtMs: 1, durationSeconds: 60}};
  const docs = new Map([["devices/test-device", structuredClone(device)]]), reads = [];
  const db = {doc: path => path, async runTransaction(fn) {
    const writes = [];
    const result = await fn({async get(path) { reads.push(path); return {exists: docs.has(path), data: () => structuredClone(docs.get(path))}; },
      set(path, value) { writes.push(() => docs.set(path, structuredClone(value))); }, delete(path) { writes.push(() => docs.delete(path)); }});
    writes.forEach(write => write()); return result;
  }};
  const api = createGatePhotos({db, ...(normalize ? {normalize} : {})});
  const request = {auth, data: {deviceId: "test-device"}};
  return {api, docs, device, reads, request};
}
test("photo APIs require verified Google identity before accessing any device", async () => {
  const f = fixture();
  for (const identity of [undefined, {...auth, uid: ""}, {...auth, token: {...auth.token, email_verified: false}}, {...auth, token: {...auth.token, firebase: {sign_in_provider: "password"}}}]) {
    for (const method of ["getGatePhoto", "updateGatePhoto"]) await assert.rejects(f.api[method]({...f.request, auth: identity}), error => ["unauthenticated", "permission-denied"].includes(error.publicCode));
  }
  assert.deepEqual(f.reads, []);
});
test("photo APIs reject malformed device IDs", async () => {
  const f = fixture();
  for (const deviceId of [undefined, "", "../private", "a".repeat(65), ["test-device"], 4]) {
    for (const method of ["getGatePhoto", "updateGatePhoto"]) await assert.rejects(f.api[method]({...f.request, data: {deviceId}}), {publicCode: "invalid-argument"});
  }
  assert.deepEqual(f.reads, []);
});
test("unassigned, disabled, missing, misrouted and resetting gates block reads and processing", async () => {
  let processed = 0;
  for (const changes of [{allowedUsers: []}, {enabled: false}, {commandTopic: "other"}, {setupReset: {state: "pending"}}, null]) {
    const f = fixture(async () => { processed++; throw Error("must not process"); });
    if (changes) f.docs.set("devices/test-device", {...f.device, ...changes}); else f.docs.delete("devices/test-device");
    for (const method of ["getGatePhoto", "updateGatePhoto"]) await assert.rejects(f.api[method]({...f.request, data: {...f.request.data, dataUrl: "invalid"}}), {publicCode: "permission-denied"});
    assert.equal(f.reads.includes("gatePhotos/test-device"), false);
  }
  assert.equal(processed, 0);
});
test("a normalized photo is shared with assigned users and removable without gate changes", async () => {
  const f = fixture();
  assert.deepEqual(await f.api.getGatePhoto(f.request), {deviceId: "test-device", photo: null});
  const saved = await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: dataUrl(await image())}});
  assert.equal(typeof saved.photo.version, "string");
  assert.match(saved.photo.dataUrl, /^data:image\/jpeg;base64,/);
  assert.deepEqual(Object.keys(saved.photo).sort(), ["dataUrl", "version"]);
  assert.deepEqual(await f.api.getGatePhoto({...f.request, auth: {...auth, uid: "guest"}}), saved);
  const replacement = await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: dataUrl(await image(50, 20))}});
  assert.notEqual(replacement.photo.version, saved.photo.version);
  assert.deepEqual(await f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: null}}), {deviceId: "test-device", photo: null});
  assert.equal(f.docs.has("gatePhotos/test-device"), false);
  assert.deepEqual(f.docs.get("devices/test-device"), f.device);
});
test("access is rechecked after image processing before a write", async () => {
  for (const changes of [{allowedUsers: []}, {enabled: false}, {commandTopic: "other"}, null]) {
    let f;
    f = fixture(async value => {
      const output = await normalizePhoto(value);
      if (changes) f.docs.set("devices/test-device", {...f.device, ...changes}); else f.docs.delete("devices/test-device");
      return output;
    });
    await assert.rejects(f.api.updateGatePhoto({...f.request, data: {...f.request.data, dataUrl: dataUrl(await image())}}), {publicCode: "permission-denied"});
    assert.equal(f.docs.has("gatePhotos/test-device"), false);
  }
});
test("normalization applies EXIF orientation, strips private metadata and resizes", async () => {
  const input = await sharp({create: {width: 1800, height: 900, channels: 3, background: "red"}})
    .withMetadata({orientation: 6}).withExifMerge({IFD0: {Artist: "PRIVATE NAME"}, IFD3: {GPSLatitudeRef: "N", GPSLatitude: "37/1 1/1 1/1"}}).jpeg().toBuffer();
  const output = Buffer.from((await normalizePhoto(dataUrl(input, "jpeg"))).split(",")[1], "base64");
  const meta = await sharp(output).metadata();
  assert.equal(meta.format, "jpeg"); assert.equal(meta.width, 640); assert.equal(meta.height, 1280);
  for (const key of ["exif", "icc", "xmp", "iptc", "orientation"]) assert.equal(meta[key], undefined);
  assert.ok(output.length <= 300 * 1024);
});
test("JPEG, PNG and WebP decode to a bounded single JPEG even for noisy inputs", async () => {
  for (const type of ["jpeg", "png", "webp"]) {
    const input = await sharp(await image()).toFormat(type).toBuffer();
    const output = await normalizePhoto(dataUrl(input, type));
    assert.equal((await sharp(Buffer.from(output.split(",")[1], "base64")).metadata()).format, "jpeg");
  }
  const noisy = await sharp(randomBytes(1280 * 1280 * 3), {raw: {width: 1280, height: 1280, channels: 3}}).webp({quality: 35}).toBuffer();
  assert.ok(noisy.length <= 1024 * 1024);
  const output = Buffer.from((await normalizePhoto(dataUrl(noisy, "webp"))).split(",")[1], "base64");
  assert.ok(output.length <= 300 * 1024);
  assert.ok(JSON.stringify({version: "x".repeat(36), dataUrl: dataUrl(output, "jpeg")}).length < 1024 * 1024);
});
test("normalization rejects malformed, oversized, vector, animated and mismatched images with safe errors", async () => {
  const animated = await sharp(randomBytes(10 * 20 * 3), {raw: {width: 10, height: 20, channels: 3, pageHeight: 10}}).webp({loop: 0, delay: [100, 100]}).toBuffer();
  assert.equal((await sharp(animated).metadata()).pages, 2);
  const huge = await image(4001, 4000);
  for (const value of [undefined, 4, "", "https://example.test/photo.jpg", "data:image/svg+xml;base64,PHN2Zy8+", dataUrl(Buffer.from('<svg width="10" height="10"></svg>')), dataUrl(Buffer.alloc(1024 * 1024 + 1)), "data:image/png;base64,YQ!!", "data:image/png;base64,YQ", dataUrl(Buffer.from("private corrupt image")), dataUrl(await image(), "jpeg"), dataUrl(animated, "webp"), dataUrl(huge)]) {
    await assert.rejects(normalizePhoto(value), error => error.publicCode === "invalid-argument" && !error.message.includes("private") && !error.message.includes("base64"));
  }
});
test("corrupt server photo records never return unbounded bytes or extra private fields", async () => {
  const f = fixture();
  for (const photo of [{version: "x", dataUrl: "data:image/jpeg;base64," + "a".repeat(410000)}, {version: 4, dataUrl: "bad"}, {version: "x", dataUrl: "https://example.test/private"}]) {
    f.docs.set("gatePhotos/test-device", photo);
    assert.equal((await f.api.getGatePhoto(f.request)).photo, null);
  }
});

test("APNG animation cannot silently become its default still frame", async () => {
  function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, crc]);
  }
  const first = await image(40, 20);
  const second = await sharp({create: {width: 40, height: 20, channels: 3, background: "blue"}}).png().toBuffer();
  function pixels(png) {
    const result = [];
    for (let offset = 8; offset + 12 <= png.length;) {
      const length = png.readUInt32BE(offset);
      if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") result.push(png.subarray(offset + 8, offset + 8 + length));
      offset += length + 12;
    }
    return Buffer.concat(result);
  }
  const animation = Buffer.alloc(8); animation.writeUInt32BE(2);
  function frame(sequence) {
    const value = Buffer.alloc(26);
    value.writeUInt32BE(sequence); value.writeUInt32BE(40, 4); value.writeUInt32BE(20, 8);
    value.writeUInt16BE(1, 20); value.writeUInt16BE(10, 22);
    return value;
  }
  const sequence = Buffer.alloc(4); sequence.writeUInt32BE(2);
  const apng = Buffer.concat([first.subarray(0, 33), chunk("acTL", animation), chunk("fcTL", frame(0)),
    chunk("IDAT", pixels(first)), chunk("fcTL", frame(1)), chunk("fdAT", Buffer.concat([sequence, pixels(second)])), chunk("IEND", Buffer.alloc(0))]);
  // The native decoder sees a valid still PNG, so metadata.pages alone cannot
  // enforce the one-frame contract for this format.
  assert.equal((await sharp(apng).metadata()).format, "png");
  await assert.rejects(normalizePhoto(dataUrl(apng)), {publicCode: "invalid-argument"});
});
test("photo endpoints enforce App Check and bounded runtime, with one upload decoder per instance", () => {
  const source = readFileSync(require.resolve("../index.js"), "utf8");
  const runtime = source.match(/const options = \{[\s\S]*?\n\};/)[0];
  const endpoints = source.match(/^exports\.(?:getGatePhoto|updateGatePhoto) = .+;$/gm).join("\n");
  const exposed = {};
  runInNewContext(runtime + "\n" + endpoints, {exports: exposed, onCall: (options, handler) => ({options, handler}),
    callable: handler => handler, gatePhotos: {getGatePhoto() {}, updateGatePhoto() {}}});
  for (const endpoint of Object.values(exposed)) {
    assert.equal(endpoint.options.enforceAppCheck, true);
    assert.equal(endpoint.options.region, "us-east1");
    assert.equal(endpoint.options.minInstances, 0);
    assert.equal(endpoint.options.maxInstances, 2);
    assert.equal(endpoint.options.memory, "256MiB");
    assert.equal(endpoint.options.timeoutSeconds, 30);
    assert.equal(endpoint.options.serviceAccount, "drawbridge-functions@drawbridge-45487.iam.gserviceaccount.com");
  }
  assert.equal(exposed.updateGatePhoto.options.concurrency, 1);
});
