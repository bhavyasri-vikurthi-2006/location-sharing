/*
  LIVE LOCATION APPLICATION
  -------------------------
  This file handles:
  1. Creating a sharing session.
  2. Reading GPS coordinates from the sender's browser.
  3. Sending throttled, ordered coordinates to Supabase.
  4. Polling the friend's shared coordinates on the viewer's browser.
  5. Tracking the viewer's own GPS and drawing a live OSRM road route.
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

  // OSRM live road-routing configuration
  const OSRM_BASE_URL = "https://router.project-osrm.org/route/v1/driving/";
  const ROUTE_RECALC_THRESHOLD_M = 50;
  const ROUTE_DEBOUNCE_MS = 600;
  const ROUTE_MIN_INTERVAL_MS = 3000;
  const ROUTE_RETRY_COOLDOWN_MS = 10000;
  const ROUTE_TIMEOUT_MS = 12000;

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

    routeInfoCard: document.getElementById("routeInfoCard"),
    routeStatusBadge: document.getElementById("routeStatusBadge"),
    routeDistanceValue: document.getElementById("routeDistanceValue"),
    routeDurationValue: document.getElementById("routeDurationValue"),
    routeStatusMessage: document.getElementById("routeStatusMessage"),

    mapLegend: document.getElementById("mapLegend"),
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

  // Friend/sender map layers
  let locationMarker = null;
  let accuracyCircle = null;
  let movementLine = null;
  let movementPoints = [];
  let hasCenteredOnFix = false;

  // Viewer and road-route map layers
  let viewerMarker = null;
  let viewerAccuracyCircle = null;
  let routeLayer = null;
  let hasFittedRouteBounds = false;

  // ---------- 5. Application state ----------
  let gpsWatchId = null; // Sender GPS watcher
  let viewerGpsWatchId = null; // Viewer GPS watcher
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

  // Viewer deduplication and separate source/destination coordinates
  let lastRenderedUpdatedAt = null;
  let lastRenderedLat = null;
  let lastRenderedLng = null;
  let viewerCoords = null; // Source: viewer's own browser GPS
  let friendCoords = null; // Destination: friend's shared location from Supabase
  let viewerGpsAvailable = false;

  // Route calculation throttling / concurrency state
  let isRouting = false;
  let pendingRouteRecalc = false;
  let routeDebounceTimerId = null;
  let routeAbortController = null;
  let lastRoutedViewer = null;
  let lastRoutedFriend = null;
  let lastRouteAttemptAt = 0;
  let lastRouteFailed = false;

  // Copy button feedback timer
  let copyResetTimerId = null;

  // ---------- 6. Small helper functions ----------
  function showStatus(element, message) {
    element.textContent = message;
  }

  function setConnectionIndicator(isActive) {
    elements.connectionIndicator.classList.toggle("active", isActive);
  }

  function isValidCoordinate(latitude, longitude) {
    return (
      typeof latitude === "number" &&
      typeof longitude === "number" &&
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      latitude >= -90 &&
      latitude <= 90 &&
      longitude >= -180 &&
      longitude <= 180
    );
  }

  function distanceInMeters(lat1, lng1, lat2, lng2) {
    const earthRadiusM = 6371000;
    const toRadians = degrees => (degrees * Math.PI) / 180;
    const deltaLat = toRadians(lat2 - lat1);
    const deltaLng = toRadians(lng2 - lng1);

    const a =
      Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
      Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(deltaLng / 2) *
      Math.sin(deltaLng / 2);

    return 2 * earthRadiusM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatDistanceKm(meters) {
    return `${(meters / 1000).toFixed(2)} km`;
  }

  function formatDuration(seconds) {
    if (seconds < 60) {
      return "< 1 min";
    }

    const totalMinutes = Math.round(seconds / 60);
    if (totalMinutes < 60) {
      return `${totalMinutes} min`;
    }

    const hours = Math.floor(totalMinutes / 60);
    const remainingMinutes = totalMinutes % 60;
    return remainingMinutes > 0 ? `${hours} hr ${remainingMinutes} min` : `${hours} hr`;
  }

  function createDotIcon(modifierClass) {
    return L.divIcon({
      className: `marker-dot ${modifierClass}`,
      iconSize: [18, 18],
      iconAnchor: [9, 9]
    });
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

  function setRouteStatus(badgeText, message, state = "default") {
    elements.routeStatusBadge.textContent = badgeText;
    elements.routeStatusBadge.classList.toggle("active", state === "active");
    elements.routeStatusBadge.classList.toggle("error", state === "error");
    elements.routeStatusMessage.textContent = message;
  }

  function resetRoutePanel() {
    elements.routeDistanceValue.textContent = "—";
    elements.routeDurationValue.textContent = "—";
    setRouteStatus("Waiting", "Waiting for your GPS and your friend's shared location.");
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
    { accuracy = null, isOwnLocation = false, label = null, skipAutoCenter = false } = {}
  ) {
    if (!isValidCoordinate(latitude, longitude)) {
      return;
    }

    const point = [latitude, longitude];
    const hasMoved = latitude !== lastRenderedLat || longitude !== lastRenderedLng;

    lastRenderedUpdatedAt = updatedAt;
    lastRenderedLat = latitude;
    lastRenderedLng = longitude;

    if (map) {
      const markerTitle = label || (isOwnLocation ? "Your shared location" : "Friend's shared location");

      if (!locationMarker) {
        const markerOptions = isOwnLocation
          ? { title: markerTitle }
          : { title: markerTitle, icon: createDotIcon("marker-dot-friend") };
        locationMarker = L.marker(point, markerOptions).addTo(map);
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

      // Draw a breadcrumb trail only when coordinates actually change.
      if (hasMoved || movementPoints.length === 0) {
        movementPoints.push(point);

        if (movementPoints.length > MAX_TRAIL_POINTS) {
          movementPoints.shift();
        }

        if (!movementLine) {
          const lineOptions = isOwnLocation
            ? { color: "#2563eb", weight: 4, opacity: 0.7 }
            : { color: "#dc2626", weight: 3, opacity: 0.45, dashArray: "5, 6" };
          movementLine = L.polyline(movementPoints, lineOptions).addTo(map);
        } else {
          movementLine.setLatLngs(movementPoints);
        }
      }

      // In viewer mode with an active route, let fitRouteAndMarkers manage viewport bounds.
      if (!skipAutoCenter) {
        if (!hasCenteredOnFix) {
          map.setView(point, Math.max(map.getZoom(), ACTIVE_ZOOM));
          hasCenteredOnFix = true;
        } else if (hasMoved && !map.getBounds().pad(-0.15).contains(point)) {
          map.panTo(point);
        }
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

  function displayViewerLocation(latitude, longitude, accuracy = null) {
    if (!map || !isValidCoordinate(latitude, longitude)) {
      return;
    }

    const point = [latitude, longitude];

    if (!viewerMarker) {
      viewerMarker = L.marker(point, {
        title: "Your current location",
        icon: createDotIcon("marker-dot-viewer")
      }).addTo(map);
    } else {
      viewerMarker.setLatLng(point);
    }

    if (viewerAccuracyCircle) {
      map.removeLayer(viewerAccuracyCircle);
      viewerAccuracyCircle = null;
    }

    if (Number.isFinite(accuracy) && accuracy > 0) {
      viewerAccuracyCircle = L.circle(point, {
        radius: accuracy,
        color: "#2563eb",
        weight: 1,
        fillOpacity: 0.06
      }).addTo(map);
    }
  }

  function fitRouteAndMarkers() {
    if (!map) {
      return;
    }

    const bounds = L.latLngBounds([]);

    if (routeLayer) {
      const routeBounds = routeLayer.getBounds();
      if (routeBounds.isValid()) {
        bounds.extend(routeBounds);
      }
    }

    if (viewerMarker) {
      bounds.extend(viewerMarker.getLatLng());
    }

    if (locationMarker) {
      bounds.extend(locationMarker.getLatLng());
    }

    if (!bounds.isValid()) {
      return;
    }

    if (!hasFittedRouteBounds) {
      map.fitBounds(bounds, { padding: [44, 44], maxZoom: 16 });
      hasFittedRouteBounds = true;
      hasCenteredOnFix = true;
      return;
    }

    // Only re-fit on subsequent updates if either marker leaves the padded viewport.
    const innerBounds = map.getBounds().pad(-0.08);
    const viewerOutside = viewerMarker && !innerBounds.contains(viewerMarker.getLatLng());
    const friendOutside = locationMarker && !innerBounds.contains(locationMarker.getLatLng());

    if (viewerOutside || friendOutside) {
      map.fitBounds(bounds, { padding: [44, 44], maxZoom: 16 });
    }
  }

  function clearRouteLayer() {
    if (map && routeLayer) {
      map.removeLayer(routeLayer);
    }

    routeLayer = null;
    hasFittedRouteBounds = false;
  }

  function clearViewerLayers() {
    if (map) {
      if (viewerMarker) {
        map.removeLayer(viewerMarker);
        viewerMarker = null;
      }

      if (viewerAccuracyCircle) {
        map.removeLayer(viewerAccuracyCircle);
        viewerAccuracyCircle = null;
      }
    }

    clearRouteLayer();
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

    clearViewerLayers();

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

          if (!isValidCoordinate(latitude, longitude)) {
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

  // ---------- 13. Viewer GPS tracking and OSRM road routing ----------
  function resetRoutingState() {
    if (routeDebounceTimerId !== null) {
      window.clearTimeout(routeDebounceTimerId);
      routeDebounceTimerId = null;
    }

    if (routeAbortController) {
      routeAbortController.abort();
      routeAbortController = null;
    }

    isRouting = false;
    pendingRouteRecalc = false;
    lastRoutedViewer = null;
    lastRoutedFriend = null;
    lastRouteAttemptAt = 0;
    lastRouteFailed = false;
  }

  function stopViewerGpsWatcher() {
    if (viewerGpsWatchId !== null) {
      navigator.geolocation.clearWatch(viewerGpsWatchId);
      viewerGpsWatchId = null;
    }

    viewerCoords = null;
    viewerGpsAvailable = false;
  }

  function startViewerGpsWatcher(token) {
    stopViewerGpsWatcher();

    if (!navigator.geolocation) {
      setRouteStatus(
        "No GPS",
        "Your browser does not support GPS. Showing friend's location without routing.",
        "error"
      );
      return;
    }

    setRouteStatus("GPS", "Requesting your GPS location to calculate the road route…");

    viewerGpsWatchId = navigator.geolocation.watchPosition(
      position => {
        if (currentMode !== "viewer" || token !== viewerSessionToken) {
          return;
        }

        const { latitude, longitude, accuracy } = position.coords || {};

        if (!isValidCoordinate(latitude, longitude)) {
          viewerGpsAvailable = false;
          setRouteStatus(
            "GPS error",
            "Received invalid coordinates from your device GPS. Routing paused.",
            "error"
          );
          return;
        }

        viewerCoords = { latitude, longitude, accuracy };
        viewerGpsAvailable = true;

        displayViewerLocation(
          latitude,
          longitude,
          Number.isFinite(accuracy) ? accuracy : null
        );

        scheduleRouteRecalculation(token);
      },
      error => {
        if (currentMode !== "viewer" || token !== viewerSessionToken) {
          return;
        }

        viewerGpsAvailable = false;
        const messages = {
          1: "Location permission denied. Allow GPS access to show the road route.",
          2: "Your current location is unavailable. Showing friend's marker only.",
          3: "Your GPS request timed out. Routing will resume once GPS responds."
        };

        setRouteStatus(
          "GPS unavailable",
          messages[error.code] || "Could not obtain your GPS location. Routing paused.",
          "error"
        );
      },
      {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 20000
      }
    );
  }

  function shouldRecalculateRoute(viewer, friend) {
    if (!lastRoutedViewer || !lastRoutedFriend) {
      return true;
    }

    const viewerMoved = distanceInMeters(
      viewer.latitude,
      viewer.longitude,
      lastRoutedViewer.latitude,
      lastRoutedViewer.longitude
    );
    const friendMoved = distanceInMeters(
      friend.latitude,
      friend.longitude,
      lastRoutedFriend.latitude,
      lastRoutedFriend.longitude
    );

    return viewerMoved >= ROUTE_RECALC_THRESHOLD_M || friendMoved >= ROUTE_RECALC_THRESHOLD_M;
  }

  function scheduleRouteRecalculation(token) {
    if (currentMode !== "viewer" || token !== viewerSessionToken) {
      return;
    }

    if (!viewerGpsAvailable || !viewerCoords || !isValidCoordinate(viewerCoords.latitude, viewerCoords.longitude)) {
      return;
    }

    if (!friendCoords || !isValidCoordinate(friendCoords.latitude, friendCoords.longitude)) {
      setRouteStatus("Waiting", "Your GPS is ready. Waiting for your friend's location…");
      return;
    }

    if (!shouldRecalculateRoute(viewerCoords, friendCoords)) {
      return;
    }

    if (isRouting) {
      pendingRouteRecalc = true;
      return;
    }

    const minWait = lastRouteFailed ? ROUTE_RETRY_COOLDOWN_MS : ROUTE_MIN_INTERVAL_MS;
    const elapsed = Date.now() - lastRouteAttemptAt;
    const delay = Math.max(ROUTE_DEBOUNCE_MS, minWait - elapsed);

    if (routeDebounceTimerId !== null) {
      window.clearTimeout(routeDebounceTimerId);
    }

    routeDebounceTimerId = window.setTimeout(() => {
      routeDebounceTimerId = null;
      calculateAndDrawRoute(token);
    }, delay);
  }

  function validateOsrmRouteResponse(data) {
    if (!data || typeof data !== "object") {
      throw new Error("Received an invalid response from the routing service.");
    }

    if (data.code === "NoRoute" || data.code === "NoSegment") {
      throw new Error("No drivable road route was found between both locations.");
    }

    if (data.code !== "Ok") {
      throw new Error(data.message || "Routing service could not calculate a route.");
    }

    const route = Array.isArray(data.routes) ? data.routes[0] : null;
    if (!route) {
      throw new Error("No route data was returned by the routing service.");
    }

    const geometry = route.geometry;
    if (
      !geometry ||
      geometry.type !== "LineString" ||
      !Array.isArray(geometry.coordinates) ||
      geometry.coordinates.length < 2
    ) {
      throw new Error("Received invalid GeoJSON route geometry.");
    }

    const allPointsValid = geometry.coordinates.every(
      pair =>
        Array.isArray(pair) &&
        pair.length >= 2 &&
        isValidCoordinate(pair[1], pair[0]) // GeoJSON order is [longitude, latitude]
    );

    if (!allPointsValid) {
      throw new Error("Route geometry contains invalid coordinates.");
    }

    if (
      !Number.isFinite(route.distance) ||
      route.distance < 0 ||
      !Number.isFinite(route.duration) ||
      route.duration < 0
    ) {
      throw new Error("Route response is missing valid distance or duration values.");
    }

    return route;
  }

  function renderRoadRoute(route) {
    if (!map) {
      return;
    }

    const feature = {
      type: "Feature",
      geometry: route.geometry,
      properties: {}
    };

    if (routeLayer) {
      map.removeLayer(routeLayer);
    }

    routeLayer = L.geoJSON(feature, {
      style: {
        color: "#2563eb",
        weight: 5,
        opacity: 0.85,
        lineJoin: "round",
        lineCap: "round"
      }
    }).addTo(map);

    fitRouteAndMarkers();
  }

  async function calculateAndDrawRoute(token) {
    if (currentMode !== "viewer" || token !== viewerSessionToken || isRouting) {
      return;
    }

    if (!viewerGpsAvailable || !viewerCoords || !friendCoords) {
      return;
    }

    const source = { latitude: viewerCoords.latitude, longitude: viewerCoords.longitude };
    const destination = { latitude: friendCoords.latitude, longitude: friendCoords.longitude };

    if (
      !isValidCoordinate(source.latitude, source.longitude) ||
      !isValidCoordinate(destination.latitude, destination.longitude)
    ) {
      setRouteStatus("Invalid coords", "Cannot route because one of the coordinates is invalid.", "error");
      return;
    }

    isRouting = true;
    lastRouteAttemptAt = Date.now();
    const controller = new AbortController();
    routeAbortController = controller;
    let didTimeout = false;

    const timeoutId = window.setTimeout(() => {
      didTimeout = true;
      controller.abort();
    }, ROUTE_TIMEOUT_MS);

    // Keep any previous route visible while calculating the new one.
    setRouteStatus(
      "Updating",
      routeLayer ? "Updating road route… (showing previous route)" : "Calculating road route…"
    );

    const requestUrl =
      `${OSRM_BASE_URL}${source.longitude},${source.latitude};${destination.longitude},${destination.latitude}` +
      "?overview=full&geometries=geojson&steps=true";

    try {
      const response = await fetch(requestUrl, { signal: controller.signal });

      if (currentMode !== "viewer" || token !== viewerSessionToken) {
        return;
      }

      if (!response.ok) {
        if (response.status === 429) {
          throw new Error("Routing rate limit reached. Please wait a moment and try again.");
        }
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          throw new Error("Routing service is temporarily unavailable.");
        }

        let apiMessage = "";
        try {
          const errorBody = await response.json();
          if (errorBody && typeof errorBody.message === "string") {
            apiMessage = errorBody.message;
          }
        } catch {
          // Ignore non-JSON error bodies.
        }

        throw new Error(apiMessage || `Routing service error (HTTP ${response.status}).`);
      }

      const data = await response.json();

      if (currentMode !== "viewer" || token !== viewerSessionToken) {
        return;
      }

      const route = validateOsrmRouteResponse(data);

      renderRoadRoute(route);
      lastRoutedViewer = source;
      lastRoutedFriend = destination;
      lastRouteFailed = false;

      elements.routeDistanceValue.textContent = formatDistanceKm(route.distance);
      elements.routeDurationValue.textContent = formatDuration(route.duration);
      setRouteStatus(
        "Route active",
        `Driving route updated at ${new Date().toLocaleTimeString()}.`,
        "active"
      );
    } catch (error) {
      if (currentMode !== "viewer" || token !== viewerSessionToken) {
        return;
      }

      if (error.name === "AbortError" && !didTimeout) {
        return;
      }

      lastRouteFailed = true;
      const reason = didTimeout
        ? "Routing request timed out. Keeping markers visible."
        : error instanceof TypeError
          ? "Network error while contacting the routing service. Keeping markers visible."
          : error.message;

      const suffix = routeLayer ? " Previous route remains shown." : "";
      setRouteStatus("Route error", `${reason}${suffix}`, "error");
    } finally {
      window.clearTimeout(timeoutId);

      if (routeAbortController === controller) {
        routeAbortController = null;
      }

      isRouting = false;

      if (pendingRouteRecalc && currentMode === "viewer" && token === viewerSessionToken) {
        pendingRouteRecalc = false;
        scheduleRouteRecalculation(token);
      }
    }
  }

  // ---------- 14. View another person's shared location ----------
  function scheduleNextPoll(token) {
    if (viewerPollTimerId !== null) {
      window.clearTimeout(viewerPollTimerId);
    }

    viewerPollTimerId = window.setTimeout(() => {
      viewerPollTimerId = null;
      pollViewerLocation(token);
    }, VIEWER_POLL_INTERVAL_MS);
  }

  function applySessionUpdate(session, token) {
    if (session.latitude === null || session.longitude === null) {
      return;
    }

    if (!isValidCoordinate(session.latitude, session.longitude)) {
      showStatus(elements.viewerStatus, "Received invalid coordinates from the sharing session.");
      return;
    }

    const isNewUpdate =
      session.updated_at !== lastRenderedUpdatedAt ||
      session.latitude !== lastRenderedLat ||
      session.longitude !== lastRenderedLng;

    friendCoords = {
      latitude: session.latitude,
      longitude: session.longitude
    };

    if (isNewUpdate) {
      displayLocation(session.latitude, session.longitude, session.updated_at, {
        accuracy: session.accuracy_m,
        isOwnLocation: false,
        label: session.label || null,
        skipAutoCenter: hasFittedRouteBounds
      });
    }

    const accuracyNote = Number.isFinite(session.accuracy_m)
      ? ` (accuracy ~${Math.round(session.accuracy_m)} m)`
      : "";
    showStatus(elements.viewerStatus, `Receiving location updates${accuracyNote}.`);

    scheduleRouteRecalculation(token);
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

      applySessionUpdate(latestSession, token);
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

      friendCoords = null;
      resetRoutingState();
      resetRoutePanel();

      elements.viewCodeInput.disabled = true;
      elements.disconnectButton.classList.remove("hidden");
      elements.routeInfoCard.classList.remove("hidden");
      elements.mapLegend.classList.remove("hidden");
      showStatus(elements.viewerStatus, "Connected. Waiting for the first GPS update…");

      startViewerGpsWatcher(token);
      applySessionUpdate(session, token);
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

  // ---------- 15. Stop viewing ----------
  function stopViewing(message) {
    viewerSessionToken += 1;

    if (viewerPollTimerId !== null) {
      window.clearTimeout(viewerPollTimerId);
      viewerPollTimerId = null;
    }

    stopViewerGpsWatcher();
    resetRoutingState();
    friendCoords = null;

    activeShareCode = null;
    currentMode = null;

    elements.connectButton.disabled = false;
    elements.viewCodeInput.disabled = false;
    elements.disconnectButton.classList.add("hidden");
    elements.routeInfoCard.classList.add("hidden");
    elements.mapLegend.classList.add("hidden");

    resetRoutePanel();
    clearDisplayedMovement();
    showStatus(elements.viewerStatus, message);
  }

  elements.disconnectButton.addEventListener("click", () => {
    stopViewing("You have stopped viewing this location.");
  });

  // Clean up viewer GPS and pending route fetches when leaving the page.
  window.addEventListener("pagehide", () => {
    if (currentMode === "viewer") {
      stopViewerGpsWatcher();
      resetRoutingState();
    }
  });

  // Warn before accidentally closing/reloading while actively sharing.
  window.addEventListener("beforeunload", event => {
    if (currentMode === "sender") {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  // ---------- 16. Initial setup message ----------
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
