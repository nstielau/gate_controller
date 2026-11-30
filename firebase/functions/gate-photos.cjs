const {randomUUID} = require("node:crypto");
const sharp = require("sharp");
const {userId, canControl, fail} = require("./controller.cjs");

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 300 * 1024;
const MAX_PIXELS = 16000000;
const PREFIX = "data:image/jpeg;base64,";
const MIME_FORMAT = {jpeg: "jpeg", png: "png", webp: "webp"};
function invalidPhoto() { fail("invalid-argument", "Choose a single JPEG, PNG or WebP photo under 1 MiB and 16 million pixels."); }
function decodePhoto(value) {
  // Check length before regex or decoding; base64 expands stored bytes by 4/3.
  if (typeof value !== "string" || value.length > 32 + 4 * Math.ceil(MAX_INPUT_BYTES / 3)) invalidPhoto();
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length % 4 !== 0) invalidPhoto();
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length || bytes.length > MAX_INPUT_BYTES || bytes.toString("base64") !== match[2]) invalidPhoto();
  const format = MIME_FORMAT[match[1]];
  // Reject vector/other codecs before asking the image library to parse them.
  const signatureMatches = format === "jpeg" ? bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) :
    format === "png" ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) :
      bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!signatureMatches) invalidPhoto();
  // libvips can read the default still image of an APNG without reporting its
  // animation. Inspect its bounded PNG chunks as well as Sharp's page count.
  if (format === "png") {
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12) invalidPhoto();
      if (bytes.toString("ascii", offset + 4, offset + 8) === "acTL" &&
          (length !== 8 || bytes.readUInt32BE(offset + 8) !== 1)) invalidPhoto();
      offset += length + 12;
    }
  }
  return {bytes, format};
}
async function normalizePhoto(value) {
  const {bytes, format} = decodePhoto(value);
  try {
    const options = {limitInputPixels: MAX_PIXELS, failOn: "warning"};
    const meta = await sharp(bytes, options).metadata();
    if (meta.format !== format || (meta.pages || 1) !== 1 ||
        !meta.width || !meta.height || meta.width * meta.height > MAX_PIXELS) invalidPhoto();
    // Each attempt starts from the original so quality reductions do not
    // compound. Sharp strips all metadata by default; rotate applies EXIF first.
    for (const [edge, quality] of [[1280, 80], [1280, 55], [960, 55], [720, 50]]) {
      const output = await sharp(bytes, options).rotate().resize({width: edge, height: edge, fit: "inside", withoutEnlargement: true})
        .flatten({background: "#ffffff"}).jpeg({quality, chromaSubsampling: "4:2:0"}).timeout({seconds: 4}).toBuffer();
      if (output.length <= MAX_OUTPUT_BYTES) return PREFIX + output.toString("base64");
    }
  } catch {
    // Never return library errors, image content or embedded metadata.
    invalidPhoto();
  }
  invalidPhoto();
}
function publicPhoto(photo) {
  if (!photo || typeof photo.version !== "string" || !photo.version || photo.version.length > 80 ||
      typeof photo.dataUrl !== "string" || !photo.dataUrl.startsWith(PREFIX) ||
      photo.dataUrl.length > PREFIX.length + 4 * Math.ceil(MAX_OUTPUT_BYTES / 3)) return null;
  return {version: photo.version, dataUrl: photo.dataUrl};
}
function createGatePhotos({db, normalize = normalizePhoto}) {
  function context(request) {
    const uid = userId(request), {deviceId} = request.data || {};
    if (typeof deviceId !== "string" || !/^[a-z0-9-]{1,64}$/.test(deviceId)) fail("invalid-argument", "Invalid gate photo request.");
    const deviceRef = db.doc("devices/" + deviceId), photoRef = db.doc("gatePhotos/" + deviceId);
    async function checkAccess(tx) {
      const device = (await tx.get(deviceRef)).data();
      if (!canControl(device, deviceId, uid)) fail("permission-denied", "You cannot access this gate photo. Refresh access.");
    }
    return {deviceId, photoRef, checkAccess};
  }
  return {
    async getGatePhoto(request) {
      const {deviceId, photoRef, checkAccess} = context(request);
      return db.runTransaction(async tx => {
        await checkAccess(tx);
        const photo = publicPhoto((await tx.get(photoRef)).data());
        return {deviceId, photo};
      });
    },
    async updateGatePhoto(request) {
      const {deviceId, photoRef, checkAccess} = context(request);
      // Authenticate and check current access before spending CPU on images.
      await db.runTransaction(checkAccess);
      const dataUrl = request.data.dataUrl === null ? null : await normalize(request.data.dataUrl);
      const photo = dataUrl === null ? null : {version: randomUUID(), dataUrl};
      await db.runTransaction(async tx => {
        await checkAccess(tx);
        if (photo) tx.set(photoRef, photo); else tx.delete(photoRef);
      });
      return {deviceId, photo};
    }
  };
}
module.exports = {createGatePhotos, normalizePhoto};
