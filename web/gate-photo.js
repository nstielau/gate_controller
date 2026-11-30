// Private photo bytes live only in this view, never browser storage or URLs.
const INPUT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_UPLOAD = 1024 * 1024;
async function preparePhoto(file) {
  if (!INPUT_TYPES.has(file.type)) throw new Error("Choose a JPEG, PNG or WebP photo.");
  if (file.size > 40 * 1024 * 1024) throw new Error("Choose a photo smaller than 40 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("Couldn't open this photo. Choose a JPEG, PNG or WebP image your browser supports."));
      image.src = url;
    });
    const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [.82, .7, .55]) {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (!blob) throw new Error("Couldn't prepare this photo. Try another image.");
      if (blob.size <= MAX_UPLOAD) return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("Couldn't prepare this photo. Try another image."));
        reader.readAsDataURL(blob);
      });
    }
    throw new Error("This photo is too large. Choose a smaller image.");
  } finally { URL.revokeObjectURL(url); }
}
export function createGatePhoto({gateway}) {
  const $ = selector => document.querySelector(selector);
  const card = $("#gate-photo"), image = $("#gate-photo-image"), view = $("#gate-photo-view");
  const edit = $("#gate-photo-edit"), editor = $("#gate-photo-editor"), file = $("#gate-photo-file");
  const remove = $("#gate-photo-remove"), status = $("#gate-photo-status");
  const dialog = $("#gate-photo-dialog"), enlarged = dialog.querySelector("img");
  let key = "", generation = 0, selection = null, photo = null, busy = false;
  function closePreview() { dialog.close(); enlarged.removeAttribute("src"); }
  function paint() {
    const available = !!selection && navigator.onLine;
    edit.disabled = !available || busy;
    file.disabled = !available || busy;
    remove.disabled = !available || busy;
    remove.hidden = !photo;
    edit.textContent = photo ? "📷✏️" : "Add photo";
    edit.setAttribute("aria-label", photo ? "Change photo" : "Add photo");
    card.classList.toggle("has-photo", !!photo);
    view.hidden = !photo;
    image.hidden = !photo;
    if (photo) { image.src = photo.dataUrl; image.alt = `Photo of ${selection.name}`; }
    else image.removeAttribute("src");
  }
  function clear() {
    ++generation; busy = false; photo = null;
    closePreview(); editor.hidden = true; file.value = ""; status.textContent = "";
    paint();
  }
  function valid(current) { return current === generation && !!selection && navigator.onLine; }
  function accept(response) {
    if (response.deviceId !== selection.id) throw new Error("Photo response did not match this gate.");
    if (response.photo && (typeof response.photo.dataUrl !== "string" || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(response.photo.dataUrl) || response.photo.dataUrl.length > 420000)) {
      throw new Error("Invalid gate photo.");
    }
    photo = response.photo || null;
  }
  async function load() {
    const current = generation, deviceId = selection.id;
    status.textContent = "Loading photo…";
    try {
      const response = await gateway().getGatePhoto({deviceId});
      if (!valid(current)) return;
      accept(response); status.textContent = ""; paint();
    } catch {
      if (!valid(current)) return;
      photo = null; status.textContent = "Couldn't load the photo. Refresh access to try again."; paint();
    }
  }
  async function save(chosenFile) {
    if (!selection || !navigator.onLine || busy) return;
    const current = ++generation, deviceId = selection.id;
    busy = true;
    status.textContent = chosenFile ? "Preparing photo…" : "Removing photo…";
    paint();
    try {
      const dataUrl = chosenFile ? await preparePhoto(chosenFile) : null;
      if (!valid(current)) return;
      status.textContent = chosenFile ? "Saving photo…" : "Removing photo…";
      const response = await gateway().updateGatePhoto({deviceId, dataUrl});
      if (!valid(current)) return;
      accept(response); closePreview(); editor.hidden = true;
      status.textContent = chosenFile ? "Photo saved." : "Photo removed.";
    } catch (error) {
      if (!valid(current)) return;
      if (["functions/permission-denied", "functions/unauthenticated", "functions/not-found", "functions/failed-precondition"].includes(error.code)) {
        photo = null; closePreview();
      }
      // Never display server errors, which could contain private input bytes.
      status.textContent = error.message?.startsWith("Choose ") || error.message?.startsWith("Couldn't open ") || error.message?.startsWith("This photo ")
        ? error.message : "Couldn't save the photo. Refresh access to check it, or try again.";
    } finally {
      if (valid(current)) { busy = false; file.value = ""; paint(); }
    }
  }
  edit.onclick = () => { if (!edit.disabled) editor.hidden = !editor.hidden; };
  file.onchange = () => { if (file.files[0]) save(file.files[0]); };
  remove.onclick = () => save(null);
  $("#gate-photo-cancel").onclick = () => { editor.hidden = true; file.value = ""; edit.focus(); };
  view.onclick = () => { if (photo && navigator.onLine) { enlarged.src = photo.dataUrl; enlarged.alt = image.alt; dialog.showModal(); } };
  $("#gate-photo-close").onclick = closePreview;
  dialog.addEventListener("close", () => enlarged.removeAttribute("src"));
  dialog.addEventListener("click", event => { if (event.target === dialog) closePreview(); });
  return {
    reset() { key = ""; selection = null; clear(); },
    sync({user, device, active, online}) {
      const nextKey = user && device && active ? `${user.uid}:${device.id}:${online}` : "";
      if (nextKey === key) return;
      key = nextKey;
      selection = nextKey ? device : null;
      clear();
      if (selection && online) load();
    }
  };
}
