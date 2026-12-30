/*
  LIVE LOCATION APPLICATION
  -------------------------
  This file handles:
  1. Creating a sharing session.
  2. Reading GPS coordinates from the sender's browser.
  3. Sending throttled, ordered coordinates to Supabase.
  4. Polling coordinates on the viewer's browser without overlap.
  5. Updating the Leaflet map marker and trail.
*/

(() => {
  "use strict";

  // ---------- 1. Constants ----------
  const DEFAULT_MAP_CENTER = [17.385, 78.4867];
  const DEFAULT_MAP_ZOOM = 12;
  const ACTIVE_ZOOM = 15;
  const SHARE_CODE_LENGTH = 10;
  const SHARE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars (no O/0, I/1)
  const MAX_TRAIL_POINTS = 250;
  const UPLOAD_MIN_INTERVAL_MS = 2000;
  const VIEWER_POLL_INTERVAL_MS = 3000;
  const DEFAULT_MAP_DESCRIPTION = "A location marker will appear here after GPS is available.";

  // ---------- 2. Supabase configuration ----------
  const config = window.APP_CONFIG || {};
  const supabaseUrl = typeof config.SUPABASE_URL === "string" ? config.SUPABASE_URL.trim() : "";
  const supabaseAnonKey =
    typeof config.SUPABASE_ANON_KEY === "string" ? config.SUPABASE_ANON_KEY.trim() : "";

  const hasSupabaseConfig =
    Boolean(supabaseUrl) &&
    Boolean(supabaseAnonKey) &&
    !supabaseUrl.includes("PASTE_YOUR") &&
    !supabaseAnonKey.includes("PASTE_YOUR");

  const hasSupabaseLibrary =
    Boolean(window.supabase) && typeof window.supabase.createClient === "function";

  const supabaseClient =
    hasSupabaseConfig && hasSupabaseLibrary
      ? window.supabase.createClient(supabaseUrl, supabaseAnonKey)
      : null;

  // ---------- 3. Get HTML elements ----------
  const elements = {
    shareTab: document.getElementById("shareTab"),
    viewTab: document.getElementById("viewTab"),
    sharePanel: document.getElementById("sharePanel"),
    viewPanel: document.getElementById("viewPanel"),

    sessionLabel: document.getElementById("sessionLabel"),
    startSharingButton: document.getElementById("startSharingButton"),
    stopSharingButton: document.getElementById("stopSharingButton"),
    senderStatus: document.getElementById("senderStatus"),
    shareCodeCard: document.getElementById("shareCodeCard"),
    shareCode: document.getElementById("shareCode"),
    copyCodeButton: document.getElementById("copyCodeButton"),

    viewCodeInput: document.getElementById("viewCodeInput"),
    connectButton: document.getElementById("connectButton"),
    disconnectButton: document.getElementById("disconnectButton"),
    viewerStatus: document.getElementById("viewerStatus"),

    mapDescription: document.getElementById("mapDescription"),
    connectionIndicator: document.getElementById("connectionIndicator"),
    latitudeValue: document.getElementById("latitudeValue"),
    longitudeValue: document.getElementById("longitudeValue"),
    lastUpdateValue: document.getElementById("lastUpdateValue")
  };

  // ---------- 4. Create the OpenStreetMap ----------
  const hasLeaflet = Boolean(window.L) && typeof window.L.map === "function";
  const map = hasLeaflet ? L.map("map").setView(DEFAULT_MAP_CENTER, DEFAULT_MAP_ZOOM) : null;

  if (map) {
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);
  } else {
    elements.mapDescription.textContent = "Map library failed to load. Check your internet connection.";
  }

  let locationMarker = null;
  let accuracyCircle = null;
  let movementLine = null;
  let movementPoints = [];
  let hasCenteredOnFix = false;

  // ---------- 5. Application state ----------
  let gpsWatchId = null;
  let viewerPollTimerId = null;
  let viewerSessionToken = 0;
  let activeShareCode = null;
  let ownerSecret = null;
  let currentMode = null; // "sender", "viewer", or null

  // Sender upload throttling / ordering state
  let isUploading = false;
  let lastUploadStartedAt = 0;
  let pendingUploadFix = null;
  let deferredUploadTimerId = null;

  // Viewer deduplication state
  let lastRenderedUpdatedAt = null;
  let lastRenderedLat = null;
  let lastRenderedLng = null;

  // Copy button feedback timer
  let copyResetTimerId = null;

  // ---------- 6. Small helper functions ----------
  function showStatus(element, message) {
    element.textContent = message;
  }

  function setConnectionIndicator(isActive) {
    elements.connectionIndicator.classList.toggle("active", isActive);
  }

  function normalizeShareCode(value) {
    return String(value || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, SHARE_CODE_LENGTH);
  }

  function makeRandomCode() {
    const randomValues = new Uint8Array(SHARE_CODE_LENGTH);
    crypto.getRandomValues(randomValues);

    // 256 is evenly divisible by 32, so modulo introduces no bias.
    return Array.from(randomValues, value =>
      SHARE_CODE_ALPHABET[value % SHARE_CODE_ALPHABET.length]
    ).join("");
  }

  function makeOwnerSecret() {
    // Kept only in this browser tab's memory and never displayed.
    const randomValues = new Uint8Array(32);
    crypto.getRandomValues(randomValues);

    return Array.from(randomValues, value =>
      value.toString(16).padStart(2, "0")
    ).join("");
  }

  function resetCopyButtonLabel() {
    if (copyResetTimerId !== null) {
      window.clearTimeout(copyResetTimerId);
      copyResetTimerId = null;
    }

    elements.copyCodeButton.textContent = "Copy code";
  }

  function checkSupabaseConfiguration() {
    if (!hasSupabaseLibrary) {
      throw new Error("Supabase library failed to load. Check your internet connection and reload.");
    }

    if (!supabaseClient) {
      throw new Error(
        "Supabase is not configured. Add your Project URL and anon key in js/config.js."
      );
    }
  }

  async function callDatabaseFunction(functionName, parameters) {
    checkSupabaseConfiguration();

    const { data, error } = await supabaseClient.rpc(functionName, parameters);

    if (error) {
      throw new Error(error.message);
    }

    return data;
  }

  // ---------- 7. Update the map ----------
  function displayLocation(
    latitude,
    longitude,
    updatedAt,
    { accuracy = null, isOwnLocation = false, label = null } = {}
  ) {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return;
    }

    const point = [latitude, longitude];
    const hasMoved = latitude !== lastRenderedLat || longitude !== lastRenderedLng;

    lastRenderedUpdatedAt = updatedAt;
    lastRenderedLat = latitude;
    lastRenderedLng = longitude;

    if (map) {
      if (!locationMarker) {
        locationMarker = L.marker(point, { title: label || "Shared location" }).addTo(map);
      } else {
        locationMarker.setLatLng(point);
      }

      // Show GPS accuracy ring only on the sender's own device.
      if (accuracyCircle) {
        map.removeLayer(accuracyCircle);
        accuracyCircle = null;
      }

      if (isOwnLocation && Number.isFinite(accuracy) && accuracy > 0) {
        accuracyCircle = L.circle(point, {
          radius: accuracy,
          color: "#2563eb",
          weight: 1,
          fillOpacity: 0.07
        }).addTo(map);
      }

      // Add to trail only when coordinates actually change.
      if (hasMoved || movementPoints.length === 0) {
        movementPoints.push(point);

        if (movementPoints.length > MAX_TRAIL_POINTS) {
          movementPoints.shift();
        }

        if (!movementLine) {
          movementLine = L.polyline(movementPoints, {
            color: "#2563eb",
            weight: 4,
            opacity: 0.7
          }).addTo(map);
        } else {
          movementLine.setLatLngs(movementPoints);
        }
      }

      // Fit/zoom once on the first fix; afterwards pan only if the point leaves the view.
      if (!hasCenteredOnFix) {
        map.setView(point, Math.max(map.getZoom(), ACTIVE_ZOOM));
        hasCenteredOnFix = true;
      } else if (hasMoved && !map.getBounds().pad(-0.15).contains(point)) {
        map.panTo(point);
      }
    }

    const timestamp = updatedAt ? new Date(updatedAt) : null;
    elements.latitudeValue.textContent = latitude.toFixed(6);
    elements.longitudeValue.textContent = longitude.toFixed(6);
    elements.lastUpdateValue.textContent =
      timestamp && !Number.isNaN(timestamp.getTime()) ? timestamp.toLocaleTimeString() : "—";

    const descriptionPrefix = label ? `${label} — ` : "";
    elements.mapDescription.textContent = `${descriptionPrefix}Showing the most recently received location.`;
    setConnectionIndicator(true);
  }

  function clearDisplayedMovement() {
    movementPoints = [];
    hasCenteredOnFix = false;
    lastRenderedUpdatedAt = null;
    lastRenderedLat = null;
    lastRenderedLng = null;

    if (map) {
      if (movementLine) {
        map.removeLayer(movementLine);
        movementLine = null;
      }

      if (accuracyCircle) {
        map.removeLayer(accuracyCircle);
        accuracyCircle = null;
      }

      if (locationMarker) {
        map.removeLayer(locationMarker);
        locationMarker = null;
      }
    }

    elements.latitudeValue.textContent = "—";
    elements.longitudeValue.textContent = "—";
    elements.lastUpdateValue.textContent = "—";
    elements.mapDescription.textContent = DEFAULT_MAP_DESCRIPTION;
    setConnectionIndicator(false);
  }

  // ---------- 8. Switch between sender and viewer ----------
  function switchTab(mode) {
    const showSender = mode === "sender";

    elements.sharePanel.classList.toggle("hidden", !showSender);
    elements.viewPanel.classList.toggle("hidden", showSender);

    elements.shareTab.classList.toggle("active", showSender);
    elements.viewTab.classList.toggle("active", !showSender);

    elements.shareTab.setAttribute("aria-selected", String(showSender));
    elements.viewTab.setAttribute("aria-selected", String(!showSender));

    if (map) {
      map.invalidateSize();
    }
  }

  elements.shareTab.addEventListener("click", () => switchTab("sender"));
  elements.viewTab.addEventListener("click", () => switchTab("viewer"));

  // ---------- 9. Throttled sender uploads ----------
  function resetUploadQueue() {
    pendingUploadFix = null;
    isUploading = false;
    lastUploadStartedAt = 0;

    if (deferredUploadTimerId !== null) {
      window.clearTimeout(deferredUploadTimerId);
      deferredUploadTimerId = null;
    }
  }

  function queueLocationUpload(fix) {
    if (currentMode !== "sender" || !activeShareCode || !ownerSecret) {
      return;
    }

    pendingUploadFix = fix;
    flushPendingUpload();
  }

  async function flushPendingUpload() {
    if (isUploading || !pendingUploadFix || currentMode !== "sender") {
      return;
    }

    const elapsed = Date.now() - lastUploadStartedAt;
    if (elapsed < UPLOAD_MIN_INTERVAL_MS) {
      if (deferredUploadTimerId === null) {
        deferredUploadTimerId = window.setTimeout(() => {
          deferredUploadTimerId = null;
          flushPendingUpload();
        }, UPLOAD_MIN_INTERVAL_MS - elapsed);
      }
      return;
    }

    const fix = pendingUploadFix;
    pendingUploadFix = null;
    isUploading = true;
    lastUploadStartedAt = Date.now();

    const shareCodeSnapshot = activeShareCode;
    const ownerSecretSnapshot = ownerSecret;

    try {
      await callDatabaseFunction("update_shared_location", {
        p_share_code: shareCodeSnapshot,
        p_owner_secret: ownerSecretSnapshot,
        p_latitude: fix.latitude,
        p_longitude: fix.longitude,
        p_accuracy: Number.isFinite(fix.accuracy) ? fix.accuracy : null
      });
    } catch (error) {
      if (currentMode === "sender" && activeShareCode === shareCodeSnapshot) {
        showStatus(elements.senderStatus, `Could not upload location: ${error.message}`);
      }
    } finally {
      isUploading = false;

      if (pendingUploadFix && currentMode === "sender") {
        flushPendingUpload();
      }
    }
  }

  // ---------- 10. Start sharing the sender's location ----------
  async function startSharing() {
    if (currentMode) {
      showStatus(elements.senderStatus, "Stop the current session before starting another.");
      return;
    }

    if (!navigator.geolocation) {
      showStatus(elements.senderStatus, "This browser does not support GPS location access.");
      return;
    }

    try {
      elements.startSharingButton.disabled = true;
      elements.sessionLabel.disabled = true;
      showStatus(elements.senderStatus, "Creating a secure sharing session…");

      const code = makeRandomCode();
      const secret = makeOwnerSecret();
      const label = elements.sessionLabel.value.trim() || "Shared location";

      await callDatabaseFunction("create_location_session", {
        p_share_code: code,
        p_owner_secret: secret,
        p_label: label
      });

      activeShareCode = code;
      ownerSecret = secret;
      currentMode = "sender";
      resetCopyButtonLabel();

      elements.shareCode.textContent = activeShareCode;
      elements.shareCodeCard.classList.remove("hidden");
      elements.stopSharingButton.disabled = false;

      showStatus(elements.senderStatus, "Waiting for GPS permission…");

      gpsWatchId = navigator.geolocation.watchPosition(
        position => {
          if (currentMode !== "sender") {
            return;
          }

          const { latitude, longitude, accuracy } = position.coords;

          if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
            return;
          }

          const updatedAt = new Date().toISOString();

          displayLocation(latitude, longitude, updatedAt, {
            accuracy: Number.isFinite(accuracy) ? accuracy : null,
            isOwnLocation: true,
            label
          });

          const accuracyText = Number.isFinite(accuracy)
            ? `GPS accuracy: approximately ${Math.round(accuracy)} metres.`
            : "GPS accuracy unavailable.";
          showStatus(elements.senderStatus, `Sharing is active. ${accuracyText}`);

          queueLocationUpload({ latitude, longitude, accuracy });
        },
        error => {
          if (currentMode !== "sender") {
            return;
          }

          const messages = {
            1: "Location permission was denied. Allow location access in your browser settings.",
            2: "Your device could not determine its location. Try again where GPS reception is better.",
            3: "GPS request timed out. Keep the page open and try again."
          };

          showStatus(elements.senderStatus, messages[error.code] || error.message);
        },
        {
          enableHighAccuracy: true,
          maximumAge: 3000,
          timeout: 20000
        }
      );
    } catch (error) {
      activeShareCode = null;
      ownerSecret = null;
      currentMode = null;
      elements.startSharingButton.disabled = false;
      elements.sessionLabel.disabled = false;
      showStatus(elements.senderStatus, error.message);
    }
  }

  elements.startSharingButton.addEventListener("click", startSharing);
  elements.sessionLabel.addEventListener("keydown", event => {
    if (event.key === "Enter" && !elements.startSharingButton.disabled) {
      event.preventDefault();
      startSharing();
    }
  });

  // ---------- 11. Stop sharing ----------
  elements.stopSharingButton.addEventListener("click", async () => {
    elements.stopSharingButton.disabled = true;

    if (gpsWatchId !== null) {
      navigator.geolocation.clearWatch(gpsWatchId);
      gpsWatchId = null;
    }

    const codeToStop = activeShareCode;
    const secretToStop = ownerSecret;

    activeShareCode = null;
    ownerSecret = null;
    currentMode = null;
    resetUploadQueue();
    resetCopyButtonLabel();

    elements.shareCodeCard.classList.add("hidden");
    clearDisplayedMovement();

    try {
      if (codeToStop && secretToStop) {
        await callDatabaseFunction("stop_location_session", {
          p_share_code: codeToStop,
          p_owner_secret: secretToStop
        });
      }

      showStatus(elements.senderStatus, "Location sharing has stopped.");
    } catch (error) {
      showStatus(
        elements.senderStatus,
        `GPS stopped on this device, but the server could not be updated: ${error.message}`
      );
    } finally {
      elements.startSharingButton.disabled = false;
      elements.sessionLabel.disabled = false;
    }
  });

  // ---------- 12. Copy the sharing code ----------
  elements.copyCodeButton.addEventListener("click", async () => {
    const code = elements.shareCode.textContent.trim();
    if (!code) {
      return;
    }

    try {
      await navigator.clipboard.writeText(code);
      elements.copyCodeButton.textContent = "Copied";

      if (copyResetTimerId !== null) {
        window.clearTimeout(copyResetTimerId);
      }

      copyResetTimerId = window.setTimeout(() => {
        elements.copyCodeButton.textContent = "Copy code";
        copyResetTimerId = null;
      }, 2000);
    } catch {
      showStatus(elements.senderStatus, "Copy was blocked. Select and copy the code manually.");
    }
  });

  // ---------- 13. View another person's shared location ----------
  function scheduleNextPoll(token) {
    if (viewerPollTimerId !== null) {
      window.clearTimeout(viewerPollTimerId);
    }

    viewerPollTimerId = window.setTimeout(() => {
      viewerPollTimerId = null;
      pollViewerLocation(token);
    }, VIEWER_POLL_INTERVAL_MS);
  }

  function applySessionUpdate(session) {
    if (session.latitude === null || session.longitude === null) {
      return;
    }

    const isNewUpdate =
      session.updated_at !== lastRenderedUpdatedAt ||
      session.latitude !== lastRenderedLat ||
      session.longitude !== lastRenderedLng;

    if (isNewUpdate) {
      displayLocation(session.latitude, session.longitude, session.updated_at, {
        accuracy: session.accuracy_m,
        isOwnLocation: false,
        label: session.label || null
      });
    }

    const accuracyNote = Number.isFinite(session.accuracy_m)
      ? ` (accuracy ~${Math.round(session.accuracy_m)} m)`
      : "";
    showStatus(elements.viewerStatus, `Receiving location updates${accuracyNote}.`);
  }

  async function pollViewerLocation(token) {
    if (currentMode !== "viewer" || token !== viewerSessionToken || !activeShareCode) {
      return;
    }

    try {
      const latestSession = await callDatabaseFunction("get_shared_location", {
        p_share_code: activeShareCode
      });

      if (currentMode !== "viewer" || token !== viewerSessionToken) {
        return;
      }

      if (!latestSession || !latestSession.is_sharing) {
        stopViewing("The sender has stopped sharing their location.");
        return;
      }

      applySessionUpdate(latestSession);
    } catch (error) {
      if (currentMode === "viewer" && token === viewerSessionToken) {
        showStatus(elements.viewerStatus, `Could not refresh location: ${error.message}`);
      }
    }

    if (currentMode === "viewer" && token === viewerSessionToken) {
      scheduleNextPoll(token);
    }
  }

  async function connectToSession() {
    if (currentMode) {
      showStatus(elements.viewerStatus, "Stop the current session before connecting.");
      return;
    }

    const code = normalizeShareCode(elements.viewCodeInput.value);
    elements.viewCodeInput.value = code;

    if (code.length !== SHARE_CODE_LENGTH) {
      showStatus(elements.viewerStatus, `Enter a valid ${SHARE_CODE_LENGTH}-character sharing code.`);
      return;
    }

    try {
      elements.connectButton.disabled = true;
      showStatus(elements.viewerStatus, "Checking the sharing code…");

      const session = await callDatabaseFunction("get_shared_location", {
        p_share_code: code
      });

      if (!session || !session.is_sharing) {
        throw new Error("No active sharing session was found for that code.");
      }

      activeShareCode = code;
      currentMode = "viewer";
      viewerSessionToken += 1;
      const token = viewerSessionToken;

      elements.viewCodeInput.disabled = true;
      elements.disconnectButton.classList.remove("hidden");
      showStatus(elements.viewerStatus, "Connected. Waiting for the first GPS update…");

      applySessionUpdate(session);
      scheduleNextPoll(token);
    } catch (error) {
      elements.connectButton.disabled = false;
      showStatus(elements.viewerStatus, error.message);
    }
  }

  elements.viewCodeInput.addEventListener("input", () => {
    const cleaned = normalizeShareCode(elements.viewCodeInput.value);
    if (elements.viewCodeInput.value !== cleaned) {
      elements.viewCodeInput.value = cleaned;
    }
  });

  elements.connectButton.addEventListener("click", connectToSession);
  elements.viewCodeInput.addEventListener("keydown", event => {
    if (event.key === "Enter" && !elements.connectButton.disabled) {
      event.preventDefault();
      connectToSession();
    }
  });

  // ---------- 14. Stop viewing ----------
  function stopViewing(message) {
    viewerSessionToken += 1;

    if (viewerPollTimerId !== null) {
      window.clearTimeout(viewerPollTimerId);
      viewerPollTimerId = null;
    }

    activeShareCode = null;
    currentMode = null;

    elements.connectButton.disabled = false;
    elements.viewCodeInput.disabled = false;
    elements.disconnectButton.classList.add("hidden");

    clearDisplayedMovement();
    showStatus(elements.viewerStatus, message);
  }

  elements.disconnectButton.addEventListener("click", () => {
    stopViewing("You have stopped viewing this location.");
  });

  // Warn before accidentally closing/reloading while actively sharing.
  window.addEventListener("beforeunload", event => {
    if (currentMode === "sender") {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  // ---------- 15. Initial setup message ----------
  if (!hasSupabaseLibrary) {
    showStatus(
      elements.senderStatus,
      "Supabase library failed to load. Check your internet connection and reload."
    );
  } else if (!supabaseClient) {
    showStatus(
      elements.senderStatus,
      "Setup required: add your Supabase Project URL and anon key in js/config.js."
    );
  }
})();
