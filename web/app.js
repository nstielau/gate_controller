import {createGatePhoto} from "./gate-photo.js";
import {createAdminView} from "./admin.js";
import {createGateway} from "./gateway.js";
import {capturePairingIntent, savePairingIntent, validPairingIntent} from "./pairing.mjs";
const $ = selector => document.querySelector(selector);
const state = $("#user-state"), controls = $("#controls"), result = $("#result");
// The alias redirect must carry the fragment to the canonical origin, whose
// session storage will survive Google's redirect. Capture there before auth starts.
const initialUrl = new URL(location.href);
const aliasOrigin = ["drawbridge-45487.web.app", "drawbridge.stielau.us"].includes(initialUrl.hostname);
let pairingIntent = aliasOrigin ? null : capturePairingIntent({href: location.href, storage: sessionStorage, replace: url => history.replaceState(null, "", url)});
let scanRequested = initialUrl.searchParams.has("device_id") || initialUrl.searchParams.has("d") || !!pairingIntent;
const buttons = [...document.querySelectorAll("[data-duration]")];
let gateway, user, busy = false, devices = [], generation = 0;
let selectedGateId = null;
const gatePhoto = createGatePhoto({gateway: () => gateway});
let savingNickname = false;
let inviting = false;
let claiming = false;
let claimTimer;
let countdownTimer;
const adminView = createAdminView({gateway: () => gateway, onClose: () => { controls.hidden = !user || !devices.length; render(); }});
$("#admin-open").onclick = async () => {
  closeAccountMenu(); controls.hidden = true; state.hidden = true; render();
  try { await adminView.open(); } catch (error) { result.textContent = error.message; }
};
function showLoading(message) {
  $("#loading-message").textContent = message;
  $("#loading-state").hidden = false;
  state.hidden = true;
}
function hideLoading() { $("#loading-state").hidden = true; }
function showProfile(nextUser) {
  const photo = $("#profile-photo");
  const initial = $("#profile-initial");
  const url = typeof nextUser?.photoURL === "string" ? nextUser.photoURL : "";
  photo.hidden = !url;
  initial.hidden = !!url;
  if (url) photo.src = url;
  else photo.removeAttribute("src");
  if (!url && nextUser?.email) initial.textContent = nextUser.email.slice(0, 1).toUpperCase();
}
function closeNickname() {
  $("#nickname-form").hidden = true;
  $("#nickname-result").textContent = "";
}
function closeInvite() {
  $("#invite-form").hidden = true;
  $("#invite-email").value = "";
  $("#invite-result").textContent = "";
  $("#invite-share").hidden = true;
}
function lastGateStorageKey(uid) { return `drawbridge.lastGate.${uid}`; }
function rememberSelectedGate() {
  if (!user || controls.hidden || !devices.some(device => device.id === $("#device").value)) return;
  // Keep the choice in memory even when browser storage is unavailable.
  selectedGateId = $("#device").value;
  if (user.uid) {
    try { localStorage.setItem(lastGateStorageKey(user.uid), selectedGateId); } catch {}
  }
}
function stopClaimPolling() {
  clearInterval(claimTimer);
  claimTimer = undefined;
}
function clearPairing() {
  pairingIntent = null;
  scanRequested = false;
  savePairingIntent(sessionStorage, null);
  const url = new URL(location.href);
  url.searchParams.delete("device_id");
  url.searchParams.delete("d");
  history.replaceState(null, "", url);
}
function closeOnboarding() {
  stopClaimPolling();
  claiming = false;
  $("#device-onboarding").hidden = true;
}
function openOnboarding(focus = true) {
  closeNickname();
  closeInvite();
  adminView.close();
  controls.hidden = true;
  state.hidden = true;
  $("#admin-view").hidden = true;
  $("#device-onboarding").hidden = false;
  const valid = validPairingIntent(pairingIntent);
  $("#device-onboarding-form").hidden = !valid;
  $("#device-onboarding-id").value = valid ? pairingIntent.deviceId : "";
  $("#device-onboarding-nickname").value = valid ? pairingIntent.nickname || "" : "";
  $("#device-onboarding-status").textContent = valid
    ? "Confirm registration for this device. Keep it connected while setup finishes."
    : "Scan a fresh QR code on the device's setup screen. A device ID alone cannot register a gate.";
  if (focus && valid) $("#device-onboarding-nickname").focus();
  render();
}
function claimStatusMessage(status) {
  if (status.state === "pending") return "Waiting for the device to start registration…";
  if (status.state === "awaiting_setup") return "Set up Wi-Fi on the device, then scan its QR code.";
  if (status.state === "provisioning") return "Setting up the device. Waiting for it to confirm connection…";
  if (status.state === "registered") return "Device confirmed registration. Loading access…";
  if (status.state === "expired") return "This registration expired. Register again or scan a fresh QR code.";
  return "No active registration found. Register again or scan a fresh QR code.";
}
async function finishRegistration(deviceId) {
  clearPairing();
  closeOnboarding();
  await loadDevices(deviceId);
}
async function pollClaim(intent, current) {
  if (current !== generation || !claiming || $("#device-onboarding").hidden) return;
  try {
    if (!validPairingIntent(intent)) {
      stopClaimPolling(); claiming = false;
      $("#device-onboarding-status").textContent = "This QR code session expired. Scan a fresh QR code on the device.";
      $("#device-onboarding-form").hidden = true;
      clearPairing(); render(); return;
    }
    if (navigator.onLine) {
      const status = await gateway.deviceClaimStatus({deviceId: intent.deviceId, pairingCode: intent.pairingCode});
      if (current !== generation || !claiming || $("#device-onboarding").hidden) return;
      $("#device-onboarding-status").textContent = claimStatusMessage(status);
      if (status.state === "registered") { await finishRegistration(intent.deviceId); return; }
      if (!["pending", "provisioning"].includes(status.state)) {
        stopClaimPolling(); claiming = false;
        pairingIntent.submitted = false;
        savePairingIntent(sessionStorage, pairingIntent);
        render(); return;
      }
    }
  } catch {
    if (current === generation && claiming) $("#device-onboarding-status").textContent = "Couldn't check registration. We'll keep trying when connected.";
  }
  if (current === generation && claiming) claimTimer = setTimeout(() => pollClaim(intent, current), 3000);
}
function closeAccountMenu() {
  closeNickname();
  closeInvite();
  $("#account-dropdown").hidden = true;
  $("#account-menu-button").setAttribute("aria-expanded", "false");
}
function toggleAccountMenu() {
  const open = $("#account-dropdown").hidden;
  $("#account-dropdown").hidden = !open;
  $("#account-menu-button").setAttribute("aria-expanded", String(open));
  if (!open) { closeNickname(); closeInvite(); }
}
function activeHoldForSelectedGate() {
  return devices.find(device => device.id === $("#device").value)?.hold || null;
}
function renderDeviceMetric() {
  const device = devices.find(item => item.id === $("#device").value);
  const metric = $("#device-metric");
  if (!device) { metric.textContent = ""; return; }
  const count = Number.isSafeInteger(device.holdCount) && device.holdCount >= 0 ? device.holdCount : 0;
  metric.textContent = `${count} hold${count === 1 ? "" : "s"} issued`;
}
function formatRemaining(milliseconds) {
  const seconds = Math.ceil(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`
    : `${minutes}:${String(rest).padStart(2, "0")}`;
}
function renderHold() {
  const hold = activeHoldForSelectedGate();
  const countdown = $("#hold-countdown");
  buttons.forEach(button => { button.classList.remove("hold-active"); button.style.removeProperty("--hold-progress"); });
  if (!hold) { countdown.hidden = true; return; }
  const durationMs = hold.durationSeconds * 1000;
  const remainingMs = hold.startedAtMs + durationMs - Date.now();
  if (remainingMs <= 0) {
    const device = devices.find(item => item.id === $("#device").value);
    if (device) device.hold = null;
    countdown.hidden = true;
    return;
  }
  const button = buttons.find(item => Number(item.dataset.duration) === hold.durationSeconds);
  if (!button) { countdown.hidden = true; return; }
  const progress = Math.min(100, Math.max(0, (1 - remainingMs / durationMs) * 100));
  button.classList.add("hold-active");
  button.style.setProperty("--hold-progress", progress.toFixed(4));
  countdown.hidden = false;
  countdown.textContent = `${formatRemaining(remainingMs)} remaining`;
}
function startCountdown() {
  clearInterval(countdownTimer);
  renderHold();
  renderDeviceMetric();
  countdownTimer = setInterval(renderHold, 1000);
}
function render() {
  const online = navigator.onLine;
  $("#offline").hidden = online;
  $("#connection").hidden = online && !busy && !!user;
  $("#connection").textContent = !online ? "Offline" : busy ? "Sending" : "Connecting";
  const working = busy || savingNickname || inviting || claiming;
  buttons.forEach(button => { button.disabled = !online || !user || working || !devices.length; });
  $("#device").disabled = working;
  $("#rename").disabled = !online || !user || working || !devices.length;
  $("#nickname").disabled = savingNickname;
  $("#nickname-save").disabled = !online || !user || working;
  $("#nickname-cancel").disabled = savingNickname;
  $("#invite").disabled = !online || !user || working || !devices.length;
  $("#invite-email").disabled = inviting;
  $("#invite-save").disabled = !online || !user || working || !devices.length;
  $("#invite-cancel").disabled = inviting;
  $("#admin-open").disabled = working || !online;
  $("#sign-in").disabled = !online || !gateway;
  $("#account-menu-button").disabled = working;
  $("#sign-out").disabled = working;
  $("#refresh").disabled = working || !online;
  $("#add-device").disabled = working || !online;
  $("#device-claim").disabled = claiming || !online || !user || !validPairingIntent(pairingIntent);
  $("#device-onboarding-nickname").disabled = claiming;
  $("#update").disabled = working;
  gatePhoto.sync({user, device: devices.find(device => device.id === $("#device").value), active: !controls.hidden, online});
  renderHold();
}
async function loadDevices(preferredId) {
  gatePhoto.reset();
  claiming = false;
  closeNickname();
  closeInvite();
  stopClaimPolling();
  adminView.close();
  $("#admin-open").hidden = true;
  const current = ++generation;
  devices = [];
  controls.hidden = true;
  render();
  if (!user) { hideLoading(); return; }
  showLoading("Loading devices");
  try {
    const response = await gateway.listDevices();
    if (current !== generation) return;
    devices = response.devices;
    // A role lookup failure must not prevent ordinary gate control.
    gateway.adminSession().then(session => {
      if (current === generation) $("#admin-open").hidden = !session.isAdmin;
    }).catch(() => {});
    const previousId = preferredId || selectedGateId;
    $("#device").replaceChildren(...devices.map(device => new Option(device.name, device.id)));
    if (devices.some(device => device.id === previousId)) $("#device").value = previousId;
    controls.hidden = devices.length === 0;
    state.hidden = devices.length > 0;
    state.textContent = devices.length ? "" : "No gate access yet. Add a device or ask the administrator to add " + user.email + ".";
    const existingScan = pairingIntent && devices.some(device => device.id === pairingIntent.deviceId);
    if (existingScan) {
      $("#device").value = pairingIntent.deviceId;
      clearPairing();
      closeOnboarding();
    } else if (pairingIntent || scanRequested || !devices.length) {
      openOnboarding(false);
      if (pairingIntent?.submitted) {
        claiming = true; render();
        pollClaim(pairingIntent, current);
      }
    } else closeOnboarding();
    rememberSelectedGate();
  } catch (error) {
    if (current !== generation) return;
    state.hidden = false;
    state.textContent = "Couldn't load gate access.";
    result.textContent = error.message || "Reconnect and refresh access.";
  } finally { if (current === generation) hideLoading(); }
  render();
}
$("#account-menu-button").onclick = toggleAccountMenu;
$("#refresh").onclick = () => { closeAccountMenu(); loadDevices(); };
$("#add-device").onclick = () => { closeAccountMenu(); openOnboarding(); };
$("#device-onboarding-cancel").onclick = () => {
  ++generation;
  clearPairing(); closeOnboarding();
  controls.hidden = !user || !devices.length;
  state.hidden = !!devices.length;
  rememberSelectedGate();
  render();
};
$("#device").onchange = () => { rememberSelectedGate(); closeNickname(); closeInvite(); renderHold(); renderDeviceMetric(); render(); };
$("#device-onboarding-form").onsubmit = async event => {
  event.preventDefault();
  if (claiming || !navigator.onLine || !user) return;
  if (!validPairingIntent(pairingIntent)) {
    $("#device-onboarding-status").textContent = "Scan a fresh QR code on the device's setup screen.";
    $("#device-onboarding-form").hidden = true;
    clearPairing(); render(); return;
  }
  const intent = pairingIntent;
  const nickname = $("#device-onboarding-nickname").value.trim();
  claiming = true;
  const current = generation;
  $("#device-onboarding-status").textContent = "Starting registration…";
  render();
  try {
    const status = await gateway.createDeviceClaim({deviceId: intent.deviceId, pairingCode: intent.pairingCode, ...(nickname ? {nickname} : {})});
    if (current !== generation) return;
    intent.submitted = true;
    intent.nickname = nickname;
    savePairingIntent(sessionStorage, intent);
    if (status.state === "registered") { await finishRegistration(intent.deviceId); return; }
    $("#device-onboarding-status").textContent = claimStatusMessage(status);
    await pollClaim(intent, current);
  } catch (error) {
    if (current !== generation) return;
    claiming = false;
    const rejected = ["permission-denied", "unauthenticated", "invalid-argument", "failed-precondition", "already-exists", "resource-exhausted"]
      .some(code => error.code === "functions/" + code);
    $("#device-onboarding-status").textContent = rejected ? error.message : "Couldn't start registration. Try again.";
    render();
  }
};
$("#invite").onclick = () => {
  const device = devices.find(d => d.id === $("#device").value);
  if (!device || inviting) return;
  closeNickname(); closeInvite();
  $("#invite-device").textContent = `Invite to ${device.name} (${device.id})`;
  $("#invite-form").hidden = false;
  $("#invite-email").focus();
};
$("#invite-cancel").onclick = () => { closeInvite(); $("#invite").focus(); };
$("#invite-form").onsubmit = async event => {
  event.preventDefault();
  if (busy || savingNickname || inviting || !navigator.onLine || !user || !devices.length) return;
  const deviceId = $("#device").value, email = $("#invite-email").value.trim();
  const current = generation;
  inviting = true;
  $("#invite-result").textContent = "Granting access…";
  $("#invite-share").hidden = true;
  render();
  try {
    const response = await gateway.inviteDeviceUser({deviceId, email, requestId: crypto.randomUUID(), issuedAtMs: Date.now()});
    if (current !== generation) return;
    const message = `Access granted to ${response.email}.`;
    $("#invite-result").textContent = message;
    $("#invite-share").hidden = false;
    result.textContent = message;
  } catch (error) {
    if (current !== generation) return;
    const rejected = ["permission-denied", "unauthenticated", "invalid-argument", "failed-precondition", "not-found"]
      .some(code => error.code === "functions/" + code);
    const message = rejected ? error.message : "Couldn't confirm access. Try granting access again to the same email.";
    $("#invite-result").textContent = message;
    result.textContent = message;
  } finally { inviting = false; render(); }
};
$("#rename").onclick = () => {
  const device = devices.find(d => d.id === $("#device").value);
  if (!device) return;
  closeInvite();
  $("#nickname").value = device.name;
  $("#nickname-form").hidden = false;
  $("#nickname-result").textContent = "";
  $("#nickname").focus();
  $("#nickname").select();
};
$("#nickname-cancel").onclick = () => { closeNickname(); $("#rename").focus(); };
$("#nickname-form").onsubmit = async event => {
  event.preventDefault();
  if (busy || savingNickname || inviting || !navigator.onLine || !user || !devices.length) return;
  const deviceId = $("#device").value, nickname = $("#nickname").value.trim();
  if (!nickname) { $("#nickname-result").textContent = "Enter a nickname."; return; }
  const current = generation;
  savingNickname = true;
  $("#nickname-result").textContent = "Saving…";
  render();
  try {
    const updated = await gateway.renameGate({deviceId, nickname});
    if (current !== generation) return;
    const device = devices.find(d => d.id === updated.id);
    if (device) device.name = updated.name;
    const option = [...$("#device").options].find(o => o.value === updated.id);
    if (option) option.textContent = updated.name;
    closeAccountMenu();
    result.textContent = "Gate nickname saved.";
  } catch {
    if (current === generation) $("#nickname-result").textContent = "Couldn't save the nickname. Refresh access to check it, or try again.";
  } finally { savingNickname = false; render(); }
};
$("#sign-in").onclick = async () => {
  try { await gateway.signIn(); }
  catch { result.textContent = "Couldn't start Google sign-in. Please try again."; }
};
$("#sign-out").onclick = async () => {
  try { closeAccountMenu(); await gateway.signOut(); result.textContent = ""; }
  catch { result.textContent = "Couldn't sign out. Please try again."; }
};
buttons.forEach(button => { button.onclick = async () => {
  if (busy || savingNickname || inviting || !navigator.onLine || !user || !devices.length) return;
  const durationSeconds = Number(button.dataset.duration);
  if (durationSeconds === 21600 && !window.confirm("Hold this gate open for 6 hours?")) return;
  const data = {deviceId: $("#device").value, durationSeconds, requestId: crypto.randomUUID(), issuedAtMs: Date.now()};
  busy = true;
  result.textContent = "Sending command…";
  render();
  try {
    const response = await gateway.holdGate(data);
    const device = devices.find(item => item.id === data.deviceId);
    if (device) device.hold = response.status === "accepted" ? response.hold || null : null;
    renderHold();
    result.textContent = response.status === "accepted"
      ? (durationSeconds === 0 ? "End-hold command accepted by broker." : "Hold command accepted by broker.") + " Gate movement is not confirmed."
      : "Delivery is uncertain. Check the gate before sending another command.";
  } catch (error) {
    const rejected = ["permission-denied", "unauthenticated", "invalid-argument", "failed-precondition", "resource-exhausted"]
      .some(code => error.code === "functions/" + code);
    result.textContent = rejected ? error.message : "Delivery is uncertain. Check the gate before sending another command.";
  } finally { busy = false; render(); }
}; });
window.addEventListener("online", render);
window.addEventListener("offline", render);
render();
try {
  gateway = await createGateway();
  gateway.onUser(next => {
    gatePhoto.reset();
    if (next?.uid !== user?.uid) {
      // A different account must never inherit the old dropdown selection.
      selectedGateId = null;
      if (next?.uid) {
        try { selectedGateId = localStorage.getItem(lastGateStorageKey(next.uid)); } catch {}
      }
    }
    adminView.close();
    $("#admin-open").hidden = true;
    user = next;
    document.querySelector("main").classList.toggle("authenticated", !!user);
    showProfile(user);
    result.textContent = "";
    $("#signed-out-hero").hidden = !!user;
    $("#account-menu-button").hidden = !user;
    if (!user) closeAccountMenu();
    if (!user) {
      ++generation; devices = []; closeOnboarding(); controls.hidden = true; hideLoading();
      const scanMessage = pairingIntent ? `Sign in with Google to register device ${pairingIntent.deviceId}. Your scan will be saved while you sign in.` : "Secure, timed access to your gate.";
      $("#signed-out-message").textContent = scanMessage;
      state.hidden = !!pairingIntent;
      state.textContent = "Sign in to control your gate.";
      render();
    }
    else loadDevices();
  });
  render();
} catch {
  hideLoading();
  state.hidden = false;
  state.textContent = "Secure connection couldn't start. Reconnect and reload.";
}
document.addEventListener("click", event => {
  if (!$(".account-menu").contains(event.target)) closeAccountMenu();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !$("#account-dropdown").hidden) {
    closeAccountMenu();
    $("#account-menu-button").focus();
  }
});
startCountdown();
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/service-worker.js", {updateViaCache: "none"}).then(async registration => {
    const offerUpdate = () => {
      if (!registration.waiting || !navigator.serviceWorker.controller) return;
      $("#update").hidden = false;
      $("#update").onclick = () => { if (!busy && !savingNickname && !inviting) { registration.waiting.postMessage("activate"); } };
    };
    offerUpdate();
    registration.addEventListener("updatefound", () => {
      registration.installing?.addEventListener("statechange", offerUpdate);
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => location.reload());
    // Ask for a fresh worker on every launch. This matters for installed mobile
    // apps, which otherwise can remain on an old shell for longer than Safari.
    await registration.update();
    offerUpdate();
  }).catch(() => {});
}
