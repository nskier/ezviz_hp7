/**
 * EZVIZ HP7 / CP7 Intercom Card for Home Assistant
 *
 * Zero-dependency native Home Assistant WebRTC live view + Push-to-Talk /
 * Hands-Free two-way audio + live Microphone Gain slider directly bound to a
 * camera.* entity.
 *
 * Example YAML:
 *   type: custom:ezviz-hp7-intercom-card
 *   entity: camera.kukhnia_domofon_live
 *   title: Doorbell
 *   mic_volume: 150              # 0-300 (%), default 100
 *   pin_mic_volume: false        # true = pin to mic_volume & lock slider
 *   show_mic_slider: true        # false = hide slider on card
 *   door_entity: button.kukhnia_domofon_unlock_door        # optional
 *   gate_entity: button.kukhnia_domofon_unlock_gate        # optional
 *   wdr_entity: switch.kukhnia_domofon_wide_dynamic_range  # optional
 */

const CARD_VERSION = "0.19.2";

function clampMicVolume(val, fallback = 100) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(300, Math.round(n)));
}

class EzvizHp7IntercomCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._hass = null;

    this._pc = null;
    this._unsubOffer = null;
    this._sessionId = null;
    this._pendingCandidates = [];
    this._pendingRemoteCandidates = [];
    this._remoteDescSet = false;

    this._micStream = null;
    this._micTrack = null;
    this._audioCtx = null;
    this._gainNode = null;
    this._audioSender = null;
    this._hasSendRecv = false;
    this._talking = false;
    this._handsFree = false;
    this._muted = true; // Browser autoplay policy starts muted; tap unmute or talk unmutes
    this._micVolume = 100;
    this._micLocked = false;
    this._state = "idle"; // idle | connecting | live | error
    this._statusText = "Connecting…";
    this._reconnectTimer = null;
    this._confirmUnlock = {};
    this._rendered = false;
  }

  static getConfigElement() {
    return document.createElement("ezviz-hp7-intercom-card-editor");
  }

  static getStubConfig() {
    return {
      entity: "",
      title: "EZVIZ Intercom",
      mic_volume: 100,
      pin_mic_volume: false,
      show_mic_slider: true,
    };
  }

  _storageKey() {
    return `ezviz_hp7_mic_vol:${this._config.entity || "default"}`;
  }

  _loadInitialMicVolume() {
    const hasConfigured =
      this._config.mic_volume !== undefined &&
      this._config.mic_volume !== null &&
      this._config.mic_volume !== "";
    const configured = clampMicVolume(this._config.mic_volume, 100);
    const pinned = Boolean(this._config.pin_mic_volume);
    this._micLocked = pinned;

    if (pinned || hasConfigured) {
      // When pinned in card settings, always honor the configured level.
      // When configured without pin, prefer any user-adjusted localStorage value
      // only if the config value hasn't changed; otherwise use configured value.
      if (pinned) {
        this._micVolume = configured;
        return;
      }
      try {
        const raw = localStorage.getItem(this._storageKey());
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.base === configured && Number.isFinite(parsed.vol)) {
            this._micVolume = clampMicVolume(parsed.vol, configured);
            this._micLocked = Boolean(parsed.locked);
            return;
          }
        }
      } catch (_e) {}
      this._micVolume = configured;
      return;
    }

    try {
      const raw = localStorage.getItem(this._storageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Number.isFinite(parsed.vol)) {
          this._micVolume = clampMicVolume(parsed.vol, 100);
          this._micLocked = Boolean(parsed.locked);
          return;
        }
      }
    } catch (_e) {}
    this._micVolume = 100;
  }

  _saveMicVolumeState() {
    if (this._config.pin_mic_volume) return;
    try {
      const base = clampMicVolume(this._config.mic_volume, 100);
      localStorage.setItem(
        this._storageKey(),
        JSON.stringify({
          vol: this._micVolume,
          locked: this._micLocked,
          base,
        })
      );
    } catch (_e) {}
  }

  setConfig(config) {
    if (!config || !config.entity) {
      throw new Error("Please specify a camera entity (e.g. entity: camera.ezviz_hp7_live)");
    }
    const prevEntity = this._config.entity;
    const prevExtras = `${this._config.door_entity}|${this._config.gate_entity}|${this._config.wdr_entity}`;
    this._config = {
      title: "",
      auto_start: true,
      confirm_unlock: true,
      mic_volume: 100,
      pin_mic_volume: false,
      show_mic_slider: true,
      ...config,
    };
    this._loadInitialMicVolume();
    this._applyGain();

    const nextExtras = `${this._config.door_entity}|${this._config.gate_entity}|${this._config.wdr_entity}`;
    if (!this._rendered || prevExtras !== nextExtras) {
      this._render();
    } else {
      this._updateStaticUi();
    }
    if (this._hass && prevEntity !== this._config.entity) {
      this._restartStream(false);
    }
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    this._updateEntityStates();
    if (first && this._rendered && this._config.auto_start !== false) {
      this._startStream(false);
    }
  }

  connectedCallback() {
    if (this._hass && !this._pc && this._config.auto_start !== false) {
      this._startStream(false);
    }
  }

  disconnectedCallback() {
    this._teardown(true);
  }

  getCardSize() {
    return 6;
  }

  // ---------------------------------------------------------------------------
  // Native HA WebRTC connection (camera/webrtc/offer + candidate + client_config)
  // ---------------------------------------------------------------------------

  async _startStream(withMic) {
    if (!this._hass || !this._config.entity) return;
    this._clearReconnect();
    this._teardown(false);

    this._setState("connecting", withMic ? "Enabling microphone…" : "Connecting…");
    const entityId = this._config.entity;

    let rtcConfig = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
    try {
      const cfg = await this._hass.callWS({
        type: "camera/webrtc/get_client_config",
        entity_id: entityId,
      });
      if (cfg && cfg.configuration) {
        rtcConfig = cfg.configuration;
      }
    } catch (_err) {
      // Fallback to default STUN config
    }

    const pc = new RTCPeerConnection(rtcConfig);
    this._pc = pc;
    this._sessionId = null;
    this._pendingCandidates = [];
    this._pendingRemoteCandidates = [];
    this._remoteDescSet = false;
    this._audioSender = null;
    this._hasSendRecv = Boolean(withMic && this._micTrack);

    const mediaStream = new MediaStream();
    const videoEl = this.shadowRoot.getElementById("video");
    if (videoEl) {
      videoEl.srcObject = mediaStream;
      videoEl.muted = this._muted;
    }

    pc.ontrack = (ev) => {
      if (ev.streams && ev.streams[0]) {
        ev.streams[0].getTracks().forEach((t) => mediaStream.addTrack(t));
      } else if (ev.track) {
        mediaStream.addTrack(ev.track);
      }
      if (videoEl) {
        videoEl.play().catch(() => {});
      }
    };

    pc.onicecandidate = (ev) => {
      if (this._pc !== pc || !ev.candidate || !ev.candidate.candidate) return;
      const candObj = ev.candidate.toJSON
        ? ev.candidate.toJSON()
        : {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
          };
      if (this._sessionId && this._remoteDescSet) {
        this._sendCandidate(candObj);
      } else {
        this._pendingCandidates.push(candObj);
      }
    };

    pc.onconnectionstatechange = () => {
      if (this._pc !== pc) return;
      const st = pc.connectionState;
      if (st === "connected") {
        this._setState("live", this._talking ? "Talking" : "Live");
      } else if (st === "failed" || st === "disconnected") {
        this._setState("error", "Reconnecting…");
        this._scheduleReconnect();
      }
    };

    // Video: receive only
    pc.addTransceiver("video", { direction: "recvonly" });

    // Audio (doorbell -> browser): receive only
    pc.addTransceiver("audio", { direction: "recvonly" });

    // Backchannel audio (browser mic -> doorbell): separate sendonly transceiver,
    // which go2rtc pairs cleanly with our RTSP ONVIF backchannel track.
    if (this._hasSendRecv && this._micTrack) {
      const tx = pc.addTransceiver(this._micTrack, { direction: "sendonly" });
      this._audioSender = tx.sender;
      if (!this._talking) {
        // Keep backchannel silent until the user presses Talk
        this._audioSender.replaceTrack(null).catch(() => {});
      }
    }

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      this._unsubOffer = await this._hass.connection.subscribeMessage(
        (msg) => this._onSignalingMessage(pc, msg),
        {
          type: "camera/webrtc/offer",
          entity_id: entityId,
          offer: offer.sdp,
        }
      );
    } catch (err) {
      if (this._pc !== pc) return;
      this._setState("error", err?.message || "WebRTC offer failed");
      this._scheduleReconnect();
    }
  }

  async _onSignalingMessage(pc, msg) {
    if (this._pc !== pc) return;
    if (msg.type === "session" && msg.session_id) {
      this._sessionId = msg.session_id;
    } else if (msg.type === "answer" && msg.answer) {
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: msg.answer });
        this._remoteDescSet = true;
        const queuedLocal = this._pendingCandidates.splice(0);
        for (const c of queuedLocal) {
          this._sendCandidate(c);
        }
        const queuedRemote = this._pendingRemoteCandidates.splice(0);
        for (const rc of queuedRemote) {
          await this._addRemoteCandidate(pc, rc);
        }
      } catch (err) {
        this._setState("error", "SDP answer error");
        this._scheduleReconnect();
      }
    } else if (msg.type === "candidate" && msg.candidate) {
      if (this._remoteDescSet) {
        await this._addRemoteCandidate(pc, msg.candidate);
      } else {
        this._pendingRemoteCandidates.push(msg.candidate);
      }
    } else if (msg.type === "error") {
      this._setState("error", msg.message || "Stream error");
      this._scheduleReconnect();
    }
  }

  async _addRemoteCandidate(pc, cand) {
    if (!cand || !cand.candidate) return;
    const normalized =
      cand.sdpMid == null && cand.sdpMLineIndex == null
        ? { ...cand, sdpMLineIndex: 0 }
        : cand;
    try {
      await pc.addIceCandidate(normalized);
    } catch (_err) {
      // Ignore late/stale candidates
    }
  }

  _sendCandidate(candidate) {
    if (!this._hass || !this._sessionId) return;
    this._hass
      .callWS({
        type: "camera/webrtc/candidate",
        entity_id: this._config.entity,
        session_id: this._sessionId,
        candidate,
      })
      .catch(() => {});
  }

  _scheduleReconnect() {
    this._clearReconnect();
    this._reconnectTimer = setTimeout(() => {
      if (this.isConnected) {
        this._startStream(this._hasSendRecv);
      }
    }, 3000);
  }

  _clearReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _restartStream(withMic) {
    this._startStream(withMic);
  }

  _teardown(releaseMic) {
    this._clearReconnect();
    if (this._unsubOffer) {
      try {
        this._unsubOffer();
      } catch (_e) {}
      this._unsubOffer = null;
    }
    if (this._pc) {
      try {
        this._pc.onicecandidate = null;
        this._pc.onconnectionstatechange = null;
        this._pc.ontrack = null;
        this._pc.close();
      } catch (_e) {}
      this._pc = null;
    }
    this._sessionId = null;
    this._pendingCandidates = [];
    this._pendingRemoteCandidates = [];
    this._audioSender = null;

    if (releaseMic) {
      this._talking = false;
      this._handsFree = false;
      this._hasSendRecv = false;
      if (this._micTrack) {
        try {
          this._micTrack.stop();
        } catch (_e) {}
        this._micTrack = null;
      }
      if (this._micStream) {
        this._micStream.getTracks().forEach((t) => t.stop());
        this._micStream = null;
      }
      if (this._audioCtx) {
        try {
          this._audioCtx.close();
        } catch (_e) {}
        this._audioCtx = null;
        this._gainNode = null;
      }
      this._updateTalkUi();
    }
  }

  // ---------------------------------------------------------------------------
  // Microphone / GainNode / Push-to-Talk Controls
  // ---------------------------------------------------------------------------

  _applyGain() {
    if (this._gainNode && this._audioCtx) {
      try {
        this._gainNode.gain.setTargetAtTime(
          this._micVolume / 100,
          this._audioCtx.currentTime,
          0.015
        );
      } catch (_e) {
        this._gainNode.gain.value = this._micVolume / 100;
      }
    }
  }

  async _ensureMicTrack() {
    if (this._micTrack && this._micTrack.readyState === "live") {
      if (this._audioCtx && this._audioCtx.state === "suspended") {
        await this._audioCtx.resume().catch(() => {});
      }
      this._applyGain();
      return true;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this._setState("error", "Mic requires HTTPS");
      return false;
    }
    try {
      this._micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      const rawTrack = this._micStream.getAudioTracks()[0] || null;
      if (!rawTrack) return false;

      // Route mic through Web Audio GainNode + soft limiter so the user's
      // Mic Volume slider (0-300%) works cleanly without digital clipping.
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        try {
          const ctx = new AudioCtx();
          if (ctx.state === "suspended") {
            await ctx.resume();
          }
          const src = ctx.createMediaStreamSource(this._micStream);
          const gain = ctx.createGain();
          gain.gain.value = this._micVolume / 100;
          const limiter = ctx.createDynamicsCompressor();
          limiter.threshold.value = -6;
          limiter.knee.value = 12;
          limiter.ratio.value = 12;
          limiter.attack.value = 0.003;
          limiter.release.value = 0.1;
          const dest = ctx.createMediaStreamDestination();
          src.connect(gain);
          gain.connect(limiter);
          limiter.connect(dest);
          this._audioCtx = ctx;
          this._gainNode = gain;
          this._micTrack = dest.stream.getAudioTracks()[0] || rawTrack;
          return true;
        } catch (_err) {
          // Fall back to raw mic track if Web Audio is restricted
        }
      }

      this._micTrack = rawTrack;
      return true;
    } catch (err) {
      this._setState("error", "Microphone denied");
      return false;
    }
  }

  async _beginTalking() {
    if (this._talking) return;
    // Unmute doorbell speaker audio automatically when user starts talking
    if (this._muted) {
      this._setMuted(false);
    }
    const ok = await this._ensureMicTrack();
    if (!ok) return;

    this._talking = true;
    this._updateTalkUi();

    if (this._hasSendRecv && this._audioSender && this._pc?.connectionState === "connected") {
      try {
        this._micTrack.enabled = true;
        await this._audioSender.replaceTrack(this._micTrack);
        this._setState("live", "Talking");
        return;
      } catch (_err) {
        // Fall through to full sendonly reconnect
      }
    }
    // Upgrade connection to include sendonly backchannel with mic active
    await this._startStream(true);
  }

  async _endTalking() {
    if (!this._talking) return;
    this._talking = false;
    this._handsFree = false;
    this._updateTalkUi();
    if (this._audioSender) {
      try {
        // replaceTrack(null) stops outgoing RTP completely so Cloud TTS auto-closes
        await this._audioSender.replaceTrack(null);
      } catch (_err) {}
    }
    if (this._state === "live") {
      this._setState("live", "Live");
    }
  }

  async _toggleHandsFree() {
    if (this._handsFree) {
      await this._endTalking();
    } else {
      this._handsFree = true;
      await this._beginTalking();
    }
  }

  _setMuted(muted) {
    this._muted = muted;
    const videoEl = this.shadowRoot.getElementById("video");
    if (videoEl) {
      videoEl.muted = muted;
      if (!muted) videoEl.play().catch(() => {});
    }
    const btn = this.shadowRoot.getElementById("btn-mute");
    if (btn) {
      btn.setAttribute("aria-pressed", String(!muted));
      btn.title = muted ? "Unmute doorbell audio" : "Mute doorbell audio";
      btn.innerHTML = muted ? this._iconVolumeOff() : this._iconVolumeOn();
    }
  }

  _setMicVolume(value) {
    if (this._micLocked) return;
    this._micVolume = clampMicVolume(value, 100);
    this._applyGain();
    this._saveMicVolumeState();
    this._updateMicSliderUi();
  }

  _toggleMicPin() {
    if (this._config.pin_mic_volume) {
      // Pinned via card settings — keep locked at configured value
      return;
    }
    this._micLocked = !this._micLocked;
    this._saveMicVolumeState();
    this._updateMicSliderUi();
  }

  // ---------------------------------------------------------------------------
  // Optional Entity Actions (Door / Gate with double-tap safety, WDR toggle)
  // ---------------------------------------------------------------------------

  _handleUnlockClick(key, entityId, btnEl) {
    if (!this._hass || !entityId) return;
    if (this._config.confirm_unlock !== false) {
      if (!this._confirmUnlock[key]) {
        this._confirmUnlock[key] = setTimeout(() => {
          delete this._confirmUnlock[key];
          btnEl.classList.remove("confirm");
          btnEl.querySelector(".lbl").textContent = key === "door" ? "Unlock Door" : "Unlock Gate";
        }, 3000);
        btnEl.classList.add("confirm");
        btnEl.querySelector(".lbl").textContent = "Tap to Confirm";
        return;
      }
      clearTimeout(this._confirmUnlock[key]);
      delete this._confirmUnlock[key];
      btnEl.classList.remove("confirm");
      btnEl.querySelector(".lbl").textContent = key === "door" ? "Unlocking…" : "Opening…";
      setTimeout(() => {
        btnEl.querySelector(".lbl").textContent = key === "door" ? "Unlock Door" : "Unlock Gate";
      }, 2000);
    }
    const domain = entityId.split(".")[0];
    const service = domain === "button" ? "press" : domain === "lock" ? "unlock" : "turn_on";
    this._hass.callService(domain, service, { entity_id: entityId });
  }

  _handleWdrToggle() {
    const entityId = this._config.wdr_entity;
    if (!this._hass || !entityId) return;
    this._hass.callService("switch", "toggle", { entity_id: entityId });
  }

  // ---------------------------------------------------------------------------
  // UI Rendering
  // ---------------------------------------------------------------------------

  _setState(state, text) {
    this._state = state;
    this._statusText = text;
    const pill = this.shadowRoot?.getElementById("status-pill");
    if (pill) {
      pill.className = `pill ${state} ${this._talking ? "talking" : ""}`;
      pill.querySelector(".pill-text").textContent = text;
    }
  }

  _updateTalkUi() {
    const ptt = this.shadowRoot?.getElementById("btn-ptt");
    const hf = this.shadowRoot?.getElementById("btn-handsfree");
    if (ptt) {
      ptt.classList.toggle("active", this._talking);
      ptt.querySelector(".ptt-label").textContent = this._talking
        ? this._handsFree
          ? "Talking (Hands-Free)"
          : "Talking… Release to Stop"
        : "Hold to Talk";
    }
    if (hf) {
      hf.classList.toggle("active", this._handsFree);
      hf.setAttribute("aria-pressed", String(this._handsFree));
    }
    this._setState(this._state, this._talking ? "Talking" : this._statusText);
  }

  _updateMicSliderUi() {
    const row = this.shadowRoot?.getElementById("mic-row");
    const slider = this.shadowRoot?.getElementById("mic-slider");
    const valEl = this.shadowRoot?.getElementById("mic-val");
    const pinBtn = this.shadowRoot?.getElementById("btn-mic-pin");
    const show = this._config.show_mic_slider !== false;
    if (row) row.style.display = show ? "flex" : "none";
    if (slider) {
      slider.value = String(this._micVolume);
      slider.disabled = this._micLocked;
    }
    if (valEl) {
      valEl.textContent = `${this._micVolume}%`;
    }
    if (pinBtn) {
      const cfgPinned = Boolean(this._config.pin_mic_volume);
      pinBtn.classList.toggle("pinned", this._micLocked);
      pinBtn.disabled = cfgPinned;
      pinBtn.title = cfgPinned
        ? `Mic volume pinned at ${this._micVolume}% in card settings`
        : this._micLocked
          ? "Unpin mic volume slider"
          : "Pin current mic volume";
    }
  }

  _updateEntityStates() {
    if (!this._hass || !this._rendered) return;
    const wdrBtn = this.shadowRoot?.getElementById("btn-wdr");
    if (wdrBtn && this._config.wdr_entity) {
      const st = this._hass.states[this._config.wdr_entity];
      wdrBtn.classList.toggle("on", st?.state === "on");
    }
    const titleEl = this.shadowRoot?.getElementById("card-title");
    if (titleEl) {
      const camSt = this._hass.states[this._config.entity];
      titleEl.textContent =
        this._config.title || camSt?.attributes?.friendly_name || "EZVIZ Intercom";
    }
  }

  _updateStaticUi() {
    if (!this._rendered) return;
    const extras = this.shadowRoot.getElementById("extras");
    if (extras) {
      extras.style.display =
        this._config.door_entity || this._config.gate_entity || this._config.wdr_entity
          ? "flex"
          : "none";
    }
    this._updateMicSliderUi();
    this._updateEntityStates();
  }

  _render() {
    this._rendered = true;
    const hasDoor = Boolean(this._config.door_entity);
    const hasGate = Boolean(this._config.gate_entity);
    const hasWdr = Boolean(this._config.wdr_entity);

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        ha-card {
          overflow: hidden;
          border-radius: var(--ha-card-border-radius, 12px);
          background: var(--ha-card-background, var(--card-background-color, #1c1c1e));
          color: var(--primary-text-color, #fff);
        }
        .viewport {
          position: relative;
          width: 100%;
          aspect-ratio: 16 / 10;
          background: #000;
          overflow: hidden;
        }
        video {
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
          background: #000;
        }
        .overlay-top {
          position: absolute;
          top: 10px;
          left: 10px;
          right: 10px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          pointer-events: none;
        }
        .title {
          font-size: 13px;
          font-weight: 600;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(0, 0, 0, 0.55);
          backdrop-filter: blur(8px);
          color: #fff;
          max-width: 55%;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 12px;
          font-weight: 600;
          padding: 4px 10px;
          border-radius: 999px;
          background: rgba(0, 0, 0, 0.58);
          backdrop-filter: blur(8px);
          color: #fff;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #9ca3af;
        }
        .pill.live .dot { background: #22c55e; }
        .pill.connecting .dot { background: #f59e0b; animation: pulse 1.2s infinite; }
        .pill.error .dot { background: #ef4444; }
        .pill.talking .dot { background: #ef4444; animation: pulse 0.7s infinite; }
        .overlay-bottom {
          position: absolute;
          bottom: 10px;
          right: 10px;
          display: flex;
          gap: 6px;
        }
        .icon-btn {
          width: 36px;
          height: 36px;
          border: none;
          border-radius: 50%;
          background: rgba(0, 0, 0, 0.58);
          backdrop-filter: blur(8px);
          color: #fff;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          padding: 0;
          -webkit-tap-highlight-color: transparent;
        }
        .icon-btn:active { transform: scale(0.94); }
        .controls {
          padding: 12px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .talk-row {
          display: flex;
          gap: 8px;
          align-items: stretch;
        }
        .ptt-btn {
          flex: 1;
          min-height: 52px;
          border: none;
          border-radius: 12px;
          background: var(--primary-color, #03a9f4);
          color: #fff;
          font-size: 15px;
          font-weight: 600;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 10px;
          cursor: pointer;
          user-select: none;
          -webkit-user-select: none;
          touch-action: none;
          -webkit-tap-highlight-color: transparent;
          transition: background 0.15s ease, transform 0.1s ease, box-shadow 0.15s ease;
        }
        .ptt-btn.active {
          background: var(--error-color, #db4437);
          transform: scale(0.99);
          box-shadow: 0 0 0 4px rgba(219, 68, 55, 0.28);
        }
        .hf-btn {
          width: 52px;
          min-height: 52px;
          border: 1px solid var(--divider-color, rgba(255,255,255,0.14));
          border-radius: 12px;
          background: transparent;
          color: var(--primary-text-color, #fff);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          -webkit-tap-highlight-color: transparent;
        }
        .hf-btn.active {
          background: var(--error-color, #db4437);
          border-color: transparent;
          color: #fff;
        }
        .mic-row {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 4px 8px;
          border-radius: 10px;
          background: rgba(127, 127, 127, 0.1);
        }
        .mic-row .mic-lbl {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 12px;
          opacity: 0.82;
          white-space: nowrap;
        }
        .mic-row .mic-lbl svg {
          width: 16px;
          height: 16px;
        }
        .mic-slider {
          flex: 1;
          accent-color: var(--primary-color, #03a9f4);
          cursor: pointer;
          margin: 0;
        }
        .mic-slider:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }
        .mic-val {
          min-width: 38px;
          text-align: right;
          font-size: 12px;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
          opacity: 0.9;
        }
        .pin-btn {
          width: 28px;
          height: 28px;
          border: none;
          border-radius: 8px;
          background: transparent;
          color: var(--secondary-text-color, #9ca3af);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          padding: 0;
          -webkit-tap-highlight-color: transparent;
        }
        .pin-btn svg {
          width: 16px;
          height: 16px;
        }
        .pin-btn.pinned {
          background: var(--primary-color, #03a9f4);
          color: #fff;
        }
        .pin-btn:disabled {
          cursor: default;
          opacity: 0.9;
        }
        .extras {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
        }
        .action-btn {
          flex: 1;
          min-width: 100px;
          min-height: 40px;
          padding: 0 12px;
          border: 1px solid var(--divider-color, rgba(255,255,255,0.14));
          border-radius: 10px;
          background: transparent;
          color: var(--primary-text-color, #fff);
          font-size: 13px;
          font-weight: 500;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          cursor: pointer;
          -webkit-tap-highlight-color: transparent;
        }
        .action-btn.confirm {
          background: var(--warning-color, #f59e0b);
          border-color: transparent;
          color: #000;
          font-weight: 700;
        }
        .action-btn.on {
          background: var(--primary-color, #03a9f4);
          border-color: transparent;
          color: #fff;
        }
        svg { width: 20px; height: 20px; fill: currentColor; }
        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.35; }
        }
      </style>
      <ha-card>
        <div class="viewport">
          <video id="video" autoplay playsinline muted></video>
          <div class="overlay-top">
            <div id="card-title" class="title">EZVIZ Intercom</div>
            <div id="status-pill" class="pill connecting">
              <span class="dot"></span>
              <span class="pill-text">Connecting…</span>
            </div>
          </div>
          <div class="overlay-bottom">
            <button id="btn-mute" class="icon-btn" title="Unmute doorbell audio" aria-pressed="false">
              ${this._iconVolumeOff()}
            </button>
            <button id="btn-reconnect" class="icon-btn" title="Reconnect live stream">
              ${this._iconRefresh()}
            </button>
            <button id="btn-full" class="icon-btn" title="Fullscreen">
              ${this._iconFullscreen()}
            </button>
          </div>
        </div>
        <div class="controls">
          <div class="talk-row">
            <button id="btn-ptt" class="ptt-btn">
              ${this._iconMic()}
              <span class="ptt-label">Hold to Talk</span>
            </button>
            <button id="btn-handsfree" class="hf-btn" title="Toggle hands-free talk" aria-pressed="false">
              ${this._iconMicToggle()}
            </button>
          </div>
          <div id="mic-row" class="mic-row">
            <span class="mic-lbl">${this._iconMic()}Mic</span>
            <input id="mic-slider" class="mic-slider" type="range" min="0" max="300" step="5" value="${this._micVolume}" aria-label="Microphone volume" />
            <span id="mic-val" class="mic-val">${this._micVolume}%</span>
            <button id="btn-mic-pin" class="pin-btn" title="Pin mic volume">${this._iconPin()}</button>
          </div>
          <div id="extras" class="extras" style="display:${hasDoor || hasGate || hasWdr ? "flex" : "none"}">
            ${hasDoor ? `<button id="btn-door" class="action-btn">${this._iconLock()}<span class="lbl">Unlock Door</span></button>` : ""}
            ${hasGate ? `<button id="btn-gate" class="action-btn">${this._iconGate()}<span class="lbl">Unlock Gate</span></button>` : ""}
            ${hasWdr ? `<button id="btn-wdr" class="action-btn">${this._iconWdr()}<span class="lbl">WDR</span></button>` : ""}
          </div>
        </div>
      </ha-card>
    `;

    // Bind Push-to-Talk pointer events (works cleanly on both mouse & touch)
    const ptt = this.shadowRoot.getElementById("btn-ptt");
    ptt.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      try { ptt.setPointerCapture(e.pointerId); } catch (_err) {}
      this._handsFree = false;
      this._beginTalking();
    });
    const release = (e) => {
      e.preventDefault();
      if (!this._handsFree) {
        this._endTalking();
      }
    };
    ptt.addEventListener("pointerup", release);
    ptt.addEventListener("pointercancel", release);
    ptt.addEventListener("contextmenu", (e) => e.preventDefault());

    this.shadowRoot.getElementById("btn-handsfree").addEventListener("click", () => {
      this._toggleHandsFree();
    });
    this.shadowRoot.getElementById("btn-mute").addEventListener("click", () => {
      this._setMuted(!this._muted);
    });
    this.shadowRoot.getElementById("btn-reconnect").addEventListener("click", () => {
      this._restartStream(this._hasSendRecv);
    });
    this.shadowRoot.getElementById("btn-full").addEventListener("click", () => {
      const v = this.shadowRoot.getElementById("video");
      if (v?.requestFullscreen) v.requestFullscreen().catch(() => {});
      else if (v?.webkitEnterFullscreen) v.webkitEnterFullscreen();
    });

    const micSlider = this.shadowRoot.getElementById("mic-slider");
    micSlider.addEventListener("input", (e) => {
      this._setMicVolume(e.target.value);
    });
    this.shadowRoot.getElementById("btn-mic-pin").addEventListener("click", () => {
      this._toggleMicPin();
    });

    const doorBtn = this.shadowRoot.getElementById("btn-door");
    if (doorBtn) {
      doorBtn.addEventListener("click", () =>
        this._handleUnlockClick("door", this._config.door_entity, doorBtn)
      );
    }
    const gateBtn = this.shadowRoot.getElementById("btn-gate");
    if (gateBtn) {
      gateBtn.addEventListener("click", () =>
        this._handleUnlockClick("gate", this._config.gate_entity, gateBtn)
      );
    }
    const wdrBtn = this.shadowRoot.getElementById("btn-wdr");
    if (wdrBtn) {
      wdrBtn.addEventListener("click", () => this._handleWdrToggle());
    }

    this._updateMicSliderUi();
    this._updateEntityStates();
  }

  _iconMic() {
    return `<svg viewBox="0 0 24 24"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>`;
  }
  _iconMicToggle() {
    return `<svg viewBox="0 0 24 24"><path d="M12 2a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3m7 9c0 3.53-2.61 6.44-6 6.93V21h-2v-3.07c-3.39-.49-6-3.4-6-6.93h2a5 5 0 0 0 10 0h2m1.5-5.5L22 7l-3.5 3.5L17 9l3.5-3.5z"/></svg>`;
  }
  _iconPin() {
    return `<svg viewBox="0 0 24 24"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>`;
  }
  _iconVolumeOff() {
    return `<svg viewBox="0 0 24 24"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/></svg>`;
  }
  _iconVolumeOn() {
    return `<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>`;
  }
  _iconRefresh() {
    return `<svg viewBox="0 0 24 24"><path d="M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.75 10h-2.09A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>`;
  }
  _iconFullscreen() {
    return `<svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>`;
  }
  _iconLock() {
    return `<svg viewBox="0 0 24 24"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h2c0-1.66 1.34-3 3-3s3 1.34 3 3v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z"/></svg>`;
  }
  _iconGate() {
    return `<svg viewBox="0 0 24 24"><path d="M9 6v12H7V6h2m4 0v12h-2V6h2m4 0v12h-2V6h2m4 0v12h-2V6h2M5 6v12H3V6h2m16-2H3v2h18V4m0 14H3v2h18v-2z"/></svg>`;
  }
  _iconWdr() {
    return `<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18V4a8 8 0 0 1 0 16z"/></svg>`;
  }
}

/**
 * Visual Lovelace Card Editor for EZVIZ HP7 Intercom Card.
 * Lets users pick entities and set/pin mic_volume directly in the UI.
 */
class EzvizHp7IntercomCardEditor extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._hass = null;
    this._rendered = false;
  }

  setConfig(config) {
    this._config = {
      entity: "",
      title: "",
      mic_volume: 100,
      pin_mic_volume: false,
      show_mic_slider: true,
      door_entity: "",
      gate_entity: "",
      wdr_entity: "",
      ...config,
    };
    if (!this._rendered) {
      this._render();
    } else {
      this._syncInputs();
    }
  }

  set hass(hass) {
    this._hass = hass;
  }

  _emit(patch) {
    const next = { ...this._config, ...patch };
    // Clean empty optional entity strings so YAML stays tidy
    for (const k of ["title", "door_entity", "gate_entity", "wdr_entity"]) {
      if (next[k] === "") delete next[k];
    }
    this._config = {
      entity: "",
      title: "",
      mic_volume: 100,
      pin_mic_volume: false,
      show_mic_slider: true,
      door_entity: "",
      gate_entity: "",
      wdr_entity: "",
      ...next,
    };
    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config: next },
        bubbles: true,
        composed: true,
      })
    );
  }

  _syncInputs() {
    const sr = this.shadowRoot;
    if (!sr) return;
    const setVal = (id, v) => {
      const el = sr.getElementById(id);
      if (el && el.value !== String(v ?? "")) el.value = String(v ?? "");
    };
    const setChk = (id, v) => {
      const el = sr.getElementById(id);
      if (el) el.checked = Boolean(v);
    };
    setVal("ed-entity", this._config.entity || "");
    setVal("ed-title", this._config.title || "");
    const mv = clampMicVolume(this._config.mic_volume, 100);
    setVal("ed-mic-vol", mv);
    const lbl = sr.getElementById("ed-mic-vol-lbl");
    if (lbl) lbl.textContent = `${mv}%`;
    setChk("ed-pin-mic", this._config.pin_mic_volume);
    setChk("ed-show-mic", this._config.show_mic_slider !== false);
    setVal("ed-door", this._config.door_entity || "");
    setVal("ed-gate", this._config.gate_entity || "");
    setVal("ed-wdr", this._config.wdr_entity || "");
  }

  _render() {
    this._rendered = true;
    const mv = clampMicVolume(this._config.mic_volume, 100);
    this.shadowRoot.innerHTML = `
      <style>
        .form {
          display: flex;
          flex-direction: column;
          gap: 12px;
          padding: 4px 0;
          color: var(--primary-text-color);
          font-family: var(--paper-font-body1_-_font-family, inherit);
        }
        .field {
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        label {
          font-size: 13px;
          font-weight: 500;
          opacity: 0.9;
        }
        input[type="text"] {
          padding: 8px 10px;
          border-radius: 8px;
          border: 1px solid var(--divider-color, rgba(127,127,127,0.35));
          background: var(--card-background-color, transparent);
          color: var(--primary-text-color);
          font-size: 14px;
        }
        .slider-row {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .slider-row input[type="range"] {
          flex: 1;
          accent-color: var(--primary-color, #03a9f4);
        }
        .slider-val {
          min-width: 44px;
          text-align: right;
          font-weight: 600;
          font-size: 13px;
        }
        .chk {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 13px;
          cursor: pointer;
        }
        .hint {
          font-size: 12px;
          opacity: 0.7;
        }
      </style>
      <div class="form">
        <div class="field">
          <label for="ed-entity">Camera Entity (required)</label>
          <input id="ed-entity" type="text" placeholder="camera.kukhnia_domofon_live" />
        </div>
        <div class="field">
          <label for="ed-title">Card Title</label>
          <input id="ed-title" type="text" placeholder="Doorbell" />
        </div>
        <div class="field">
          <label for="ed-mic-vol">Microphone Volume Level (0–300%)</label>
          <div class="slider-row">
            <input id="ed-mic-vol" type="range" min="0" max="300" step="5" value="${mv}" />
            <span id="ed-mic-vol-lbl" class="slider-val">${mv}%</span>
          </div>
          <span class="hint">100% = normal mic level; 150–250% boosts quiet microphones with a built-in soft limiter.</span>
        </div>
        <label class="chk">
          <input id="ed-pin-mic" type="checkbox" />
          <span>Pin mic volume to this level (locks the on-card slider)</span>
        </label>
        <label class="chk">
          <input id="ed-show-mic" type="checkbox" />
          <span>Show mic volume slider on card</span>
        </label>
        <div class="field">
          <label for="ed-door">Unlock Door Entity (optional)</label>
          <input id="ed-door" type="text" placeholder="button.kukhnia_domofon_unlock_door" />
        </div>
        <div class="field">
          <label for="ed-gate">Unlock Gate Entity (optional)</label>
          <input id="ed-gate" type="text" placeholder="button.kukhnia_domofon_unlock_gate" />
        </div>
        <div class="field">
          <label for="ed-wdr">WDR Switch Entity (optional)</label>
          <input id="ed-wdr" type="text" placeholder="switch.kukhnia_domofon_wide_dynamic_range" />
        </div>
      </div>
    `;

    const sr = this.shadowRoot;
    const bindText = (id, key) => {
      sr.getElementById(id).addEventListener("change", (e) => {
        this._emit({ [key]: e.target.value.trim() });
      });
    };
    bindText("ed-entity", "entity");
    bindText("ed-title", "title");
    bindText("ed-door", "door_entity");
    bindText("ed-gate", "gate_entity");
    bindText("ed-wdr", "wdr_entity");

    const volEl = sr.getElementById("ed-mic-vol");
    const volLbl = sr.getElementById("ed-mic-vol-lbl");
    volEl.addEventListener("input", (e) => {
      const v = clampMicVolume(e.target.value, 100);
      volLbl.textContent = `${v}%`;
      this._emit({ mic_volume: v });
    });

    sr.getElementById("ed-pin-mic").addEventListener("change", (e) => {
      this._emit({ pin_mic_volume: e.target.checked });
    });
    sr.getElementById("ed-show-mic").addEventListener("change", (e) => {
      this._emit({ show_mic_slider: e.target.checked });
    });

    this._syncInputs();
  }
}

if (!customElements.get("ezviz-hp7-intercom-card")) {
  customElements.define("ezviz-hp7-intercom-card", EzvizHp7IntercomCard);
}
if (!customElements.get("ezviz-hp7-intercom-card-editor")) {
  customElements.define("ezviz-hp7-intercom-card-editor", EzvizHp7IntercomCardEditor);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "ezviz-hp7-intercom-card")) {
  window.customCards.push({
    type: "ezviz-hp7-intercom-card",
    name: "EZVIZ HP7 Intercom Card",
    description: "Native WebRTC live view + Push-to-Talk two-way audio for EZVIZ HP7/CP7",
    preview: false,
  });
}

console.info(
  `%c EZVIZ-HP7-INTERCOM-CARD %c v${CARD_VERSION} `,
  "background:#03a9f4;color:#fff;font-weight:700",
  "background:#222;color:#fff"
);
