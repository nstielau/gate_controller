// Only copied into artifacts/web-test by the explicit --test build.
export async function createGateway() {
  const scenario = window.__scenario || "authorized";
  if (scenario === "loading") await new Promise(resolve => { window.__releaseGateway = resolve; });
  if (scenario === "startup-failure") throw new Error("Gateway initialization failed");
  let callback;
  const operator = {uid: "test-operator", email: "operator@example.test", photoURL: "https://example.test/profile.jpg"};
  window.__setTestUser = next => callback(next);
  let claimPolls = 0;
  let devices = ["claim-success", "claim-expired"].includes(scenario)
    ? [] : [{id: "test-device", name: "Garden gate"}, {id: "second-device", name: "Driveway"}];
  window.__setTestDevices = next => { devices = next; };
  return {
    async createDeviceClaim(data) {
      window.__claims ||= []; window.__claims.push({...data});
      if (scenario === "claim-delayed") await new Promise(resolve => { window.__releaseClaim = resolve; });
      if (scenario === "claim-owned") throw Object.assign(new Error("Device already registered. Ask its owner for access."), {code: "functions/permission-denied"});
      return {deviceId: data.deviceId.trim().toLowerCase(), state: "pending", expiresAtMs: Date.now() + 7200000};
    },
    async deviceClaimStatus(data) {
      claimPolls++;
      window.__claimPolls = claimPolls;
      if (scenario === "claim-awaiting-setup") return {deviceId: data.deviceId, state: "awaiting_setup", owned: true};
      if (scenario === "claim-expired") return {deviceId: data.deviceId, state: "expired", expiresAtMs: Date.now() - 1};
      if (["claim-success", "claim-success-existing"].includes(scenario) && claimPolls === 2) return {deviceId: data.deviceId, state: "provisioning"};
      if (["claim-success", "claim-success-existing"].includes(scenario) && claimPolls >= 3) {
        if (!devices.some(device => device.id === data.deviceId)) devices.push({id: data.deviceId, name: data.deviceId});
        return {deviceId: data.deviceId, state: "registered"};
      }
      return {deviceId: data.deviceId, state: "pending", expiresAtMs: Date.now() + 7200000};
    },
    async adminSession() { return {isAdmin: scenario === "admin" || scenario === "admin-revoked"}; },
    async inviteDeviceUser(data) {
      window.__invitations ||= []; window.__invitations.push(data);
      await new Promise(resolve => setTimeout(resolve, 250));
      if (scenario === "invite-revoked") throw Object.assign(new Error("You cannot invite users to this device. Refresh access."), {code: "functions/permission-denied"});
      if (scenario === "invite-failure") throw new Error("Network disconnected");
      return {ok: true, email: data.email.toLowerCase(), deviceId: data.deviceId};
    },
    async adminOverview() {
      if (scenario === "admin-revoked") throw new Error("revoked");
      window.__adminReads = (window.__adminReads || 0) + 1;
      const failOverview = window.__failAdminOverview;
      const setupDevice = window.__setupDevice ? structuredClone(window.__setupDevice) : null;
      if (window.__delayAdminOverview) await new Promise(resolve => { window.__releaseAdminOverview = resolve; });
      if (failOverview) throw new Error("Overview unavailable");
      window.__admins ||= [{email: "nick.stielau@gmail.com", owner: true}];
      return {admins: window.__admins, devices: [setupDevice || {id: "test-device", name: "Garden gate", enabled: true, otaEnrolled: true, target: window.__target || null, reported: window.__firmwareReport || null, observation: window.__firmwareReport ? {
        lastSeenAtMs: window.__firmwareReport.atMs, appVersion: window.__firmwareReport.version,
        baseVersion: window.__firmwareReport.base_version || null, reportedAtMs: window.__firmwareReport.atMs,
      } : null}], releases: [{version: "1.0.0"}]};
    },
    async adminStats(data) {
      window.__statsReads ||= []; window.__statsReads.push(data);
      const fail = window.__failStats;
      const result = structuredClone(data.deviceId
        ? {deviceId: data.deviceId, people: data.deviceId === "test-device" ? window.__statsPeople || [] : [], truncated: window.__statsPeopleTruncated || false}
        : {devices: window.__statsDevices || [], truncated: window.__statsDevicesTruncated || false});
      if (window.__delayStats) await new Promise(resolve => { window.__releaseStats = resolve; });
      if (fail) throw new Error("Statistics unavailable");
      return result;
    },
    async adminChange(data) {
      window.__adminChanges ||= []; window.__adminChanges.push(data);
      if (window.__delayAdminChange) await new Promise(resolve => { window.__releaseAdminChange = resolve; });
      if (window.__failAdminChange) throw new Error("Uncertain response");
      if (data.action === "restartSetup") {
        window.__setupDevice.enabled = false;
        window.__setupDevice.setupReset = {state: "pending", requestedAtMs: Date.now()};
      }
      if (data.action === "grantAdmin") window.__admins.push({email: data.email, owner: false});
      if (data.action === "revokeAdmin") window.__admins = window.__admins.filter(a => a.email !== data.email);
      if (data.action === "targetFirmware") window.__target = {version: data.version, sequence: 1, enabled: true};
      if (data.action === "pauseFirmware") window.__target = {enabled: false, sequence: 2};
      return {ok: true};
    },
    onUser(fn) { callback = fn; fn((scenario === "signed-out" || (scenario === "claim-login-redirect" && !sessionStorage.getItem("test.signedIn"))) ? null : operator); },
    async signIn() { if (scenario === "claim-login-redirect") { sessionStorage.setItem("test.signedIn", "1"); location.assign("/"); return; } callback(operator); },
    async signOut() { callback(null); },
    async listDevices() {
      if (scenario === "loading") await new Promise(resolve => { window.__releaseDevices = resolve; });
      if (scenario === "load-failure") throw new Error("Reconnect and refresh access.");
      return {devices: scenario === "unauthorized" ? [] : devices};
    },
    async getGatePhoto({deviceId}) {
      window.__photoReads ||= []; window.__photoReads.push(deviceId);
      const photo = structuredClone(window.__photos?.[deviceId] || null);
      if (window.__delayPhotoRead) return await new Promise(resolve => {
        window.__releasePhotoReads ||= []; window.__releasePhotoReads.push(resolve);
      });
      if (window.__failPhotoRead) throw Object.assign(new Error("Photo access denied"), {code: "functions/permission-denied"});
      return {deviceId, photo};
    },
    async updateGatePhoto(data) {
      window.__photoUpdates ||= []; window.__photoUpdates.push({...data});
      if (window.__delayPhotoUpdate) await new Promise(resolve => { window.__releasePhotoUpdate = resolve; });
      if (window.__denyPhotoUpdate) throw Object.assign(new Error("Photo access denied"), {code: "functions/permission-denied"});
      if (window.__failPhotoUpdate) throw new Error("Photo unavailable");
      window.__photos ||= {};
      const photo = data.dataUrl ? {version: String(window.__photoUpdates.length), dataUrl: data.dataUrl} : null;
      window.__photos[data.deviceId] = photo;
      return {deviceId: data.deviceId, photo};
    },
    async renameGate({deviceId, nickname}) {
      if (scenario === "failure") throw new Error("Network disconnected");
      const device = devices.find(d => d.id === deviceId);
      device.name = nickname;
      return {...device};
    },
    async holdGate(data) {
      window.__commands ||= []; window.__commands.push(data);
      await new Promise(resolve => setTimeout(resolve, 250));
      if (scenario === "failure") throw new Error("Network disconnected");
      const device = devices.find(item => item.id === data.deviceId);
      device.hold = data.durationSeconds ? {startedAtMs: Date.now(), durationSeconds: data.durationSeconds} : null;
      return {status: "accepted", commandId: "test-command", hold: device.hold};
    }
  };
}
