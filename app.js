/* ==========================================================================
   TankScale — Operational Live 4-Tank Weight Monitor
   MQTT over WSS + ECDSA P-256 Cryptographic Verification (Live-Only)
   ========================================================================== */

(() => {
  "use strict";

  const STORAGE_KEY = "tankscale_config_v2";
  const THEME_KEY = "tankscale_theme_v1";
  const MAX_HISTORY_POINTS = 24;

  const FALLBACK_CONFIG = {
    brokerUrl: "wss://broker.emqx.io:8084/mqtt",
    topicPrefix: "pi/tanks",
    publicKey: "",
    username: "",
    password: "",
    showSettingsButton: true,
    siteTitle: "ניטור משקל 4 מיכלים",
    siteSubtitle: "תצוגה עדכנית של משקל, אחוזי תפוסה ומגמת שינוי בזמן אמת.",
    tanks: [
      { id: 1, name: "מיכל 1 — ראשי", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
      { id: 2, name: "מיכל 2 — עתודה", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
      { id: 3, name: "מיכל 3 — תערובת", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
      { id: 4, name: "מיכל 4 — אספקה", capacity: 1000, unit: "ק״ג", lowPct: 20, highPct: 92 },
    ],
  };

  function buildHtmlConfig() {
    const raw = (typeof window.TANKSCALE_CONFIG === "object" && window.TANKSCALE_CONFIG) || {};
    return {
      ...FALLBACK_CONFIG,
      ...raw,
      brokerUrl: String(raw.brokerUrl || FALLBACK_CONFIG.brokerUrl).trim(),
      topicPrefix: sanitizePrefix(raw.topicPrefix || FALLBACK_CONFIG.topicPrefix),
      publicKey: sanitizePublicKey(raw.publicKey || ""),
      username: String(raw.username || "").trim(),
      password: String(raw.password || ""),
      showSettingsButton: raw.showSettingsButton !== false,
      tanks: FALLBACK_CONFIG.tanks.map((def, i) => ({
        ...def,
        ...(Array.isArray(raw.tanks) && raw.tanks[i] ? raw.tanks[i] : {}),
        id: i + 1,
      })),
    };
  }

  const HTML_CONFIG = buildHtmlConfig();
  const HTML_CONFIG_FINGERPRINT = JSON.stringify(HTML_CONFIG);

  // Runtime state
  let config = loadConfig();
  let mqttClient = null;
  let lastGlobalTimestamp = null;
  let importedVerifyKey = null;
  let lastVerifiedSeq = -1;
  let lastVerifiedTsMs = 0;

  const tankStates = config.tanks.map((t) => ({
    id: t.id,
    weight: null,
    prevWeight: null,
    delta: 0,
    history: [],
    updatedAt: null,
    receivedLive: false,
  }));

  // DOM References
  const el = {
    pageTitle: document.getElementById("pageTitle"),
    pageSubtitle: document.getElementById("pageSubtitle"),
    tanksGrid: document.getElementById("tanksGrid"),
    securityBadge: document.getElementById("securityBadge"),
    securityLabel: document.getElementById("securityLabel"),
    connectionStatus: document.getElementById("connectionStatus"),
    connectionLabel: document.getElementById("connectionLabel"),
    btnOpenSettings: document.getElementById("btnOpenSettings"),
    btnBannerSettings: document.getElementById("btnBannerSettings"),
    btnCloseSettings: document.getElementById("btnCloseSettings"),
    btnCancelSettings: document.getElementById("btnCancelSettings"),
    btnToggleTheme: document.getElementById("btnToggleTheme"),
    btnShareLink: document.getElementById("btnShareLink"),
    noticeBanner: document.getElementById("noticeBanner"),
    noticeText: document.getElementById("noticeText"),
    totalWeight: document.getElementById("totalWeight"),
    totalUnit: document.getElementById("totalUnit"),
    avgFill: document.getElementById("avgFill"),
    totalCapacityLabel: document.getElementById("totalCapacityLabel"),
    systemAlertSummary: document.getElementById("systemAlertSummary"),
    lastGlobalUpdate: document.getElementById("lastGlobalUpdate"),
    footerStatusText: document.getElementById("footerStatusText"),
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
     Config & Persistence (index.html TANKSCALE_CONFIG + localStorage + URL)
     ------------------------------------------------------------------------ */
  function loadConfig() {
    let saved = null;
    if (HTML_CONFIG.showSettingsButton) {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          // Only apply localStorage overrides if index.html config hasn't been updated since
          if (parsed && parsed._htmlFingerprint === HTML_CONFIG_FINGERPRINT) {
            saved = parsed;
          }
        }
      } catch {
        saved = null;
      }
    }

    const base = saved || HTML_CONFIG;
    const merged = {
      ...HTML_CONFIG,
      ...base,
      showSettingsButton: HTML_CONFIG.showSettingsButton,
      tanks: HTML_CONFIG.tanks.map((def, i) => ({
        ...def,
        ...(Array.isArray(base.tanks) && base.tanks[i] ? base.tanks[i] : {}),
        id: i + 1,
      })),
    };

    // URL query parameter overrides (?broker=wss://...&prefix=my/tanks&pub=...)
    const params = new URLSearchParams(window.location.search);
    if (params.get("broker")) merged.brokerUrl = params.get("broker").trim();
    if (params.get("prefix")) merged.topicPrefix = sanitizePrefix(params.get("prefix"));
    if (params.get("pub")) merged.publicKey = sanitizePublicKey(params.get("pub"));
    return merged;
  }

  function saveConfig() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ ...config, _htmlFingerprint: HTML_CONFIG_FINGERPRINT })
      );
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

  /* ------------------------------------------------------------------------
     ECDSA P-256 Cryptographic Verification (Web Crypto API)
     ------------------------------------------------------------------------ */
  async function loadVerifyKey(base64Spki) {
    importedVerifyKey = null;
    lastVerifiedSeq = -1;
    lastVerifiedTsMs = 0;

    const clean = sanitizePublicKey(base64Spki);
    if (!clean) {
      updateSecurityBadge();
      return false;
    }

    if (!window.crypto || !window.crypto.subtle) {
      updateSecurityBadge("error");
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
      return true;
    } catch {
      importedVerifyKey = null;
      updateSecurityBadge("error");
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

      // Replay protection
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

  function updateSecurityBadge(overrideState) {
    if (!el.securityBadge || !el.securityLabel) return;

    if (overrideState === "error" || (config.publicKey && !importedVerifyKey)) {
      el.securityBadge.hidden = false;
      el.securityBadge.dataset.sec = "rejected";
      el.securityLabel.textContent = "שגיאת אימות";
      return;
    }

    if (importedVerifyKey) {
      el.securityBadge.hidden = false;
      el.securityBadge.dataset.sec = "verified";
      el.securityLabel.textContent = "מאובטח";
    } else {
      el.securityBadge.hidden = true;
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
      card.dataset.level = "pending";

      card.innerHTML = `
        <div class="tank-card-head">
          <div class="tank-title-wrap">
            <span class="tank-id-tag">מיכל 0${tank.id}</span>
            <h2 class="tank-name" id="tankName-${tank.id}">${escapeHtml(tank.name)}</h2>
          </div>
          <span class="tank-badge" id="tankBadge-${tank.id}">ממתין</span>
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
            <text x="75" y="97" text-anchor="middle" class="tank-pct-overlay" id="tankPctText-${tank.id}">--</text>
          </svg>
        </div>

        <div class="tank-readout">
          <div class="tank-weight-line">
            <span class="tank-weight-value mono" id="tankWeight-${tank.id}">--</span>
            <span class="tank-weight-unit" id="tankUnit-${tank.id}">${escapeHtml(tank.unit)}</span>
          </div>
          <div class="tank-capacity-row">
            <span id="tankCapText-${tank.id}">קיבולת ${formatNumber(tank.capacity, 0)} ${escapeHtml(tank.unit)}</span>
            <span class="tank-delta" id="tankDelta-${tank.id}" hidden></span>
          </div>
        </div>

        <div class="tank-sparkline-wrap" title="מגמת משקל אחרונה">
          <svg class="tank-sparkline" viewBox="0 0 220 32" preserveAspectRatio="none">
            <path class="tank-sparkline-path" id="tankSpark-${tank.id}" d="" />
          </svg>
        </div>

        <div class="tank-card-foot">
          <span id="tankUpdated-${tank.id}">ממתין לעדכון...</span>
          <span class="tank-remaining" id="tankRemaining-${tank.id}"></span>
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

    document.getElementById(`tankName-${id}`).textContent = cfg.name;
    document.getElementById(`tankUnit-${id}`).textContent = cfg.unit;
    document.getElementById(`tankCapText-${id}`).textContent = `קיבולת ${formatNumber(cfg.capacity, 0)} ${cfg.unit}`;

    if (!st.receivedLive || st.weight === null) {
      card.dataset.level = "pending";
      document.getElementById(`tankBadge-${id}`).textContent = "ממתין";
      document.getElementById(`tankWeight-${id}`).textContent = "--";
      document.getElementById(`tankPctText-${id}`).textContent = "--";
      document.getElementById(`tankFillGroup-${id}`).style.transform = "translateY(152px)";
      document.getElementById(`tankDelta-${id}`).hidden = true;
      document.getElementById(`tankSpark-${id}`).setAttribute("d", "M 0 16 L 220 16");
      document.getElementById(`tankUpdated-${id}`).textContent = "ממתין לנתונים...";
      document.getElementById(`tankRemaining-${id}`).textContent = "";
      return;
    }

    const pct = cfg.capacity > 0 ? clamp((st.weight / cfg.capacity) * 100, 0, 100) : 0;
    const levelState = getLevelState(pct, cfg.lowPct, cfg.highPct);
    const remaining = Math.max(0, cfg.capacity - st.weight);

    card.dataset.level = levelState.key;

    document.getElementById(`tankBadge-${id}`).textContent = levelState.label;
    document.getElementById(`tankWeight-${id}`).textContent = formatNumber(st.weight, 1);
    document.getElementById(`tankPctText-${id}`).textContent = `${Math.round(pct)}%`;

    const translateY = 152 - (pct / 100) * 150;
    document.getElementById(`tankFillGroup-${id}`).style.transform = `translateY(${translateY.toFixed(1)}px)`;

    const deltaEl = document.getElementById(`tankDelta-${id}`);
    deltaEl.hidden = false;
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
    document.getElementById(`tankUpdated-${id}`).textContent = st.updatedAt
      ? `עודכן ${formatClock(st.updatedAt)}`
      : "עודכן";
    document.getElementById(`tankRemaining-${id}`).textContent = `פנוי ${formatNumber(remaining, 0)} ${cfg.unit}`;

    if (flash) {
      card.classList.add("just-updated");
      setTimeout(() => card.classList.remove("just-updated"), 550);
    }
  }

  function updateSummary() {
    const activeTanks = tankStates.filter((st) => st.receivedLive && st.weight !== null);
    let totalCap = 0;
    config.tanks.forEach((cfg) => {
      totalCap += cfg.capacity;
    });

    el.totalUnit.textContent = config.tanks[0].unit;
    el.totalCapacityLabel.textContent = `מתוך ${formatNumber(totalCap, 0)} ${config.tanks[0].unit}`;

    if (activeTanks.length === 0) {
      el.totalWeight.textContent = "--";
      el.avgFill.textContent = "--";
      el.systemAlertSummary.classList.remove("has-warn", "has-crit");
      el.systemAlertSummary.textContent = "ממתין לנתונים...";
      return;
    }

    let totalW = 0;
    let critCount = 0;
    let warnCount = 0;

    config.tanks.forEach((cfg, idx) => {
      const st = tankStates[idx];
      if (!st.receivedLive || st.weight === null) return;
      totalW += st.weight;
      const pct = cfg.capacity > 0 ? clamp((st.weight / cfg.capacity) * 100, 0, 100) : 0;
      const state = getLevelState(pct, cfg.lowPct, cfg.highPct);
      if (state.key === "crit") critCount++;
      else if (state.key === "warn") warnCount++;
    });

    const avgPct = totalCap > 0 ? (totalW / totalCap) * 100 : 0;
    el.totalWeight.textContent = formatNumber(totalW, 1);
    el.avgFill.textContent = `${avgPct.toFixed(1)}%`;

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
      el.systemAlertSummary.textContent = "כל המיכלים תקינים";
    }

    if (lastGlobalTimestamp) {
      el.lastGlobalUpdate.textContent = formatClock(lastGlobalTimestamp);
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
     Applying Incoming Measurements
     ------------------------------------------------------------------------ */
  function applyFullPayload(payload) {
    if (!payload || typeof payload !== "object") return;

    if (typeof payload.siteTitle === "string" && payload.siteTitle.trim() && el.pageTitle) {
      el.pageTitle.textContent = payload.siteTitle.trim();
      document.title = `${payload.siteTitle.trim()} | TankScale`;
    }
    if (typeof payload.siteSubtitle === "string" && payload.siteSubtitle.trim() && el.pageSubtitle) {
      const sub = payload.siteSubtitle.trim();
      const isLegacyDevSubtitle = /MQTT|ECDSA|Node-RED|Raspberry Pi/i.test(sub);
      if (!isLegacyDevSubtitle) {
        el.pageSubtitle.textContent = sub;
      }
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
    st.delta = st.receivedLive && st.prevWeight !== null ? weightNum - st.prevWeight : 0;
    st.history.push(Number(weightNum.toFixed(1)));
    if (st.history.length > MAX_HISTORY_POINTS) st.history.shift();
    st.updatedAt = meta.timestamp ? new Date(meta.timestamp) : new Date();
    st.receivedLive = true;

    lastGlobalTimestamp = st.updatedAt;
    hideNotice();
    updateTankCard(tankIndex, true);
    updateSummary();
  }

  /* ------------------------------------------------------------------------
     MQTT over WebSockets (WSS) Client
     ------------------------------------------------------------------------ */
  function connectMqtt() {
    disconnectMqtt();

    if (typeof window.mqtt === "undefined") {
      setConnectionBadge("error", "אין חיבור לרשת");
      showNotice("לא ניתן להתחבר כרגע. אנא בדקו את החיבור לאינטרנט ורעננו את הדף.");
      return;
    }

    if (config.publicKey && !importedVerifyKey) {
      setConnectionBadge("error", "שגיאת מפתח אימות");
      showNotice("מפתח האימות שהוזן אינו תקין. בדקו את ההגדרות.");
      return;
    }

    setConnectionBadge("connecting", "מתחבר...");
    hideNotice();

    const options = {
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 4000,
      clientId: `tankscale_${Math.random().toString(16).slice(2, 10)}`,
    };

    if (config.username) options.username = config.username;
    if (config.password) options.password = config.password;

    try {
      mqttClient = window.mqtt.connect(config.brokerUrl, options);
    } catch {
      setConnectionBadge("error", "כתובת שרת לא תקינה");
      showNotice("כתובת השרת בהגדרות אינה תקינה.");
      return;
    }

    mqttClient.on("connect", () => {
      setConnectionBadge("connected", "מחובר");
      hideNotice();
      if (el.footerStatusText) el.footerStatusText.textContent = "מחובר לשידור חי";

      const combinedTopic = `${config.topicPrefix}/weights`;
      const topics = importedVerifyKey
        ? [combinedTopic]
        : [combinedTopic, ...[1, 2, 3, 4].map((n) => `${config.topicPrefix}/${n}`)];

      mqttClient.subscribe(topics, { qos: 1 }, (err) => {
        if (err) {
          setConnectionBadge("error", "שגיאת חיבור לערוץ");
          showNotice("החיבור לשרת הצליח אך לא ניתן להאזין לערוץ הנתונים.");
        }
      });
    });

    mqttClient.on("message", (topic, payloadBuf) => {
      handleMqttMessage(topic, payloadBuf.toString("utf-8"));
    });

    mqttClient.on("reconnect", () => {
      setConnectionBadge("connecting", "מתחבר מחדש...");
      if (el.footerStatusText) el.footerStatusText.textContent = "מנסה להתחבר מחדש...";
    });

    mqttClient.on("error", () => {
      setConnectionBadge("error", "שגיאת חיבור");
      showNotice("לא ניתן להתחבר לשרת הנתונים כרגע.");
    });

    mqttClient.on("offline", () => {
      setConnectionBadge("disconnected", "לא מקוון");
      if (el.footerStatusText) el.footerStatusText.textContent = "מנותק";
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

    // Strict verification when public key is configured: silently drop forged/unsigned data
    if (importedVerifyKey) {
      if (topic !== combinedTopic || !parsed || typeof parsed !== "object") {
        return;
      }
      const result = await verifySignedEnvelope(parsed);
      if (!result.ok) {
        return;
      }
      applyFullPayload(result.payload);
      return;
    }

    // Fallback when no public key is configured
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

  /* ------------------------------------------------------------------------
     UI Status & Modal
     ------------------------------------------------------------------------ */
  function setConnectionBadge(state, label) {
    el.connectionStatus.dataset.state = state;
    el.connectionLabel.textContent = label;
  }

  function showNotice(text) {
    el.noticeText.textContent = text;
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
    el.inputBrokerUrl.focus();
  }

  function closeSettingsModal() {
    el.settingsModal.hidden = true;
  }

  async function handleSettingsSave(evt) {
    evt.preventDefault();
    config.publicKey = sanitizePublicKey(el.inputPublicKey.value);
    config.brokerUrl = el.inputBrokerUrl.value.trim() || HTML_CONFIG.brokerUrl;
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
    config.tanks.forEach((_, idx) => updateTankCard(idx, false));
    updateSummary();
    closeSettingsModal();
    connectMqtt();
    showToast("ההגדרות נשמרו");
  }

  async function copyShareableLink() {
    const url = new URL(window.location.href);
    url.searchParams.set("broker", config.brokerUrl);
    url.searchParams.set("prefix", config.topicPrefix);
    if (config.publicKey) url.searchParams.set("pub", config.publicKey);
    else url.searchParams.delete("pub");

    const text = url.toString();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    showToast("הקישור הועתק ללוח");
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
    }, 2800);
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
    el.btnOpenSettings.addEventListener("click", openSettingsModal);
    el.btnBannerSettings.addEventListener("click", openSettingsModal);
    el.btnCloseSettings.addEventListener("click", closeSettingsModal);
    el.btnCancelSettings.addEventListener("click", closeSettingsModal);
    el.btnToggleTheme.addEventListener("click", toggleTheme);
    el.btnShareLink.addEventListener("click", copyShareableLink);
    el.settingsForm.addEventListener("submit", handleSettingsSave);

    el.settingsModal.addEventListener("click", (evt) => {
      if (evt.target === el.settingsModal) closeSettingsModal();
    });

    document.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape" && !el.settingsModal.hidden) {
        closeSettingsModal();
      }
    });
  }

  async function init() {
    initTheme();

    if (config.siteTitle && el.pageTitle) {
      el.pageTitle.textContent = config.siteTitle;
      document.title = `${config.siteTitle} | TankScale`;
    }
    if (config.siteSubtitle && el.pageSubtitle) {
      el.pageSubtitle.textContent = config.siteSubtitle;
    }
    if (!config.showSettingsButton) {
      if (el.btnOpenSettings) el.btnOpenSettings.hidden = true;
      if (el.btnBannerSettings) el.btnBannerSettings.hidden = true;
    }

    await loadVerifyKey(config.publicKey);
    createTankCards();
    updateSummary();
    bindEvents();
    connectMqtt();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
