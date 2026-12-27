/* ==========================================================================
   מערכת שקילה — Multi-Raspberry Pi Live 6-Tank Weight Monitor
   Per-Tank Retained MQTT over WSS + Multi-Key ECDSA P-256 Verification
   ========================================================================== */

(() => {
  "use strict";

  const THEME_KEY = "weighing_theme_v1";
  const A11Y_KEY = "weighing_a11y_v1";

  const FALLBACK_CONFIG = {
    brokerUrl: "wss://broker.emqx.io:8084/mqtt",
    topicPrefix: "pi/tanks",
    publicKey: "",
    publicKeys: [],
    username: "",
    password: "",
    siteTitle: "מערכת שקילה",
    tanks: [
      { id: 1, name: "סילו פיתות למעלה", kind: "main", capacity: 10, unit: "טון", lowPct: 20, highPct: 92 },
      { id: 2, name: "סילו לאפות",        kind: "main", capacity: 10, unit: "טון", lowPct: 20, highPct: 92 },
      { id: 3, name: "סילו קו רידוד",     kind: "main", capacity: 10, unit: "טון", lowPct: 20, highPct: 92 },
      { id: 4, name: "סילו חלות",         kind: "main", capacity: 10, unit: "טון", lowPct: 20, highPct: 92 },
      { id: 5, name: "שמן",               kind: "oil",  capacity: 10, unit: "טון", lowPct: 20, highPct: 92 },
    ],
  };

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

  function loadHtmlConfig() {
    const raw = (typeof window.SYSTEM_CONFIG === "object" && window.SYSTEM_CONFIG) || {};
    const keyList = [];
    if (Array.isArray(raw.publicKeys)) {
      raw.publicKeys.forEach((k) => {
        const clean = sanitizePublicKey(k);
        if (clean && !keyList.includes(clean)) keyList.push(clean);
      });
    }
    if (raw.publicKey) {
      const clean = sanitizePublicKey(raw.publicKey);
      if (clean && !keyList.includes(clean)) keyList.push(clean);
    }

    const sourceTanks = Array.isArray(raw.tanks) && raw.tanks.length > 0 ? raw.tanks : FALLBACK_CONFIG.tanks;
    const normalizedTanks = sourceTanks.map((t, i) => ({
      id: typeof t.id === "number" ? t.id : i + 1,
      name: String(t.name || i + 1),
      kind: t.kind === "oil" ? "oil" : "main",
      capacity: typeof t.capacity === "number" && t.capacity > 0 ? t.capacity : 10,
      unit: String(t.unit || "טון"),
      lowPct: typeof t.lowPct === "number" ? t.lowPct : 20,
      highPct: typeof t.highPct === "number" ? t.highPct : 92,
    }));

    return {
      ...FALLBACK_CONFIG,
      ...raw,
      brokerUrl: String(raw.brokerUrl || FALLBACK_CONFIG.brokerUrl).trim(),
      topicPrefix: sanitizePrefix(raw.topicPrefix || FALLBACK_CONFIG.topicPrefix),
      publicKeys: keyList,
      username: String(raw.username || "").trim(),
      password: String(raw.password || ""),
      tanks: normalizedTanks,
    };
  }

  const config = loadHtmlConfig();

  // Runtime state (latest reading only — independent per tank for multi-Pi)
  let mqttClient = null;
  let lastGlobalTimestamp = null;
  let importedVerifyKeys = [];
  let hasConfiguredKeys = config.publicKeys.length > 0;
  const replayGuardByScope = new Map(); // scope ("tank:1".."tank:6" or "all") -> { seq, tsMs }

  const tankStates = config.tanks.map((t) => ({
    id: t.id,
    weight: null,
    updatedAt: null,
    receivedLive: false,
  }));

  // DOM References
  const el = {
    pageTitle: document.getElementById("pageTitle"),
    mainTanksGrid: document.getElementById("mainTanksGrid"),
    oilTanksGrid: document.getElementById("oilTanksGrid"),
    connectionStatus: document.getElementById("connectionStatus"),
    connectionLabel: document.getElementById("connectionLabel"),
    btnToggleTheme: document.getElementById("btnToggleTheme"),
    btnToggleA11y: document.getElementById("btnToggleA11y"),
    btnCloseA11y: document.getElementById("btnCloseA11y"),
    a11yPanel: document.getElementById("a11yPanel"),
    btnA11yContrast: document.getElementById("btnA11yContrast"),
    btnA11yMotion: document.getElementById("btnA11yMotion"),
    btnA11yFont: document.getElementById("btnA11yFont"),
    btnA11yReset: document.getElementById("btnA11yReset"),
    noticeBanner: document.getElementById("noticeBanner"),
    noticeText: document.getElementById("noticeText"),
    totalMainWeight: document.getElementById("totalMainWeight"),
    totalMainUnit: document.getElementById("totalMainUnit"),
    totalOilWeight: document.getElementById("totalOilWeight"),
    totalOilUnit: document.getElementById("totalOilUnit"),
    systemAlertSummary: document.getElementById("systemAlertSummary"),
    lastGlobalUpdate: document.getElementById("lastGlobalUpdate"),
    footerStatusText: document.getElementById("footerStatusText"),
  };

  /* ------------------------------------------------------------------------
     Multi-Pi ECDSA P-256 Cryptographic Verification (Web Crypto API)
     ------------------------------------------------------------------------ */
  async function loadVerifyKeys(base64SpkiList) {
    importedVerifyKeys = [];
    replayGuardByScope.clear();
    hasConfiguredKeys = base64SpkiList.length > 0;

    if (!hasConfiguredKeys) return true;
    if (!window.crypto || !window.crypto.subtle) return false;

    for (const keyB64 of base64SpkiList) {
      try {
        const derBytes = base64ToUint8Array(keyB64);
        const cryptoKey = await window.crypto.subtle.importKey(
          "spki",
          derBytes,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"]
        );
        importedVerifyKeys.push(cryptoKey);
      } catch {
        // Ignore individual malformed key; fail below if none imported
      }
    }

    return importedVerifyKeys.length > 0;
  }

  async function verifySignedEnvelope(rawEnvelope, scopeKey, expectedTankId = null) {
    if (importedVerifyKeys.length === 0) return { ok: false };
    if (
      !rawEnvelope ||
      typeof rawEnvelope.data !== "string" ||
      typeof rawEnvelope.sig !== "string"
    ) {
      return { ok: false };
    }

    try {
      const sigBytes = base64ToUint8Array(rawEnvelope.sig);
      const dataBytes = new TextEncoder().encode(rawEnvelope.data);

      // Verify against any authorized Raspberry Pi public key
      let isValid = false;
      for (const pubKey of importedVerifyKeys) {
        if (
          await window.crypto.subtle.verify(
            { name: "ECDSA", hash: "SHA-256" },
            pubKey,
            sigBytes,
            dataBytes
          )
        ) {
          isValid = true;
          break;
        }
      }
      if (!isValid) return { ok: false };

      const payload = JSON.parse(rawEnvelope.data);

      // Cross-tank substitution protection: signed payload tank id must match MQTT topic tank id
      if (expectedTankId !== null && Number(payload.id) !== expectedTankId) {
        return { ok: false };
      }

      // Independent per-tank replay protection so multiple Pis never conflict
      const guard = replayGuardByScope.get(scopeKey) || { seq: -1, tsMs: 0 };
      const seqNum = typeof payload.seq === "number" ? payload.seq : null;
      const tsMs = payload.timestamp ? Date.parse(payload.timestamp) : NaN;

      if (Number.isFinite(tsMs) && guard.tsMs > 0) {
        if (tsMs < guard.tsMs - 2000) return { ok: false };
        if (tsMs === guard.tsMs && seqNum !== null && seqNum <= guard.seq) {
          return { ok: false };
        }
      } else if (seqNum !== null && guard.seq >= 0 && seqNum < guard.seq) {
        return { ok: false };
      }

      replayGuardByScope.set(scopeKey, {
        seq: seqNum !== null ? seqNum : guard.seq,
        tsMs: Number.isFinite(tsMs) ? tsMs : guard.tsMs,
      });

      return { ok: true, payload };
    } catch {
      return { ok: false };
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

  /* ------------------------------------------------------------------------
     Theme (Dark / Light) & Accessibility Controls
     ------------------------------------------------------------------------ */
  const DEFAULT_A11Y = {
    fontScale: "normal",
    highContrast: false,
    reduceMotion: false,
    readableFont: false,
  };

  let a11yState = loadA11yState();

  function loadA11yState() {
    try {
      const raw = localStorage.getItem(A11Y_KEY);
      if (raw) return { ...DEFAULT_A11Y, ...JSON.parse(raw) };
    } catch {
      // ignore
    }
    return { ...DEFAULT_A11Y };
  }

  function saveA11yState() {
    try {
      localStorage.setItem(A11Y_KEY, JSON.stringify(a11yState));
    } catch {
      // ignore
    }
  }

  function applyA11yState() {
    const root = document.documentElement;
    root.dataset.fontScale = a11yState.fontScale;
    root.dataset.contrast = a11yState.highContrast ? "high" : "normal";
    root.dataset.motion = a11yState.reduceMotion ? "reduced" : "normal";
    root.dataset.readableFont = a11yState.readableFont ? "true" : "false";

    document.querySelectorAll(".a11y-scale-btn").forEach((btn) => {
      const active = btn.dataset.fontScale === a11yState.fontScale;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    if (el.btnA11yContrast) {
      el.btnA11yContrast.setAttribute("aria-pressed", String(a11yState.highContrast));
    }
    if (el.btnA11yMotion) {
      el.btnA11yMotion.setAttribute("aria-pressed", String(a11yState.reduceMotion));
    }
    if (el.btnA11yFont) {
      el.btnA11yFont.setAttribute("aria-pressed", String(a11yState.readableFont));
    }

    const hasAnyA11y =
      a11yState.fontScale !== "normal" ||
      a11yState.highContrast ||
      a11yState.reduceMotion ||
      a11yState.readableFont;
    if (el.btnToggleA11y) {
      el.btnToggleA11y.classList.toggle("is-active", hasAnyA11y);
    }
  }

  function setA11yPanelOpen(isOpen) {
    if (!el.a11yPanel || !el.btnToggleA11y) return;
    el.a11yPanel.hidden = !isOpen;
    el.btnToggleA11y.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) {
      const firstBtn = el.a11yPanel.querySelector("button");
      if (firstBtn) firstBtn.focus();
    }
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    const theme = saved === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", theme);
    if (el.btnToggleTheme) {
      el.btnToggleTheme.setAttribute("aria-pressed", String(theme === "dark"));
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    const next = current === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    if (el.btnToggleTheme) {
      el.btnToggleTheme.setAttribute("aria-pressed", String(next === "dark"));
    }
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // ignore
    }
  }

  /* ------------------------------------------------------------------------
     Rendering 4 Main Numbered Tanks + 2 Oil Tanks (No History)
     ------------------------------------------------------------------------ */
  function buildTankSvg(tank) {
    const clipId = `tank-clip-${tank.id}`;
    return `
      <svg class="tank-svg" viewBox="0 0 150 185" role="img" aria-label="מד מפלס ${escapeAttr(tank.name)}">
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

        <rect x="46" y="79" width="58" height="26" rx="13" fill="var(--bg-surface)" fill-opacity="0.92" stroke="var(--border-hairline)" />
        <text x="75" y="97" text-anchor="middle" class="tank-pct-overlay" id="tankPctText-${tank.id}">--</text>
      </svg>
    `;
  }

  function createTankCards() {
    el.mainTanksGrid.innerHTML = "";
    el.oilTanksGrid.innerHTML = "";

    config.tanks.forEach((tank, idx) => {
      const isOil = tank.kind === "oil";
      const card = document.createElement("article");
      card.className = isOil ? "tank-card tank-card-oil" : "tank-card";
      card.id = `tankCard-${tank.id}`;
      card.dataset.kind = tank.kind;
      card.dataset.level = "pending";
      card.setAttribute("aria-live", "polite");

      if (isOil) {
        card.innerHTML = `
          <div class="oil-card-body">
            <div class="tank-visual-wrap tank-visual-compact">
              ${buildTankSvg(tank)}
            </div>

            <div class="oil-card-info">
              <div class="tank-card-head">
                <h3 class="tank-name" id="tankName-${tank.id}">${escapeHtml(tank.name)}</h3>
                <span class="tank-badge" id="tankBadge-${tank.id}">ממתין</span>
              </div>

              <div class="tank-readout tank-readout-oil">
                <div class="tank-weight-line">
                  <span class="tank-weight-value mono" id="tankWeight-${tank.id}">--</span>
                  <span class="tank-weight-unit" id="tankUnit-${tank.id}">${escapeHtml(tank.unit)}</span>
                </div>
                <div class="tank-capacity-row">
                  <span id="tankCapText-${tank.id}">מתוך ${formatNumber(tank.capacity, 0)} ${escapeHtml(tank.unit)}</span>
                </div>
              </div>

              <div class="tank-card-foot">
                <span id="tankUpdated-${tank.id}">ממתין לקריאה...</span>
              </div>
            </div>
          </div>
        `;
        el.oilTanksGrid.appendChild(card);
      } else {
        const isNumericName = /^\d+$/.test(String(tank.name).trim());
        card.innerHTML = `
          <div class="tank-card-head">
            <h2 class="tank-name${isNumericName ? " tank-name-num mono" : ""}" id="tankName-${tank.id}">${escapeHtml(tank.name)}</h2>
            <span class="tank-badge" id="tankBadge-${tank.id}">ממתין</span>
          </div>

          <div class="tank-visual-wrap">
            ${buildTankSvg(tank)}
          </div>

          <div class="tank-readout">
            <div class="tank-weight-line">
              <span class="tank-weight-value mono" id="tankWeight-${tank.id}">--</span>
              <span class="tank-weight-unit" id="tankUnit-${tank.id}">${escapeHtml(tank.unit)}</span>
            </div>
            <div class="tank-capacity-row">
              <span id="tankCapText-${tank.id}">מתוך ${formatNumber(tank.capacity, 0)} ${escapeHtml(tank.unit)}</span>
            </div>
          </div>

          <div class="tank-card-foot">
            <span id="tankUpdated-${tank.id}">ממתין לקריאה...</span>
          </div>
        `;
        el.mainTanksGrid.appendChild(card);
      }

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
    document.getElementById(`tankCapText-${id}`).textContent = `מתוך ${formatNumber(cfg.capacity, 0)} ${cfg.unit}`;

    if (!st.receivedLive || st.weight === null) {
      card.dataset.level = "pending";
      document.getElementById(`tankBadge-${id}`).textContent = "ממתין";
      document.getElementById(`tankWeight-${id}`).textContent = "--";
      document.getElementById(`tankPctText-${id}`).textContent = "--";
      document.getElementById(`tankFillGroup-${id}`).style.transform = "translateY(152px)";
      document.getElementById(`tankUpdated-${id}`).textContent = "ממתין לקריאה...";
      return;
    }

    const pct = cfg.capacity > 0 ? clamp((st.weight / cfg.capacity) * 100, 0, 100) : 0;
    const levelState = getLevelState(pct, cfg.lowPct, cfg.highPct);

    card.dataset.level = levelState.key;

    document.getElementById(`tankBadge-${id}`).textContent = levelState.label;
    document.getElementById(`tankWeight-${id}`).textContent = formatWeight(st.weight, cfg.capacity);
    document.getElementById(`tankPctText-${id}`).textContent = `${Math.round(pct)}%`;

    const translateY = 152 - (pct / 100) * 150;
    document.getElementById(`tankFillGroup-${id}`).style.transform = `translateY(${translateY.toFixed(1)}px)`;

    document.getElementById(`tankUpdated-${id}`).textContent = st.updatedAt
      ? `קריאה אחרונה ${formatClock(st.updatedAt)}`
      : "עודכן";

    if (flash && !a11yState.reduceMotion) {
      card.classList.add("just-updated");
      setTimeout(() => card.classList.remove("just-updated"), 550);
    }
  }

  function updateSummary() {
    let mainW = 0;
    let mainActive = 0;
    let oilW = 0;
    let oilActive = 0;
    let critCount = 0;
    let warnCount = 0;

    config.tanks.forEach((cfg, idx) => {
      const st = tankStates[idx];
      if (!st.receivedLive || st.weight === null) return;

      if (cfg.kind === "oil") {
        oilW += st.weight;
        oilActive++;
      } else {
        mainW += st.weight;
        mainActive++;
      }

      const pct = cfg.capacity > 0 ? clamp((st.weight / cfg.capacity) * 100, 0, 100) : 0;
      const state = getLevelState(pct, cfg.lowPct, cfg.highPct);
      if (state.key === "crit") critCount++;
      else if (state.key === "warn") warnCount++;
    });

    const mainCap = config.tanks[0]?.capacity || 10;
    const oilCap = config.tanks[4]?.capacity || 10;

    el.totalMainUnit.textContent = config.tanks[0]?.unit || "טון";
    el.totalOilUnit.textContent = config.tanks[4]?.unit || "טון";

    el.totalMainWeight.textContent = mainActive > 0 ? formatWeight(mainW, mainCap) : "--";
    el.totalOilWeight.textContent = oilActive > 0 ? formatWeight(oilW, oilCap) : "--";

    el.systemAlertSummary.classList.remove("has-warn", "has-crit");
    if (mainActive + oilActive === 0) {
      el.systemAlertSummary.textContent = "ממתין לנתונים...";
    } else if (critCount > 0) {
      el.systemAlertSummary.textContent =
        critCount === 1 ? "מיכל אחד בהתראה" : `${critCount} מיכלים בהתראה`;
      el.systemAlertSummary.classList.add("has-crit");
    } else if (warnCount > 0) {
      el.systemAlertSummary.textContent =
        warnCount === 1 ? "מיכל אחד למעקב" : `${warnCount} מיכלים למעקב`;
      el.systemAlertSummary.classList.add("has-warn");
    } else {
      el.systemAlertSummary.textContent = "הכל תקין";
    }

    if (lastGlobalTimestamp) {
      el.lastGlobalUpdate.textContent = formatClock(lastGlobalTimestamp);
    }
  }

  function getLevelState(pct, lowPct, highPct) {
    if (pct <= lowPct) return { key: "crit", label: "נמוך" };
    if (pct >= highPct) return { key: "crit", label: "כמעט מלא" };
    if (pct <= lowPct + 15) return { key: "warn", label: "למעקב" };
    return { key: "ok", label: "תקין" };
  }

  /* ------------------------------------------------------------------------
     Applying Incoming Measurements (Per-Tank or Combined Payload)
     ------------------------------------------------------------------------ */
  function applyFullPayload(payload) {
    if (!payload || typeof payload !== "object") return;

    const ts = payload.timestamp || null;
    if (Array.isArray(payload.tanks)) {
      payload.tanks.forEach((item, i) => {
        const idx = typeof item.id === "number" ? item.id - 1 : i;
        if (item && typeof item.weight !== "undefined") {
          applyTankReading(idx, item.weight, {
            capacity: item.capacity,
            unit: item.unit,
            lowPct: item.lowPct,
            highPct: item.highPct,
            timestamp: ts,
          });
        }
      });
      return;
    }

    // Single-tank payload object: { id: 1..6, weight: 7.42, capacity: 10, unit: "טון", ... }
    if (typeof payload.id === "number" && typeof payload.weight !== "undefined") {
      applyTankReading(payload.id - 1, payload.weight, {
        capacity: payload.capacity,
        unit: payload.unit,
        lowPct: payload.lowPct,
        highPct: payload.highPct,
        timestamp: ts,
      });
      return;
    }

    [1, 2, 3, 4, 5, 6].forEach((n, idx) => {
      const oilKey = n === 5 ? "oil1" : n === 6 ? "oil2" : null;
      const val = payload[`tank${n}`] ?? (oilKey ? payload[oilKey] : undefined) ?? payload[String(n)];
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
    if (typeof meta.unit === "string" && meta.unit.trim()) cfg.unit = meta.unit.trim();
    if (typeof meta.lowPct === "number" && meta.lowPct >= 0 && meta.lowPct < 100) cfg.lowPct = meta.lowPct;
    if (typeof meta.highPct === "number" && meta.highPct > 0 && meta.highPct <= 100) cfg.highPct = meta.highPct;

    st.weight = weightNum;
    st.updatedAt = meta.timestamp ? new Date(meta.timestamp) : new Date();
    st.receivedLive = true;

    if (!lastGlobalTimestamp || st.updatedAt > lastGlobalTimestamp) {
      lastGlobalTimestamp = st.updatedAt;
    }

    hideNotice();
    updateTankCard(tankIndex, true);
    updateSummary();
  }

  /* ------------------------------------------------------------------------
     Live Connection (MQTT over WSS — Per-Tank Topics for Multi-Pi)
     ------------------------------------------------------------------------ */
  function connectMqtt() {
    disconnectMqtt();

    if (typeof window.mqtt === "undefined") {
      setConnectionBadge("error", "אין חיבור לרשת");
      showNotice("לא ניתן להתחבר כרגע. אנא בדקו את החיבור לאינטרנט ורעננו את הדף.");
      return;
    }

    if (hasConfiguredKeys && importedVerifyKeys.length === 0) {
      setConnectionBadge("error", "שגיאת מערכת");
      showNotice("מפתח האימות של המערכת אינו תקין.");
      return;
    }

    setConnectionBadge("connecting", "מתחבר...");
    hideNotice();

    const options = {
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 4000,
      clientId: `weighing_${Math.random().toString(16).slice(2, 10)}`,
    };

    if (config.username) options.username = config.username;
    if (config.password) options.password = config.password;

    try {
      mqttClient = window.mqtt.connect(config.brokerUrl, options);
    } catch {
      setConnectionBadge("error", "שגיאת חיבור");
      showNotice("לא ניתן להתחבר לשרת הנתונים כרגע.");
      return;
    }

    mqttClient.on("connect", () => {
      setConnectionBadge("connected", "מחובר");
      hideNotice();
      if (el.footerStatusText) el.footerStatusText.textContent = "מחובר לשידור חי";

      // Primary multi-Pi per-tank retained topics: {prefix}/tank/1 .. {prefix}/tank/6
      // Plus backwards-compatible {prefix}/weights
      const perTankTopics = [1, 2, 3, 4, 5, 6].map((n) => `${config.topicPrefix}/tank/${n}`);
      const combinedTopic = `${config.topicPrefix}/weights`;
      const topics = hasConfiguredKeys
        ? [...perTankTopics, combinedTopic]
        : [
            ...perTankTopics,
            combinedTopic,
            ...[1, 2, 3, 4, 5, 6].map((n) => `${config.topicPrefix}/${n}`),
            `${config.topicPrefix}/oil1`,
            `${config.topicPrefix}/oil2`,
          ];

      mqttClient.subscribe(topics, { qos: 1 }, (err) => {
        if (err) {
          setConnectionBadge("error", "שגיאת תקשורת");
          showNotice("החיבור לשרת הצליח אך לא ניתן לקבל נתונים כרגע.");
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

  function parsePerTankTopicId(topic) {
    const prefix = `${config.topicPrefix}/tank/`;
    if (!topic.startsWith(prefix)) return null;
    const id = Number(topic.slice(prefix.length));
    return Number.isInteger(id) && id >= 1 && id <= 6 ? id : null;
  }

  async function handleMqttMessage(topic, rawText) {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    const perTankId = parsePerTankTopicId(topic);
    const combinedTopic = `${config.topicPrefix}/weights`;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }

    // STRICT MULTI-PI CRYPTO VERIFICATION when publicKeys are configured
    if (hasConfiguredKeys) {
      if (!parsed || typeof parsed !== "object") return;

      if (perTankId !== null) {
        const result = await verifySignedEnvelope(parsed, `tank:${perTankId}`, perTankId);
        if (!result.ok) return;
        applyFullPayload(result.payload);
        return;
      }

      if (topic === combinedTopic) {
        const result = await verifySignedEnvelope(parsed, "all", null);
        if (!result.ok) return;
        applyFullPayload(result.payload);
      }
      return;
    }

    // Unsecured mode (only when publicKeys is empty)
    if (perTankId !== null) {
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.data === "string" && typeof parsed.sig === "string") {
          try {
            const inner = JSON.parse(parsed.data);
            if (Number(inner.id) === perTankId) applyFullPayload(inner);
          } catch {
            // ignore
          }
        } else if (typeof parsed.weight !== "undefined") {
          applyTankReading(perTankId - 1, parsed.weight, {
            capacity: parsed.capacity,
            unit: parsed.unit,
            lowPct: parsed.lowPct,
            highPct: parsed.highPct,
            timestamp: parsed.timestamp,
          });
        }
      } else {
        applyTankReading(perTankId - 1, Number(trimmed));
      }
      return;
    }

    if (topic === combinedTopic && parsed && typeof parsed === "object") {
      if (typeof parsed.data === "string" && typeof parsed.sig === "string") {
        try {
          applyFullPayload(JSON.parse(parsed.data));
        } catch {
          // ignore
        }
      } else {
        applyFullPayload(parsed);
      }
      return;
    }

    let idx = -1;
    const oilMatch = topic.match(/\/oil([1-2])$/i);
    if (oilMatch) {
      idx = 3 + Number(oilMatch[1]);
    } else {
      const numMatch = topic.match(/\/([1-6])$/);
      if (numMatch) idx = Number(numMatch[1]) - 1;
    }

    if (idx >= 0) {
      if (parsed && typeof parsed === "object" && typeof parsed.weight !== "undefined") {
        applyTankReading(idx, parsed.weight, {
          capacity: parsed.capacity,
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
     Helpers & UI Status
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

  function clamp(num, min, max) {
    return Math.min(Math.max(num, min), max);
  }

  function formatWeight(num, capacity) {
    const decimals = capacity <= 50 ? 2 : 1;
    return formatNumber(num, decimals);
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
    el.btnToggleTheme.addEventListener("click", toggleTheme);

    el.btnToggleA11y.addEventListener("click", (evt) => {
      evt.stopPropagation();
      setA11yPanelOpen(el.a11yPanel.hidden);
    });

    el.btnCloseA11y.addEventListener("click", () => {
      setA11yPanelOpen(false);
      el.btnToggleA11y.focus();
    });

    document.querySelectorAll(".a11y-scale-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        a11yState.fontScale = btn.dataset.fontScale;
        saveA11yState();
        applyA11yState();
      });
    });

    el.btnA11yContrast.addEventListener("click", () => {
      a11yState.highContrast = !a11yState.highContrast;
      saveA11yState();
      applyA11yState();
    });

    el.btnA11yMotion.addEventListener("click", () => {
      a11yState.reduceMotion = !a11yState.reduceMotion;
      saveA11yState();
      applyA11yState();
    });

    el.btnA11yFont.addEventListener("click", () => {
      a11yState.readableFont = !a11yState.readableFont;
      saveA11yState();
      applyA11yState();
    });

    el.btnA11yReset.addEventListener("click", () => {
      a11yState = { ...DEFAULT_A11Y };
      saveA11yState();
      applyA11yState();
    });

    document.addEventListener("click", (evt) => {
      if (!el.a11yPanel.hidden && !el.a11yPanel.contains(evt.target) && !el.btnToggleA11y.contains(evt.target)) {
        setA11yPanelOpen(false);
      }
    });

    document.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape" && !el.a11yPanel.hidden) {
        setA11yPanelOpen(false);
        el.btnToggleA11y.focus();
      }
    });
  }

  async function init() {
    initTheme();
    applyA11yState();

    if (config.siteTitle && el.pageTitle) {
      el.pageTitle.textContent = config.siteTitle;
      document.title = config.siteTitle;
    }

    await loadVerifyKeys(config.publicKeys);
    createTankCards();
    updateSummary();
    bindEvents();
    connectMqtt();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
