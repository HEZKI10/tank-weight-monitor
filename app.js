/* ==========================================================================
   TankScale — Real-Time 4-Tank Weight Monitor (MQTT over WSS + ECDSA P-256)
   Cryptographically verifies updates from Raspberry Pi Node-RED so nobody
   can push fake tank weights, even on a public broker or public GitHub Pages.
   ========================================================================== */

(() => {
  "use strict";

  const STORAGE_KEY = "tankscale_config_v2";
  const THEME_KEY = "tankscale_theme_v1";
  const MAX_HISTORY_POINTS = 24;

  const DEFAULT_CONFIG = {
    mode: "demo", // "demo" | "live"
    brokerUrl: "wss://broker.emqx.io:8084/mqtt",
    topicPrefix: "pi/tanks",
    // Paste your Raspberry Pi ECDSA P-256 Public Key (Base64 SPKI) here to lock
    // the deployed GitHub Pages site so ONLY your Raspberry Pi can update it:
    publicKey: "",
    username: "",
    password: "",
    tanks: [
      { id: 1, name: "מיכל 1 — ראשי", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
      { id: 2, name: "מיכל 2 — עתודה", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
      { id: 3, name: "מיכל 3 — תערובת", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
      { id: 4, name: "מיכל 4 — אספקה", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
    ],
  };

  // Runtime state
  let config = loadConfig();
  let mqttClient = null;
  let demoInterval = null;
  let lastGlobalTimestamp = null;
  let importedVerifyKey = null;
  let lastVerifiedSeq = -1;
  let lastVerifiedTsMs = 0;
  let rejectedPacketCount = 0;

  const tankStates = config.tanks.map((t, idx) => {
    const initialDemoWeights = [742.5, 518.0, 886.4, 154.2];
    const startWeight = config.mode === "demo" ? initialDemoWeights[idx] : 0;
    return {
      id: t.id,
      weight: startWeight,
      prevWeight: startWeight,
      delta: 0,
      history: config.mode === "demo" ? generateInitialHistory(startWeight, t.capacity) : [],
      updatedAt: config.mode === "demo" ? new Date() : null,
      receivedLive: false,
    };
  });

  // DOM References
  const el = {
    pageTitle: document.getElementById("pageTitle"),
    pageSubtitle: document.getElementById("pageSubtitle"),
    tanksGrid: document.getElementById("tanksGrid"),
    securityBadge: document.getElementById("securityBadge"),
    securityLabel: document.getElementById("securityLabel"),
    connectionStatus: document.getElementById("connectionStatus"),
    connectionLabel: document.getElementById("connectionLabel"),
    btnModeDemo: document.getElementById("btnModeDemo"),
    btnModeLive: document.getElementById("btnModeLive"),
    btnOpenSettings: document.getElementById("btnOpenSettings"),
    btnBannerSettings: document.getElementById("btnBannerSettings"),
    btnCloseSettings: document.getElementById("btnCloseSettings"),
    btnCancelSettings: document.getElementById("btnCancelSettings"),
    btnResetDefaults: document.getElementById("btnResetDefaults"),
    btnToggleTheme: document.getElementById("btnToggleTheme"),
    btnCopyFlow: document.getElementById("btnCopyFlow"),
    btnCopyPayload: document.getElementById("btnCopyPayload"),
    btnShareLink: document.getElementById("btnShareLink"),
    btnSendTestMqtt: document.getElementById("btnSendTestMqtt"),
    noticeBanner: document.getElementById("noticeBanner"),
    noticeText: document.getElementById("noticeText"),
    totalWeight: document.getElementById("totalWeight"),
    totalUnit: document.getElementById("totalUnit"),
    avgFill: document.getElementById("avgFill"),
    totalCapacityLabel: document.getElementById("totalCapacityLabel"),
    systemAlertSummary: document.getElementById("systemAlertSummary"),
    lastGlobalUpdate: document.getElementById("lastGlobalUpdate"),
    specBrokerUrl: document.getElementById("specBrokerUrl"),
    specNodeRedBroker: document.getElementById("specNodeRedBroker"),
    specCombinedTopic: document.getElementById("specCombinedTopic"),
    specSecurityMode: document.getElementById("specSecurityMode"),
    payloadExample: document.getElementById("payloadExample"),
    settingsModal: document.getElementById("settingsModal"),
    settingsForm: document.getElementById("settingsForm"),
    inputPublicKey: document.getElementById("inputPublicKey"),
    inputBrokerUrl: document.getElementById("inputBrokerUrl"),
    inputTopicPrefix: document.getElementById("inputTopicPrefix"),
    inputUsername: document.getElementById("inputUsername"),
    inputPassword: document.getElementById("inputPassword"),
    tankSettingsList: document.getElementById("tankSettingsList"),
    toast: document.getElementById("toast"),
  };

  /* ------------------------------------------------------------------------
     Config & Persistence (localStorage + URL Query Parameters)
     ------------------------------------------------------------------------ */
  function loadConfig() {
    let saved = {};
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch {
      saved = {};
    }

    const merged = {
      ...DEFAULT_CONFIG,
      ...saved,
      tanks: DEFAULT_CONFIG.tanks.map((def, i) => ({
        ...def,
        ...(Array.isArray(saved.tanks) && saved.tanks[i] ? saved.tanks[i] : {}),
        id: i + 1,
      })),
    };

    // URL query parameter overrides (?broker=wss://...&prefix=my/tanks&pub=...&mode=live)
    const params = new URLSearchParams(window.location.search);
    if (params.get("broker")) merged.brokerUrl = params.get("broker").trim();
    if (params.get("prefix")) merged.topicPrefix = sanitizePrefix(params.get("prefix"));
    if (params.get("pub")) merged.publicKey = sanitizePublicKey(params.get("pub"));
    if (params.get("mode") === "live" || params.get("mode") === "demo") {
      merged.mode = params.get("mode");
    }
    return merged;
  }

  function saveConfig() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      // Ignore storage quota / private mode issues
    }
  }

  function sanitizePrefix(prefix) {
    return (prefix || "pi/tanks").trim().replace(/^\/+|\/+$/g, "") || "pi/tanks";
  }

  function sanitizePublicKey(keyStr) {
    if (!keyStr) return "";
    return String(keyStr)
      .replace(/-----BEGIN PUBLIC KEY-----/g, "")
      .replace(/-----END PUBLIC KEY-----/g, "")
      .replace(/\s+/g, "")
      .trim();
  }

  function generateInitialHistory(current, capacity) {
    const pts = [];
    let val = current;
    for (let i = 0; i < 14; i++) {
      pts.unshift(Number(val.toFixed(1)));
      val = clamp(val + (Math.random() - 0.5) * (capacity * 0.025), 0, capacity);
    }
    return pts;
  }

  /* ------------------------------------------------------------------------
     ECDSA P-256 Cryptographic Verification (Web Crypto API)
     ------------------------------------------------------------------------ */
  async function loadVerifyKey(base64Spki) {
    importedVerifyKey = null;
    lastVerifiedSeq = -1;
    lastVerifiedTsMs = 0;
    rejectedPacketCount = 0;

    const clean = sanitizePublicKey(base64Spki);
    if (!clean) {
      updateSecurityBadge();
      updateIntegrationSpecs();
      return false;
    }

    if (!window.crypto || !window.crypto.subtle) {
      setSecurityBadge("rejected", "דרוש HTTPS לאימות");
      return false;
    }

    try {
      const derBytes = base64ToUint8Array(clean);
      importedVerifyKey = await window.crypto.subtle.importKey(
        "spki",
        derBytes,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      );
      updateSecurityBadge();
      updateIntegrationSpecs();
      return true;
    } catch (err) {
      console.error("[TankScale] Invalid ECDSA public key:", err);
      importedVerifyKey = null;
      setSecurityBadge("rejected", "מפתח ציבורי לא תקין");
      updateIntegrationSpecs();
      return false;
    }
  }

  async function verifySignedEnvelope(rawEnvelope) {
    if (!importedVerifyKey) {
      return { ok: false, reason: "missing_public_key" };
    }
    if (
      !rawEnvelope ||
      typeof rawEnvelope.data !== "string" ||
      typeof rawEnvelope.sig !== "string"
    ) {
      return { ok: false, reason: "unsigned_or_malformed" };
    }

    try {
      const sigBytes = base64ToUint8Array(rawEnvelope.sig);
      const dataBytes = new TextEncoder().encode(rawEnvelope.data);
      const isValid = await window.crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        importedVerifyKey,
        sigBytes,
        dataBytes
      );
      if (!isValid) {
        return { ok: false, reason: "bad_signature" };
      }

      const payload = JSON.parse(rawEnvelope.data);

      // Replay protection: ignore packets strictly older than last verified packet
      const seqNum = typeof payload.seq === "number" ? payload.seq : null;
      const tsMs = payload.timestamp ? Date.parse(payload.timestamp) : NaN;

      if (Number.isFinite(tsMs) && lastVerifiedTsMs > 0) {
        if (tsMs < lastVerifiedTsMs - 2000) {
          return { ok: false, reason: "stale_replay" };
        }
        if (tsMs === lastVerifiedTsMs && seqNum !== null && seqNum <= lastVerifiedSeq) {
          return { ok: false, reason: "duplicate_seq" };
        }
      } else if (seqNum !== null && lastVerifiedSeq >= 0 && seqNum < lastVerifiedSeq) {
        return { ok: false, reason: "stale_seq" };
      }

      if (Number.isFinite(tsMs)) lastVerifiedTsMs = tsMs;
      if (seqNum !== null) lastVerifiedSeq = seqNum;

      return { ok: true, payload };
    } catch {
      return { ok: false, reason: "verify_exception" };
    }
  }

  function base64ToUint8Array(b64) {
    const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(normalized);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function setSecurityBadge(state, label) {
    if (!el.securityBadge || !el.securityLabel) return;
    el.securityBadge.dataset.sec = state;
    el.securityLabel.textContent = label;
  }

  function updateSecurityBadge() {
    if (config.mode === "demo") {
      if (importedVerifyKey) {
        setSecurityBadge("verified", "ECDSA מוגדר (הדגמה)");
      } else {
        setSecurityBadge("demo", "ECDSA מוכן");
      }
      return;
    }

    if (config.publicKey && !importedVerifyKey) {
      setSecurityBadge("rejected", "מפתח ציבורי לא תקין");
      return;
    }

    if (importedVerifyKey) {
      const label =
        rejectedPacketCount > 0
          ? `מאומת ECDSA (${rejectedPacketCount} נדחו)`
          : "מאומת ECDSA P-256";
      setSecurityBadge("verified", label);
    } else {
      setSecurityBadge("unverified", "ללא חתימה (לא מוגן)");
    }
  }

  /* ------------------------------------------------------------------------
     Theme Handling
     ------------------------------------------------------------------------ */
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") {
      document.documentElement.setAttribute("data-theme", saved);
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    const next = current === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // ignore
    }
  }

  /* ------------------------------------------------------------------------
     Rendering Tanks & Summary
     ------------------------------------------------------------------------ */
  function createTankCards() {
    el.tanksGrid.innerHTML = "";
    config.tanks.forEach((tank, idx) => {
      const clipId = `tank-clip-${tank.id}`;
      const card = document.createElement("article");
      card.className = "tank-card";
      card.id = `tankCard-${tank.id}`;
      card.dataset.level = "ok";

      card.innerHTML = `
        <div class="tank-card-head">
          <div class="tank-title-wrap">
            <span class="tank-id-tag">TANK 0${tank.id}</span>
            <h2 class="tank-name" id="tankName-${tank.id}">${escapeHtml(tank.name)}</h2>
          </div>
          <span class="tank-badge" id="tankBadge-${tank.id}">תקין</span>
        </div>

        <div class="tank-visual-wrap">
          <svg class="tank-svg" viewBox="0 0 150 185" aria-hidden="true">
            <defs>
              <clipPath id="${clipId}">
                <rect x="26" y="16" width="98" height="152" rx="22" />
              </clipPath>
            </defs>

            <rect x="26" y="16" width="98" height="152" rx="22"
                  fill="var(--tank-shell-bg)"
                  stroke="var(--tank-shell-stroke)"
                  stroke-width="2.2" />

            <rect x="61" y="6" width="28" height="11" rx="4"
                  fill="var(--tank-shell-stroke)" />
            <path d="M40 168 L36 179 M110 168 L114 179"
                  stroke="var(--tank-shell-stroke)" stroke-width="4" stroke-linecap="round" />

            <g clip-path="url(#${clipId})">
              <g class="tank-fill-group" id="tankFillGroup-${tank.id}" style="transform: translateY(152px)">
                <path class="tank-liquid-color tank-wave"
                      d="M 0 16 Q 20 8 40 16 T 80 16 T 120 16 T 160 16 T 200 16 T 240 16 L 240 190 L 0 190 Z"
                      opacity="0.88" />
                <rect x="20" y="20" width="110" height="165" class="tank-liquid-color" opacity="0.96" />
              </g>
            </g>

            <g stroke="var(--tank-tick)" stroke-width="1.3" opacity="0.75">
              <line x1="130" y1="30" x2="138" y2="30" />
              <line x1="130" y1="64" x2="136" y2="64" />
              <line x1="130" y1="98" x2="138" y2="98" />
              <line x1="130" y1="132" x2="136" y2="132" />
              <line x1="130" y1="162" x2="138" y2="162" />
            </g>

            <rect x="35" y="26" width="8" height="130" rx="4" fill="#ffffff" opacity="0.24" />

            <rect x="46" y="79" width="58" height="26" rx="13" fill="var(--bg-surface)" fill-opacity="0.9" stroke="var(--border-hairline)" />
            <text x="75" y="97" text-anchor="middle" class="tank-pct-overlay" id="tankPctText-${tank.id}">0%</text>
          </svg>
        </div>

        <div class="tank-readout">
          <div class="tank-weight-line">
            <span class="tank-weight-value mono" id="tankWeight-${tank.id}">0.0</span>
            <span class="tank-weight-unit" id="tankUnit-${tank.id}">${escapeHtml(tank.unit)}</span>
          </div>
          <div class="tank-capacity-row">
            <span id="tankCapText-${tank.id}">קיבולת ${formatNumber(tank.capacity, 0)} ${escapeHtml(tank.unit)}</span>
            <span class="tank-delta" id="tankDelta-${tank.id}">0.0</span>
          </div>
        </div>

        <div class="tank-sparkline-wrap" title="מגמת משקל אחרונה">
          <svg class="tank-sparkline" viewBox="0 0 220 32" preserveAspectRatio="none">
            <path class="tank-sparkline-path" id="tankSpark-${tank.id}" d="" />
          </svg>
        </div>

        <div class="tank-card-foot">
          <span id="tankUpdated-${tank.id}">ממתין לנתונים...</span>
          <span class="tank-topic-chip" dir="ltr" id="tankTopic-${tank.id}">${escapeHtml(config.topicPrefix)}/weights</span>
        </div>
      `;

      el.tanksGrid.appendChild(card);
      updateTankCard(idx, false);
    });
  }

  function updateTankCard(idx, flash = true) {
    const cfg = config.tanks[idx];
    const st = tankStates[idx];
    const id = cfg.id;
    const card = document.getElementById(`tankCard-${id}`);
    if (!card) return;

    const pct = cfg.capacity > 0 ? clamp((st.weight / cfg.capacity) * 100, 0, 100) : 0;
    const levelState = getLevelState(pct, cfg.lowPct, cfg.highPct);

    card.dataset.level = levelState.key;

    document.getElementById(`tankName-${id}`).textContent = cfg.name;
    document.getElementById(`tankBadge-${id}`).textContent = levelState.label;
    document.getElementById(`tankWeight-${id}`).textContent = formatNumber(st.weight, 1);
    document.getElementById(`tankUnit-${id}`).textContent = cfg.unit;
    document.getElementById(`tankCapText-${id}`).textContent = `קיבולת ${formatNumber(cfg.capacity, 0)} ${cfg.unit}`;
    document.getElementById(`tankPctText-${id}`).textContent = `${Math.round(pct)}%`;
    document.getElementById(`tankTopic-${id}`).textContent = importedVerifyKey
      ? `${config.topicPrefix}/weights`
      : `${config.topicPrefix}/${id}`;

    const translateY = 152 - (pct / 100) * 150;
    const fillGroup = document.getElementById(`tankFillGroup-${id}`);
    fillGroup.style.transform = `translateY(${translateY.toFixed(1)}px)`;

    const deltaEl = document.getElementById(`tankDelta-${id}`);
    const roundedDelta = Number(st.delta.toFixed(1));
    deltaEl.classList.remove("is-up", "is-down");
    if (roundedDelta > 0) {
      deltaEl.textContent = `+${roundedDelta.toFixed(1)}`;
      deltaEl.classList.add("is-up");
    } else if (roundedDelta < 0) {
      deltaEl.textContent = `${roundedDelta.toFixed(1)}`;
      deltaEl.classList.add("is-down");
    } else {
      deltaEl.textContent = "יציב";
    }

    document.getElementById(`tankSpark-${id}`).setAttribute("d", buildSparklinePath(st.history, cfg.capacity));

    const updEl = document.getElementById(`tankUpdated-${id}`);
    if (st.updatedAt) {
      updEl.textContent = `עודכן ${formatClock(st.updatedAt)}`;
    } else {
      updEl.textContent = config.mode === "live" ? "ממתין לשידור מאומת..." : "מוכן";
    }

    if (flash) {
      card.classList.add("just-updated");
      setTimeout(() => card.classList.remove("just-updated"), 550);
    }
  }

  function updateSummary() {
    let totalW = 0;
    let totalCap = 0;
    let critCount = 0;
    let warnCount = 0;

    config.tanks.forEach((cfg, idx) => {
      const st = tankStates[idx];
      totalW += st.weight;
      totalCap += cfg.capacity;
      const pct = cfg.capacity > 0 ? clamp((st.weight / cfg.capacity) * 100, 0, 100) : 0;
      const state = getLevelState(pct, cfg.lowPct, cfg.highPct);
      if (state.key === "crit") critCount++;
      else if (state.key === "warn") warnCount++;
    });

    const avgPct = totalCap > 0 ? (totalW / totalCap) * 100 : 0;
    el.totalWeight.textContent = formatNumber(totalW, 1);
    el.totalUnit.textContent = config.tanks[0].unit;
    el.avgFill.textContent = `${avgPct.toFixed(1)}%`;
    el.totalCapacityLabel.textContent = `מתוך ${formatNumber(totalCap, 0)} ${config.tanks[0].unit}`;

    el.systemAlertSummary.classList.remove("has-warn", "has-crit");
    if (critCount > 0) {
      el.systemAlertSummary.textContent =
        critCount === 1 ? "מיכל 1 ברמת התראה" : `${critCount} מיכלים ברמת התראה`;
      el.systemAlertSummary.classList.add("has-crit");
    } else if (warnCount > 0) {
      el.systemAlertSummary.textContent =
        warnCount === 1 ? "מיכל 1 למעקב" : `${warnCount} מיכלים למעקב`;
      el.systemAlertSummary.classList.add("has-warn");
    } else {
      el.systemAlertSummary.textContent = "כל 4 המיכלים תקינים";
    }

    if (lastGlobalTimestamp) {
      el.lastGlobalUpdate.textContent = formatClock(lastGlobalTimestamp);
    }
  }

  function updateIntegrationSpecs() {
    const prefix = config.topicPrefix;
    el.specBrokerUrl.textContent = config.brokerUrl;

    try {
      const u = new URL(config.brokerUrl);
      el.specNodeRedBroker.textContent = `mqtts://${u.hostname}:8883`;
    } catch {
      el.specNodeRedBroker.textContent = "mqtts://broker.emqx.io:8883";
    }

    el.specCombinedTopic.textContent = `${prefix}/weights`;

    if (el.specSecurityMode) {
      if (importedVerifyKey) {
        el.specSecurityMode.textContent = "ECDSA P-256 פעיל (חוסם נתונים לא חתומים)";
      } else if (config.publicKey) {
        el.specSecurityMode.textContent = "שגיאה: מפתח ציבורי לא תקין";
      } else {
        el.specSecurityMode.textContent = "ECDSA P-256 (ממתין להדבקת מפתח ציבורי)";
      }
    }
  }

  function getLevelState(pct, lowPct, highPct) {
    if (pct <= lowPct) return { key: "crit", label: "מפלס נמוך" };
    if (pct >= highPct) return { key: "crit", label: "כמעט מלא" };
    if (pct <= lowPct + 15) return { key: "warn", label: "למעקב" };
    return { key: "ok", label: "תקין" };
  }

  function buildSparklinePath(points, capacity) {
    if (!points || points.length < 2) {
      return "M 0 16 L 220 16";
    }
    const width = 220;
    const height = 28;
    const padY = 2;
    const maxVal = Math.max(capacity, ...points, 1);
    const minVal = 0;

    return points
      .map((val, i) => {
        const x = (i / (points.length - 1)) * width;
        const norm = (val - minVal) / (maxVal - minVal);
        const y = height - norm * (height - padY * 2) - padY;
        return `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(" ");
  }

  /* ------------------------------------------------------------------------
     Applying Incoming Measurements (Updates ALL fields from Node-RED)
     ------------------------------------------------------------------------ */
  function applyFullPayload(payload) {
    if (!payload || typeof payload !== "object") return;

    // Optional page-level title & subtitle controlled from Node-RED
    if (typeof payload.siteTitle === "string" && payload.siteTitle.trim() && el.pageTitle) {
      el.pageTitle.textContent = payload.siteTitle.trim();
      document.title = `${payload.siteTitle.trim()} | TankScale`;
    }
    if (typeof payload.siteSubtitle === "string" && payload.siteSubtitle.trim() && el.pageSubtitle) {
      el.pageSubtitle.textContent = payload.siteSubtitle.trim();
    }

    const ts = payload.timestamp || null;
    if (Array.isArray(payload.tanks)) {
      payload.tanks.forEach((item, i) => {
        const idx = typeof item.id === "number" ? item.id - 1 : i;
        if (item && typeof item.weight !== "undefined") {
          applyTankReading(idx, item.weight, {
            capacity: item.capacity,
            name: item.name,
            unit: item.unit,
            lowPct: item.lowPct,
            highPct: item.highPct,
            timestamp: ts,
          });
        }
      });
      return;
    }

    [1, 2, 3, 4].forEach((n, idx) => {
      const val = payload[`tank${n}`] ?? payload[String(n)];
      if (typeof val === "number" || typeof val === "string") {
        applyTankReading(idx, val, { timestamp: ts });
      }
    });
  }

  function applyTankReading(tankIndex, newWeight, meta = {}) {
    if (tankIndex < 0 || tankIndex >= tankStates.length) return;
    const weightNum = Number(newWeight);
    if (!Number.isFinite(weightNum) || weightNum < 0) return;

    const cfg = config.tanks[tankIndex];
    const st = tankStates[tankIndex];

    if (typeof meta.capacity === "number" && meta.capacity > 0) cfg.capacity = meta.capacity;
    if (typeof meta.name === "string" && meta.name.trim()) cfg.name = meta.name.trim();
    if (typeof meta.unit === "string" && meta.unit.trim()) cfg.unit = meta.unit.trim();
    if (typeof meta.lowPct === "number" && meta.lowPct >= 0 && meta.lowPct < 100) cfg.lowPct = meta.lowPct;
    if (typeof meta.highPct === "number" && meta.highPct > 0 && meta.highPct <= 100) cfg.highPct = meta.highPct;

    st.prevWeight = st.weight;
    st.weight = weightNum;
    st.delta = st.history.length > 0 ? weightNum - st.prevWeight : 0;
    st.history.push(Number(weightNum.toFixed(1)));
    if (st.history.length > MAX_HISTORY_POINTS) st.history.shift();
    st.updatedAt = meta.timestamp ? new Date(meta.timestamp) : new Date();
    st.receivedLive = true;

    lastGlobalTimestamp = st.updatedAt;
    updateTankCard(tankIndex, true);
    updateSummary();
  }

  /* ------------------------------------------------------------------------
     Mode Switching: Demo Simulation vs Live MQTT over WSS
     ------------------------------------------------------------------------ */
  function setMode(mode) {
    config.mode = mode;
    saveConfig();

    el.btnModeDemo.classList.toggle("is-active", mode === "demo");
    el.btnModeLive.classList.toggle("is-active", mode === "live");

    if (mode === "demo") {
      disconnectMqtt();
      startDemoMode();
    } else {
      stopDemoMode();
      connectMqtt();
    }
    updateSecurityBadge();
  }

  function startDemoMode() {
    setConnectionBadge("demo", "מצב הדגמה פעיל");
    hideNotice();

    const fallbackWeights = [742.5, 518.0, 886.4, 154.2];
    tankStates.forEach((st, idx) => {
      if (st.history.length === 0) {
        st.weight = fallbackWeights[idx];
        st.prevWeight = fallbackWeights[idx];
        st.history = generateInitialHistory(fallbackWeights[idx], config.tanks[idx].capacity);
        st.updatedAt = new Date();
        updateTankCard(idx, false);
      }
    });
    lastGlobalTimestamp = new Date();
    updateSummary();

    stopDemoMode();
    demoInterval = setInterval(() => {
      const idx = Math.floor(Math.random() * 4);
      const cfg = config.tanks[idx];
      const st = tankStates[idx];
      const drift = (Math.random() - 0.48) * (cfg.capacity * 0.018);
      const nextWeight = clamp(Number((st.weight + drift).toFixed(1)), 15, cfg.capacity * 0.98);
      applyTankReading(idx, nextWeight);
    }, 2800);
  }

  function stopDemoMode() {
    if (demoInterval) {
      clearInterval(demoInterval);
      demoInterval = null;
    }
  }

  /* ------------------------------------------------------------------------
     MQTT over WebSockets (WSS) Client
     ------------------------------------------------------------------------ */
  function connectMqtt() {
    disconnectMqtt();

    if (typeof window.mqtt === "undefined") {
      setConnectionBadge("error", "ספריית MQTT לא נטענה");
      showNotice(
        "לא ניתן לטעון את ספריית mqtt.js (ייתכן שאין חיבור לאינטרנט). בדקו את החיבור ורעננו את הדף.",
        false
      );
      return;
    }

    if (config.publicKey && !importedVerifyKey) {
      setConnectionBadge("error", "מפתח ציבורי לא תקין");
      showNotice(
        "המפתח הציבורי שהוזן אינו תקין. תקנו אותו בהגדרות כדי לאמת את ההודעות מה-Raspberry Pi.",
        false
      );
      return;
    }

    setConnectionBadge("connecting", "מתחבר ל-MQTT...");
    showNotice(`מתחבר אל ${config.brokerUrl} ומאזין ל-Topic: ${config.topicPrefix}/weights`, false);

    const options = {
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 4000,
      clientId: `tankscale_web_${Math.random().toString(16).slice(2, 10)}`,
    };

    if (config.username) options.username = config.username;
    if (config.password) options.password = config.password;

    try {
      mqttClient = window.mqtt.connect(config.brokerUrl, options);
    } catch (err) {
      setConnectionBadge("error", "כתובת Broker לא תקינה");
      showNotice(`שגיאה בחיבור ל-Broker: ${err.message}`, false);
      return;
    }

    mqttClient.on("connect", () => {
      setConnectionBadge("connected", "מחובר לשידור חי (MQTT)");
      const combinedTopic = `${config.topicPrefix}/weights`;
      // When ECDSA public key is set, ONLY subscribe to signed combined topic
      const topics = importedVerifyKey
        ? [combinedTopic]
        : [combinedTopic, ...[1, 2, 3, 4].map((n) => `${config.topicPrefix}/${n}`)];

      mqttClient.subscribe(topics, { qos: 1 }, (err) => {
        if (err) {
          showNotice(`החיבור הצליח אך ההרשמה ל-Topic נכשלה: ${err.message}`, false);
        } else if (importedVerifyKey) {
          showNotice(
            `מחובר ומאובטח (ECDSA P-256) · מאזין רק לעדכונים חתומים מה-Raspberry Pi ב-${combinedTopic}.`,
            false
          );
        } else {
          showNotice(
            `מחובר אל ${config.brokerUrl} ללא מפתח ציבורי (לא מוגן מפני נתונים שקריים). להפעלת הגנה מלאה, הדביקו בהגדרות את המפתח הציבורי מ-Node-RED.`,
            true
          );
        }
      });
    });

    mqttClient.on("message", (topic, payloadBuf) => {
      handleMqttMessage(topic, payloadBuf.toString("utf-8"));
    });

    mqttClient.on("reconnect", () => {
      setConnectionBadge("connecting", "מתחבר מחדש...");
    });

    mqttClient.on("error", (err) => {
      setConnectionBadge("error", "שגיאת חיבור MQTT");
      showNotice(`שגיאת MQTT: ${err.message || "לא ניתן להתחבר לשרת"}`, false);
    });

    mqttClient.on("offline", () => {
      if (config.mode === "live") {
        setConnectionBadge("disconnected", "מנותק מהשרת");
      }
    });
  }

  function disconnectMqtt() {
    if (mqttClient) {
      try {
        mqttClient.end(true);
      } catch {
        // ignore
      }
      mqttClient = null;
    }
  }

  async function handleMqttMessage(topic, rawText) {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    const combinedTopic = `${config.topicPrefix}/weights`;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }

    // STRICT SECURITY MODE: When ECDSA public key is configured, reject ALL
    // unsigned, unverified, forged, or replayed packets immediately!
    if (importedVerifyKey) {
      if (topic !== combinedTopic || !parsed || typeof parsed !== "object") {
        rejectedPacketCount++;
        updateSecurityBadge();
        console.warn("[TankScale Security] Rejected non-envelope MQTT message on", topic);
        return;
      }

      const result = await verifySignedEnvelope(parsed);
      if (!result.ok) {
        rejectedPacketCount++;
        updateSecurityBadge();
        console.warn("[TankScale Security] Rejected invalid/forged packet:", result.reason);
        return;
      }

      applyFullPayload(result.payload);
      return;
    }

    // Unsecured fallback (only when no public key is set yet during initial testing)
    if (topic === combinedTopic && parsed && typeof parsed === "object") {
      if (typeof parsed.data === "string" && typeof parsed.sig === "string") {
        try {
          applyFullPayload(JSON.parse(parsed.data));
        } catch {
          // ignore malformed
        }
      } else {
        applyFullPayload(parsed);
      }
      return;
    }

    const match = topic.match(/\/([1-4])$/);
    if (match) {
      const idx = Number(match[1]) - 1;
      if (parsed && typeof parsed === "object" && typeof parsed.weight !== "undefined") {
        applyTankReading(idx, parsed.weight, {
          capacity: parsed.capacity,
          name: parsed.name,
          unit: parsed.unit,
          lowPct: parsed.lowPct,
          highPct: parsed.highPct,
          timestamp: parsed.timestamp,
        });
      } else {
        applyTankReading(idx, Number(trimmed));
      }
    }
  }

  function publishTestMqttPacket() {
    if (importedVerifyKey) {
      showToast("האתר נעול בחתימת ECDSA — רק ה-Raspberry Pi יכול לשדר נתונים");
      return;
    }
    if (!mqttClient || !mqttClient.connected) {
      showToast("יש להתחבר קודם ל-MQTT כדי לשלוח קריאת בדיקה");
      return;
    }

    const payload = {
      tanks: config.tanks.map((t) => ({
        id: t.id,
        name: t.name,
        weight: Number((Math.random() * t.capacity * 0.85 + t.capacity * 0.08).toFixed(1)),
        capacity: t.capacity,
        unit: t.unit,
        lowPct: t.lowPct,
        highPct: t.highPct,
      })),
      timestamp: new Date().toISOString(),
    };

    const topic = `${config.topicPrefix}/weights`;
    mqttClient.publish(topic, JSON.stringify(payload), { qos: 1, retain: true }, (err) => {
      if (err) {
        showToast(`שגיאה בשליחת בדיקה: ${err.message}`);
      } else {
        showToast(`נשלחה קריאת בדיקה אל ${topic}`);
      }
    });
  }

  /* ------------------------------------------------------------------------
     UI Status & Modal
     ------------------------------------------------------------------------ */
  function setConnectionBadge(state, label) {
    el.connectionStatus.dataset.state = state;
    el.connectionLabel.textContent = label;
  }

  function showNotice(text, allowTestPublish) {
    el.noticeText.textContent = text;
    el.btnSendTestMqtt.hidden = !allowTestPublish || Boolean(importedVerifyKey);
    el.noticeBanner.hidden = false;
  }

  function hideNotice() {
    el.noticeBanner.hidden = true;
  }

  function openSettingsModal() {
    el.inputPublicKey.value = config.publicKey;
    el.inputBrokerUrl.value = config.brokerUrl;
    el.inputTopicPrefix.value = config.topicPrefix;
    el.inputUsername.value = config.username;
    el.inputPassword.value = config.password;

    el.tankSettingsList.innerHTML = "";
    config.tanks.forEach((tank) => {
      const row = document.createElement("div");
      row.className = "tank-setting-row";
      row.innerHTML = `
        <input type="text" data-tank-name="${tank.id}" value="${escapeAttr(tank.name)}" aria-label="שם מיכל ${tank.id}" placeholder="שם מיכל" required />
        <input type="number" data-tank-cap="${tank.id}" value="${tank.capacity}" min="1" step="any" aria-label="קיבולת מיכל ${tank.id}" placeholder="קיבולת" required />
        <input type="text" data-tank-unit="${tank.id}" value="${escapeAttr(tank.unit)}" aria-label="יחידת מידה מיכל ${tank.id}" placeholder="ק״ג" required />
      `;
      el.tankSettingsList.appendChild(row);
    });

    el.settingsModal.hidden = false;
    el.inputPublicKey.focus();
  }

  function closeSettingsModal() {
    el.settingsModal.hidden = true;
  }

  async function handleSettingsSave(evt) {
    evt.preventDefault();
    config.publicKey = sanitizePublicKey(el.inputPublicKey.value);
    config.brokerUrl = el.inputBrokerUrl.value.trim() || DEFAULT_CONFIG.brokerUrl;
    config.topicPrefix = sanitizePrefix(el.inputTopicPrefix.value);
    config.username = el.inputUsername.value.trim();
    config.password = el.inputPassword.value;

    config.tanks.forEach((tank) => {
      const nameInput = el.tankSettingsList.querySelector(`[data-tank-name="${tank.id}"]`);
      const capInput = el.tankSettingsList.querySelector(`[data-tank-cap="${tank.id}"]`);
      const unitInput = el.tankSettingsList.querySelector(`[data-tank-unit="${tank.id}"]`);
      if (nameInput) tank.name = nameInput.value.trim() || `מיכל ${tank.id}`;
      if (capInput) tank.capacity = Math.max(1, Number(capInput.value) || 1000);
      if (unitInput) tank.unit = unitInput.value.trim() || "ק״ג";
    });

    saveConfig();
    await loadVerifyKey(config.publicKey);
    updateIntegrationSpecs();
    config.tanks.forEach((_, idx) => updateTankCard(idx, false));
    updateSummary();
    closeSettingsModal();

    setMode("live");
    showToast(
      importedVerifyKey
        ? "ההגדרות והמפתח הציבורי נשמרו — מתחבר לשידור חי מאומת"
        : "ההגדרות נשמרו — מתחבר לשידור חי"
    );
  }

  async function resetToDefaults() {
    config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    saveConfig();
    await loadVerifyKey(config.publicKey);
    updateIntegrationSpecs();
    createTankCards();
    updateSummary();
    closeSettingsModal();
    setMode("demo");
    showToast("ההגדרות אופסו לברירת המחדל");
  }

  /* ------------------------------------------------------------------------
     Copy Node-RED Flow, Payload & Shareable Config Link
     ------------------------------------------------------------------------ */
  async function copyNodeRedFlow() {
    let brokerHost = "broker.emqx.io";
    try {
      brokerHost = new URL(config.brokerUrl).hostname;
    } catch {
      // keep default
    }

    try {
      const resp = await fetch("nodered-flow.json", { cache: "no-store" });
      if (resp.ok) {
        let text = await resp.text();
        text = text
          .replace(/"broker":\s*"[^"]*"/, `"broker": "${brokerHost}"`)
          .replace(/const TOPIC_PREFIX = '[^']*';/, `const TOPIC_PREFIX = '${config.topicPrefix}';`);
        await copyToClipboard(text, "ה-Flow המאובטח ל-Node-RED הועתק! לחצו Ctrl+I ב-Node-RED לייבוא");
        return;
      }
    } catch {
      // Fall through if opened via file://
    }

    showToast("הורידו את הקובץ nodered-flow.json באמצעות כפתור ההורדה");
  }

  async function copyToClipboard(text, successMessage) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMessage);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast(successMessage);
    }
  }

  function copyShareableLink() {
    const url = new URL(window.location.href);
    url.searchParams.set("broker", config.brokerUrl);
    url.searchParams.set("prefix", config.topicPrefix);
    if (config.publicKey) url.searchParams.set("pub", config.publicKey);
    else url.searchParams.delete("pub");
    url.searchParams.set("mode", "live");
    copyToClipboard(url.toString(), "הקישור עם הגדרות ה-MQTT והמפתח הציבורי הועתק ללוח");
  }

  /* ------------------------------------------------------------------------
     Helpers
     ------------------------------------------------------------------------ */
  let toastTimer = null;
  function showToast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 3400);
  }

  function clamp(num, min, max) {
    return Math.min(Math.max(num, min), max);
  }

  function formatNumber(num, decimals = 1) {
    return Number(num || 0).toLocaleString("he-IL", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }

  function formatClock(date) {
    return date.toLocaleTimeString("he-IL", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(str) {
    return escapeHtml(str).replace(/'/g, "&#39;");
  }

  /* ------------------------------------------------------------------------
     Event Wiring & Boot
     ------------------------------------------------------------------------ */
  function bindEvents() {
    el.btnModeDemo.addEventListener("click", () => setMode("demo"));
    el.btnModeLive.addEventListener("click", () => setMode("live"));
    el.btnOpenSettings.addEventListener("click", openSettingsModal);
    el.btnBannerSettings.addEventListener("click", openSettingsModal);
    el.btnCloseSettings.addEventListener("click", closeSettingsModal);
    el.btnCancelSettings.addEventListener("click", closeSettingsModal);
    el.btnResetDefaults.addEventListener("click", resetToDefaults);
    el.btnToggleTheme.addEventListener("click", toggleTheme);
    el.btnSendTestMqtt.addEventListener("click", publishTestMqttPacket);
    el.settingsForm.addEventListener("submit", handleSettingsSave);

    el.settingsModal.addEventListener("click", (evt) => {
      if (evt.target === el.settingsModal) closeSettingsModal();
    });

    document.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape" && !el.settingsModal.hidden) {
        closeSettingsModal();
      }
    });

    document.querySelectorAll(".chip-btn[data-broker]").forEach((btn) => {
      btn.addEventListener("click", () => {
        el.inputBrokerUrl.value = btn.dataset.broker;
      });
    });

    el.btnCopyFlow.addEventListener("click", copyNodeRedFlow);

    el.btnCopyPayload.addEventListener("click", () => {
      copyToClipboard(el.payloadExample.textContent, "דוגמת המעטפה החתומה הועתקה ללוח");
    });

    el.btnShareLink.addEventListener("click", copyShareableLink);
  }

  async function init() {
    initTheme();
    await loadVerifyKey(config.publicKey);
    updateIntegrationSpecs();
    createTankCards();
    updateSummary();
    bindEvents();
    setMode(config.mode);
  }

  document.addEventListener("DOMContentLoaded", init);
})();
