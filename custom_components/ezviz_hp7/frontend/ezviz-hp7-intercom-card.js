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
 *   mic_volume: 100              # 0-200 (%), 100% = calibrated 0.25x gain
 *   pin_mic_volume: false        # true = pin to mic_volume & lock slider
 *   show_mic_slider: true        # false = hide mic slider on card
 *   speaker_volume: 100          # 0-300 (%), 100% = calibrated 2.0x boost
 *   pin_speaker_volume: false    # true = pin to speaker_volume & lock slider
 *   show_speaker_slider: true    # false = hide doorbell volume slider
 *   door_entity: button.kukhnia_domofon_unlock_door        # optional
 *   gate_entity: button.kukhnia_domofon_unlock_gate        # optional
 *   wdr_entity: switch.kukhnia_domofon_wide_dynamic_range  # optional
 *   night_vision_entity: select.kukhnia_domofon_night_vision_mode # optional
 */

const CARD_VERSION = "0.20.0";
// Calibrated gain references:
// - Mic 100% = 0.25x linear gain (sweet spot for the HP7 doorbell speaker).
// - Doorbell 100% = 2.0x linear gain (boosts quiet doorbell mic; up to 300% = 6.0x with limiter).
const MIC_GAIN_REF = 0.25;
const SPEAKER_GAIN_REF = 2.0;
const MAX_MIC_PCT = 200;
const MAX_SPEAKER_PCT = 300;

function maxPctFor(kind) {
  return kind === "speaker" ? MAX_SPEAKER_PCT : MAX_MIC_PCT;
}

function clampVolume(val, fallback = 100, maxPct = MAX_MIC_PCT) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(maxPct, Math.round(n)));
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
    this._appMicSessionId = null;
    this._appMicReqId = 0;
    this._appMicPending = false;
    this._onAppMicStopped = (ev) => {
      const detail = ev?.detail || {};
      if (this._appMicSessionId && detail.session_id === this._appMicSessionId) {
        this._clearAppMicListener();
        this._appMicSessionId = null;
        this._appMicPending = false;
        this._talking = false;
        this._handsFree = false;
        this._updateTalkUi();
        if (detail.code && detail.code !== "interrupted") {
          this._setState("error", this._appMicErrorText(detail.code, detail.message));
        } else if (this._pc?.connectionState === "connected") {
          this._setState("live", "Live");
        }
      }
    };
    this._talking = false;
    this._handsFree = false;
    this._muted = true; // Browser autoplay policy starts muted; tap unmute or talk unmutes

    this._playbackCtx = null;
    this._playbackSource = null;
    this._playbackGain = null;
    this._playbackTrackId = null;

    this._micVolume = 100;
    this._micLocked = false;
    this._speakerVolume = 100;
    this._speakerLocked = false;
    this._dragUntil = { mic: 0, speaker: 0 };
    this._syncTimers = { mic: null, speaker: null };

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
      speaker_volume: 100,
      pin_speaker_volume: false,
      show_speaker_slider: true,
    };
  }

  _storageKey(kind) {
    return `ezviz_hp7_${kind}_vol:${this._config.entity || "default"}`;
  }

  _resolveVolumeEntity(kind) {
    const explicit = this._config[`${kind}_volume_entity`];
    if (explicit) return explicit;
    if (!this._hass?.states || !this._config.entity) return null;
    const cam = this._config.entity;
    const base = cam.replace(/^camera\./, "").replace(/_live$/, "");
    const candidate = `number.${base}_intercom_${kind}_volume`;
    return this._hass.states[candidate] ? candidate : null;
  }

  _loadInitialVolume(kind) {
    const cfgKey = `${kind}_volume`;
    const pinKey = `pin_${kind}_volume`;
    const volField = kind === "mic" ? "_micVolume" : "_speakerVolume";
    const lockField = kind === "mic" ? "_micLocked" : "_speakerLocked";

    const maxPct = maxPctFor(kind);
    const rawCfg = this._config[cfgKey];
    const hasConfigured = rawCfg !== undefined && rawCfg !== null && rawCfg !== "";
    const configured = clampVolume(rawCfg, 100, maxPct);
    const pinned = Boolean(this._config[pinKey]);
    this[lockField] = pinned;

    if (pinned) {
      this[volField] = configured;
      return;
    }

    // Prefer HA server-side entity state (cross-client persistence) if present
    const entId = this._resolveVolumeEntity(kind);
    if (entId && this._hass?.states?.[entId]) {
      const n = Number(this._hass.states[entId].state);
      if (Number.isFinite(n)) {
        this[volField] = clampVolume(n, configured, maxPct);
        try {
          const raw = localStorage.getItem(this._storageKey(kind));
          if (raw) this[lockField] = Boolean(JSON.parse(raw)?.locked);
        } catch (_e) {}
        return;
      }
    }

    if (hasConfigured) {
      try {
        const raw = localStorage.getItem(this._storageKey(kind));
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.base === configured && Number.isFinite(parsed.vol)) {
            this[volField] = clampVolume(parsed.vol, configured, maxPct);
            this[lockField] = Boolean(parsed.locked);
            return;
          }
        }
      } catch (_e) {}
      this[volField] = configured;
      return;
    }

    try {
      const raw = localStorage.getItem(this._storageKey(kind));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Number.isFinite(parsed.vol)) {
          this[volField] = clampVolume(parsed.vol, 100, maxPct);
          this[lockField] = Boolean(parsed.locked);
          return;
        }
      }
    } catch (_e) {}
    this[volField] = 100;
  }

  _saveVolumeState(kind, pushToHa = false, immediate = false) {
    const pinKey = `pin_${kind}_volume`;
    if (this._config[pinKey]) return;
    const vol = kind === "mic" ? this._micVolume : this._speakerVolume;
    const locked = kind === "mic" ? this._micLocked : this._speakerLocked;
    try {
      const base = clampVolume(this._config[`${kind}_volume`], 100, maxPctFor(kind));
      localStorage.setItem(
        this._storageKey(kind),
        JSON.stringify({ vol, locked, base })
      );
    } catch (_e) {}

    if (pushToHa) {
      const entId = this._resolveVolumeEntity(kind);
      if (entId && this._hass) {
        if (this._syncTimers[kind]) {
          clearTimeout(this._syncTimers[kind]);
          this._syncTimers[kind] = null;
        }
        const send = () => {
          this._syncTimers[kind] = null;
          const domain = entId.split(".")[0];
          const cur = kind === "mic" ? this._micVolume : this._speakerVolume;
          this._hass
            .callService(domain, "set_value", { entity_id: entId, value: cur })
            .catch(() => {});
        };
        if (immediate) {
          send();
        } else {
          this._syncTimers[kind] = setTimeout(send, 160);
        }
      }
    }
  }

  setConfig(config) {
    if (!config || !config.entity) {
      throw new Error("Please specify a camera entity (e.g. entity: camera.ezviz_hp7_live)");
    }
    const prevEntity = this._config.entity;
    const prevExtras = `${this._config.door_entity}|${this._config.gate_entity}|${this._config.wdr_entity}|${this._config.night_vision_entity}`;
    this._config = {
      title: "",
      auto_start: true,
      confirm_unlock: true,
      mic_volume: 100,
      pin_mic_volume: false,
      show_mic_slider: true,
      speaker_volume: 100,
      pin_speaker_volume: false,
      show_speaker_slider: true,
      ...config,
    };
    this._loadInitialVolume("mic");
    this._loadInitialVolume("speaker");
    this._applyGain();
    this._applySpeakerVolume();

    const nextExtras = `${this._config.door_entity}|${this._config.gate_entity}|${this._config.wdr_entity}|${this._config.night_vision_entity}`;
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
    for (const k of ["mic", "speaker"]) {
      if (this._syncTimers[k]) {
        clearTimeout(this._syncTimers[k]);
        this._syncTimers[k] = null;
      }
    }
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
      this._applySpeakerVolume();
    }

    pc.ontrack = (ev) => {
      // Minimize browser WebRTC playout / jitter buffer delay (Chrome/WebView)
      if (ev.receiver) {
        try {
          if ("playoutDelayHint" in ev.receiver) ev.receiver.playoutDelayHint = 0;
          if ("jitterBufferTarget" in ev.receiver) ev.receiver.jitterBufferTarget = 0;
        } catch (_e) {}
      }
      if (ev.streams && ev.streams[0]) {
        ev.streams[0].getTracks().forEach((t) => mediaStream.addTrack(t));
      } else if (ev.track) {
        mediaStream.addTrack(ev.track);
      }
      if (videoEl) {
        videoEl.play().catch(() => {});
      }
      if (ev.track?.kind === "audio" || mediaStream.getAudioTracks().length > 0) {
        this._applySpeakerVolume();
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
    this._teardownPlaybackAudio();

    if (releaseMic) {
      this._stopAppMic();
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
  // Microphone / Companion App Native HTTP Mic / Push-to-Talk Controls
  // ---------------------------------------------------------------------------

  _getExternalApp() {
    return this._hass?.auth?.external || null;
  }

  _useAppMicrophone() {
    const hasBrowserMic = Boolean(
      window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia
    );
    const ext = this._getExternalApp();
    return !hasBrowserMic && Boolean(ext?.config?.webrtc?.hasCameraMicrophoneStream);
  }

  _clearAppMicListener() {
    window.removeEventListener("webrtc-stream-stopped", this._onAppMicStopped);
  }

  _appMicErrorText(code, message) {
    switch (code) {
      case "microphone_denied":
        return "Microphone denied";
      case "server_unavailable":
        return "Server unavailable";
      case "signaling_failed":
        return "Mic signaling failed";
      case "connection_failed":
        return "Mic connection failed";
      case "timeout":
        return "Mic timed out";
      default:
        return message || "Mic error";
    }
  }

  async _startAppMic() {
    const ext = this._getExternalApp();
    if (!ext || !this._config.entity) {
      this._setState("error", "Mic requires HTTPS");
      return;
    }
    const reqId = ++this._appMicReqId;
    this._appMicPending = true;
    this._talking = true;
    this._updateTalkUi();
    this._setState("connecting", "Connecting mic…");

    try {
      const res = await ext.sendMessage({
        type: "webrtc/stream/start",
        payload: {
          stream_type: "microphone",
          entity_id: this._config.entity,
        },
      });
      const sessionId = res?.session_id;
      if (reqId !== this._appMicReqId || !this._talking) {
        if (sessionId) {
          ext.fireMessage({
            type: "webrtc/stream/stop",
            payload: { session_id: sessionId },
          });
        }
        return;
      }
      this._appMicPending = false;
      this._appMicSessionId = sessionId;
      window.addEventListener("webrtc-stream-stopped", this._onAppMicStopped);
      this._setState("live", "Talking");
    } catch (err) {
      if (reqId !== this._appMicReqId) return;
      this._appMicPending = false;
      this._appMicSessionId = null;
      this._talking = false;
      this._handsFree = false;
      this._updateTalkUi();
      this._setState("error", this._appMicErrorText(err?.code, err?.message));
    }
  }

  _stopAppMic() {
    this._appMicReqId++;
    this._appMicPending = false;
    const sid = this._appMicSessionId;
    if (sid) {
      this._appMicSessionId = null;
      this._clearAppMicListener();
      const ext = this._getExternalApp();
      if (ext) {
        try {
          ext.fireMessage({
            type: "webrtc/stream/stop",
            payload: { session_id: sid },
          });
        } catch (_e) {}
      }
    }
  }

  _hasServerMicGain() {
    return Boolean(this._resolveVolumeEntity("mic"));
  }

  _micLinearGain() {
    // When bound to the HP7 integration's intercom_mic_volume entity, the
    // server applies calibrated gain (100% = 0.25x) in talk.py for ALL paths
    // (browser WebRTC + Companion App native HTTP mic), so keep browser gain
    // at unity to avoid double attenuation.
    if (this._hasServerMicGain()) {
      return 1.0;
    }
    return (this._micVolume / 100) * MIC_GAIN_REF;
  }

  _applyGain() {
    if (this._gainNode && this._audioCtx) {
      const target = this._micLinearGain();
      try {
        this._gainNode.gain.setTargetAtTime(
          target,
          this._audioCtx.currentTime,
          0.015
        );
      } catch (_e) {
        this._gainNode.gain.value = target;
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
      this._setState("error", "Mic needs HTTPS or HA app");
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
          gain.gain.value = this._micLinearGain();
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

    // Native HA Companion App microphone path (works over plain local HTTP!)
    if (this._useAppMicrophone()) {
      await this._startAppMic();
      return;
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
    if (!this._talking && !this._appMicSessionId && !this._appMicPending) return;
    this._talking = false;
    this._handsFree = false;
    this._updateTalkUi();
    this._stopAppMic();
    if (this._audioSender) {
      try {
        // replaceTrack(null) stops outgoing RTP completely so Cloud TTS auto-closes
        await this._audioSender.replaceTrack(null);
      } catch (_err) {}
    }
    if (this._pc?.connectionState === "connected") {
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

  _teardownPlaybackAudio() {
    if (this._playbackCtx) {
      try {
        this._playbackCtx.close();
      } catch (_e) {}
    }
    this._playbackCtx = null;
    this._playbackSource = null;
    this._playbackGain = null;
    this._playbackTrackId = null;
  }

  _applySpeakerVolume() {
    const videoEl = this.shadowRoot?.getElementById("video");
    if (!videoEl) return;

    const eff = this._muted ? 0 : this._speakerVolume;
    if (eff <= 0) {
      videoEl.muted = true;
      if (this._playbackGain && this._playbackCtx) {
        try {
          this._playbackGain.gain.setTargetAtTime(0, this._playbackCtx.currentTime, 0.015);
        } catch (_e) {
          this._playbackGain.gain.value = 0;
        }
      }
      return;
    }

    const linearGain = (eff / 100) * SPEAKER_GAIN_REF;
    if (linearGain <= 1.0) {
      // Native <video> volume up to 1.0x linear gain (0-50% on calibrated scale)
      if (this._playbackGain && this._playbackCtx) {
        try {
          this._playbackGain.gain.setTargetAtTime(0, this._playbackCtx.currentTime, 0.015);
        } catch (_e) {
          this._playbackGain.gain.value = 0;
        }
      }
      try {
        videoEl.volume = linearGain;
      } catch (_e) {}
      videoEl.muted = false;
      videoEl.play().catch(() => {});
      return;
    }

    // Boost (>1.0x linear gain, i.e. 55-300% on calibrated scale = 1.1x-6.0x):
    // route remote WebRTC audio track through Web Audio GainNode + soft limiter
    // while keeping <video> muted (satisfies Chrome's remote MediaStream decoding
    // requirement without double playback).
    const stream = videoEl.srcObject;
    const audioTrack = stream?.getAudioTracks?.()?.[0] || null;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!audioTrack || !AudioCtx) {
      try {
        videoEl.volume = 1.0;
      } catch (_e) {}
      videoEl.muted = false;
      videoEl.play().catch(() => {});
      return;
    }

    try {
      if (!this._playbackCtx || this._playbackTrackId !== audioTrack.id) {
        this._teardownPlaybackAudio();
        const ctx = new AudioCtx();
        const src = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
        const gain = ctx.createGain();
        gain.gain.value = linearGain;
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -8;
        limiter.knee.value = 14;
        limiter.ratio.value = 10;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.12;
        src.connect(gain);
        gain.connect(limiter);
        limiter.connect(ctx.destination);
        this._playbackCtx = ctx;
        this._playbackSource = src;
        this._playbackGain = gain;
        this._playbackTrackId = audioTrack.id;
      }
      if (this._playbackCtx.state === "suspended") {
        this._playbackCtx.resume().catch(() => {});
      }
      try {
        this._playbackGain.gain.setTargetAtTime(
          linearGain,
          this._playbackCtx.currentTime,
          0.015
        );
      } catch (_e) {
        this._playbackGain.gain.value = linearGain;
      }
      videoEl.muted = true;
      videoEl.play().catch(() => {});
    } catch (_err) {
      try {
        videoEl.volume = 1.0;
      } catch (_e) {}
      videoEl.muted = false;
      videoEl.play().catch(() => {});
    }
  }

  _setMuted(muted) {
    this._muted = muted;
    if (!muted && this._speakerVolume === 0 && !this._speakerLocked) {
      this._speakerVolume = 50;
      this._saveVolumeState("speaker", true, true);
      this._updateVolumeSlidersUi();
    }
    this._applySpeakerVolume();
    const btn = this.shadowRoot?.getElementById("btn-mute");
    if (btn) {
      btn.setAttribute("aria-pressed", String(!muted));
      btn.title = muted ? "Unmute doorbell audio" : "Mute doorbell audio";
      btn.innerHTML = muted ? this._iconVolumeOff() : this._iconVolumeOn();
    }
  }

  _setMicVolume(value, immediate = false) {
    if (this._micLocked) return;
    this._dragUntil.mic = Date.now() + 1500;
    this._micVolume = clampVolume(value, 100, MAX_MIC_PCT);
    this._applyGain();
    this._saveVolumeState("mic", true, immediate);
    this._updateVolumeSlidersUi();
  }

  _toggleMicPin() {
    if (this._config.pin_mic_volume) return;
    this._micLocked = !this._micLocked;
    this._saveVolumeState("mic", false);
    this._updateVolumeSlidersUi();
  }

  _setSpeakerVolume(value, immediate = false) {
    if (this._speakerLocked) return;
    this._dragUntil.speaker = Date.now() + 1500;
    this._speakerVolume = clampVolume(value, 100, MAX_SPEAKER_PCT);
    if (this._speakerVolume > 0 && this._muted) {
      this._muted = false;
      const btn = this.shadowRoot?.getElementById("btn-mute");
      if (btn) {
        btn.setAttribute("aria-pressed", "true");
        btn.title = "Mute doorbell audio";
        btn.innerHTML = this._iconVolumeOn();
      }
    }
    this._applySpeakerVolume();
    this._saveVolumeState("speaker", true, immediate);
    this._updateVolumeSlidersUi();
  }

  _toggleSpeakerPin() {
    if (this._config.pin_speaker_volume) return;
    this._speakerLocked = !this._speakerLocked;
    this._saveVolumeState("speaker", false);
    this._updateVolumeSlidersUi();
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

  _handleNightVisionToggle() {
    const entityId = this._config.night_vision_entity;
    if (!this._hass || !entityId) return;
    const domain = entityId.split(".")[0];
    if (domain === "select") {
      const cur = (this._hass.states[entityId]?.state || "auto").toLowerCase();
      // Cycle Auto -> Day (Color) -> Night (IR) -> Auto
      const order = ["auto", "day", "night"];
      const next = order[(order.indexOf(cur) + 1) % order.length];
      this._hass.callService("select", "select_option", {
        entity_id: entityId,
        option: next,
      });
    } else {
      this._hass.callService(domain, "toggle", { entity_id: entityId });
    }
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
      hf.title = this._handsFree ? "End hands-free call" : "Start hands-free call";
      hf.innerHTML = this._handsFree ? this._iconCallEnd() : this._iconCallStart();
    }
    this._setState(this._state, this._talking ? "Talking" : this._statusText);
  }

  _updateVolumeSlidersUi() {
    const updateOne = (kind, vol, locked, show, cfgPinned, label) => {
      const row = this.shadowRoot?.getElementById(`${kind}-row`);
      const slider = this.shadowRoot?.getElementById(`${kind}-slider`);
      const valEl = this.shadowRoot?.getElementById(`${kind}-val`);
      const pinBtn = this.shadowRoot?.getElementById(`btn-${kind}-pin`);
      if (row) row.style.display = show ? "flex" : "none";
      if (slider) {
        slider.value = String(vol);
        slider.disabled = locked;
        const pct = Math.max(0, Math.min(100, (vol / maxPctFor(kind)) * 100));
        slider.style.setProperty("--vol-pct", `${pct}%`);
      }
      if (valEl) {
        valEl.textContent = `${vol}%`;
      }
      if (pinBtn) {
        pinBtn.classList.toggle("pinned", locked);
        pinBtn.disabled = cfgPinned;
        pinBtn.innerHTML = locked ? this._iconPin() : this._iconPinOutline();
        pinBtn.title = cfgPinned
          ? `${label} volume pinned at ${vol}% in card settings`
          : locked
            ? `Unpin ${label.toLowerCase()} volume slider`
            : `Pin current ${label.toLowerCase()} volume`;
      }
    };
    updateOne(
      "speaker",
      this._speakerVolume,
      this._speakerLocked,
      this._config.show_speaker_slider !== false,
      Boolean(this._config.pin_speaker_volume),
      "Doorbell"
    );
    updateOne(
      "mic",
      this._micVolume,
      this._micLocked,
      this._config.show_mic_slider !== false,
      Boolean(this._config.pin_mic_volume),
      "Mic"
    );
  }

  _updateEntityStates() {
    if (!this._hass || !this._rendered) return;
    const wdrBtn = this.shadowRoot?.getElementById("btn-wdr");
    if (wdrBtn && this._config.wdr_entity) {
      const st = this._hass.states[this._config.wdr_entity];
      wdrBtn.classList.toggle("on", st?.state === "on");
    }
    const nvBtn = this.shadowRoot?.getElementById("btn-nv");
    if (nvBtn && this._config.night_vision_entity) {
      const entId = this._config.night_vision_entity;
      const st = this._hass.states[entId]?.state || "";
      const domain = entId.split(".")[0];
      if (domain === "select") {
        const mode = st.toLowerCase();
        const iconName =
          mode === "day"
            ? "mdi:white-balance-sunny"
            : mode === "night"
              ? "mdi:weather-night"
              : "mdi:brightness-auto";
        const label =
          mode === "day" ? "Day" : mode === "night" ? "Night" : "Auto IR";
        nvBtn.classList.toggle("on", mode === "day" || mode === "night");
        const iconEl = nvBtn.querySelector("ha-icon");
        if (iconEl && iconEl.getAttribute("icon") !== iconName) {
          iconEl.setAttribute("icon", iconName);
        }
        const lblEl = nvBtn.querySelector(".lbl");
        if (lblEl) lblEl.textContent = label;
      } else {
        const isOn = st === "on";
        nvBtn.classList.toggle("on", isOn);
        const lblEl = nvBtn.querySelector(".lbl");
        if (lblEl) lblEl.textContent = isOn ? "IR On" : "IR Off";
      }
    }
    const titleEl = this.shadowRoot?.getElementById("card-title");
    if (titleEl) {
      const camSt = this._hass.states[this._config.entity];
      titleEl.textContent =
        this._config.title || camSt?.attributes?.friendly_name || "EZVIZ Intercom";
    }

    // Sync cross-client volume levels from HA RestoreNumber entities unless pinned in card config
    let slidersDirty = false;
    const now = Date.now();
    const micEntId = this._resolveVolumeEntity("mic");
    if (this._config.pin_mic_volume) {
      // Keep server-side mic gain aligned with card's pinned mic_volume
      if (micEntId && this._hass.states[micEntId]) {
        const cur = Number(this._hass.states[micEntId].state);
        if (Number.isFinite(cur) && Math.round(cur) !== this._micVolume && now > this._dragUntil.mic) {
          this._dragUntil.mic = now + 2000;
          const domain = micEntId.split(".")[0];
          this._hass
            .callService(domain, "set_value", { entity_id: micEntId, value: this._micVolume })
            .catch(() => {});
        }
      }
    } else if (now > this._dragUntil.mic) {
      const st = micEntId ? this._hass.states[micEntId] : null;
      if (st) {
        const v = Number(st.state);
        if (Number.isFinite(v)) {
          const clamped = clampVolume(v, this._micVolume, MAX_MIC_PCT);
          if (clamped !== this._micVolume) {
            this._micVolume = clamped;
            this._applyGain();
            slidersDirty = true;
          }
        }
      }
    }
    if (!this._config.pin_speaker_volume && now > this._dragUntil.speaker) {
      const entId = this._resolveVolumeEntity("speaker");
      const st = entId ? this._hass.states[entId] : null;
      if (st) {
        const v = Number(st.state);
        if (Number.isFinite(v)) {
          const clamped = clampVolume(v, this._speakerVolume, MAX_SPEAKER_PCT);
          if (clamped !== this._speakerVolume) {
            this._speakerVolume = clamped;
            this._applySpeakerVolume();
            slidersDirty = true;
          }
        }
      }
    }
    if (slidersDirty) {
      this._updateVolumeSlidersUi();
    }
  }

  _updateStaticUi() {
    if (!this._rendered) return;
    const extras = this.shadowRoot.getElementById("extras");
    if (extras) {
      extras.style.display =
        this._config.door_entity ||
        this._config.gate_entity ||
        this._config.wdr_entity ||
        this._config.night_vision_entity
          ? "flex"
          : "none";
    }
    this._updateVolumeSlidersUi();
    this._updateEntityStates();
  }

  _render() {
    this._rendered = true;
    const hasDoor = Boolean(this._config.door_entity);
    const hasGate = Boolean(this._config.gate_entity);
    const hasWdr = Boolean(this._config.wdr_entity);
    const hasNv = Boolean(this._config.night_vision_entity);

    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          font-family: var(--md-ref-typeface-plain, var(--paper-font-body1_-_font-family, inherit));
        }
        ha-card {
          overflow: hidden;
          border-radius: var(--ha-card-border-radius, var(--md-sys-shape-corner-extra-large, 24px));
          background: var(--ha-card-background, var(--md-sys-color-surface-container-low, var(--card-background-color, #1a1b21)));
          color: var(--md-sys-color-on-surface, var(--primary-text-color, #e3e1e9));
          font-family: inherit;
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
        video:fullscreen,
        video:-webkit-full-screen {
          object-fit: contain !important;
          background: #000;
        }
        .overlay-top {
          position: absolute;
          top: 12px;
          left: 12px;
          right: 12px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          pointer-events: none;
        }
        .title {
          font-size: 13px;
          font-weight: 500;
          letter-spacing: 0.1px;
          padding: 5px 12px;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: rgba(18, 19, 24, 0.62);
          backdrop-filter: blur(10px);
          color: #f3f2f7;
          max-width: 58%;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 12px;
          font-weight: 500;
          padding: 5px 12px;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: rgba(18, 19, 24, 0.65);
          backdrop-filter: blur(10px);
          color: #f3f2f7;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: var(--md-sys-color-outline, #9ca3af);
        }
        .pill.live .dot { background: #4ade80; }
        .pill.connecting .dot { background: #fbbf24; animation: pulse 1.2s infinite; }
        .pill.error .dot { background: var(--md-sys-color-error, #ffb4ab); }
        .pill.talking .dot { background: var(--md-sys-color-error, #ffb4ab); animation: pulse 0.7s infinite; }
        .overlay-bottom {
          position: absolute;
          bottom: 12px;
          right: 12px;
          display: flex;
          gap: 8px;
        }
        .icon-btn {
          width: 38px;
          height: 38px;
          border: none;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: rgba(18, 19, 24, 0.64);
          backdrop-filter: blur(10px);
          color: #f3f2f7;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          padding: 0;
          -webkit-tap-highlight-color: transparent;
          transition: transform 0.12s ease, background 0.15s ease;
        }
        .icon-btn:active { transform: scale(0.92); }
        .controls {
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .talk-row {
          display: flex;
          gap: 10px;
          align-items: stretch;
        }
        .ptt-btn {
          flex: 1;
          min-height: 52px;
          border: none;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: var(--md-sys-color-primary, var(--primary-color, #03a9f4));
          color: var(--md-sys-color-on-primary, var(--text-primary-color, #fff));
          font-family: inherit;
          font-size: 15px;
          font-weight: 600;
          letter-spacing: 0.15px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 10px;
          cursor: pointer;
          user-select: none;
          -webkit-user-select: none;
          touch-action: none;
          -webkit-tap-highlight-color: transparent;
          transition: background 0.18s ease, color 0.18s ease, transform 0.1s ease, box-shadow 0.18s ease;
        }
        .ptt-btn.active {
          background: var(--md-sys-color-error, var(--error-color, #db4437));
          color: var(--md-sys-color-on-error, #fff);
          transform: scale(0.985);
          box-shadow: 0 0 0 4px color-mix(in srgb, var(--md-sys-color-error, #db4437) 30%, transparent);
        }
        .hf-btn {
          width: 52px;
          min-height: 52px;
          border: none;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: var(--md-sys-color-secondary-container, rgba(127,127,127,0.18));
          color: var(--md-sys-color-on-secondary-container, var(--primary-text-color, #fff));
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          -webkit-tap-highlight-color: transparent;
          transition: background 0.18s ease, color 0.18s ease, transform 0.1s ease;
        }
        .hf-btn:active { transform: scale(0.94); }
        .hf-btn.active {
          background: var(--md-sys-color-error, var(--error-color, #db4437));
          color: var(--md-sys-color-on-error, #fff);
        }
        .vol-row {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 6px 10px 6px 14px;
          border-radius: var(--md-sys-shape-corner-large, 16px);
          background: var(--md-sys-color-surface-container-high, var(--secondary-background-color, rgba(127, 127, 127, 0.12)));
          color: var(--md-sys-color-on-surface, var(--primary-text-color));
        }
        .vol-row .vol-lbl {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          min-width: 74px;
          font-size: 12px;
          font-weight: 500;
          color: var(--md-sys-color-on-surface-variant, var(--secondary-text-color));
          white-space: nowrap;
        }
        .vol-row .vol-lbl ha-icon {
          --mdc-icon-size: 18px;
        }
        .vol-slider {
          -webkit-appearance: none;
          appearance: none;
          flex: 1;
          height: 6px;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: linear-gradient(
            to right,
            var(--md-sys-color-primary, var(--primary-color, #03a9f4)) 0%,
            var(--md-sys-color-primary, var(--primary-color, #03a9f4)) var(--vol-pct, 50%),
            var(--md-sys-color-surface-container-highest, rgba(127, 127, 127, 0.3)) var(--vol-pct, 50%),
            var(--md-sys-color-surface-container-highest, rgba(127, 127, 127, 0.3)) 100%
          );
          cursor: pointer;
          margin: 0;
          outline: none;
        }
        .vol-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: var(--md-sys-color-primary, var(--primary-color, #03a9f4));
          border: 2px solid var(--md-sys-color-surface-container-high, var(--card-background-color, #292a2f));
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
          cursor: pointer;
          transition: transform 0.12s ease;
        }
        .vol-slider::-webkit-slider-thumb:active {
          transform: scale(1.15);
        }
        .vol-slider::-moz-range-thumb {
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: var(--md-sys-color-primary, var(--primary-color, #03a9f4));
          border: 2px solid var(--md-sys-color-surface-container-high, var(--card-background-color, #292a2f));
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
          cursor: pointer;
        }
        .vol-slider:disabled {
          opacity: 0.45;
          cursor: not-allowed;
        }
        .vol-val {
          min-width: 38px;
          text-align: right;
          font-size: 12px;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
          color: var(--md-sys-color-on-surface, var(--primary-text-color));
        }
        .pin-btn {
          width: 30px;
          height: 30px;
          border: none;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: transparent;
          color: var(--md-sys-color-on-surface-variant, var(--secondary-text-color, #9ca3af));
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          padding: 0;
          -webkit-tap-highlight-color: transparent;
          transition: background 0.15s ease, color 0.15s ease;
        }
        .pin-btn ha-icon {
          --mdc-icon-size: 16px;
        }
        .pin-btn.pinned {
          background: var(--md-sys-color-primary-container, var(--primary-color, #03a9f4));
          color: var(--md-sys-color-on-primary-container, #fff);
        }
        .pin-btn:disabled {
          cursor: default;
          opacity: 0.92;
        }
        .extras {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
        }
        .action-btn {
          flex: 1;
          min-width: 96px;
          min-height: 42px;
          padding: 0 14px;
          border: none;
          border-radius: var(--md-sys-shape-corner-full, 9999px);
          background: var(--md-sys-color-surface-container-high, var(--secondary-background-color, rgba(127,127,127,0.14)));
          color: var(--md-sys-color-on-surface, var(--primary-text-color, #fff));
          font-family: inherit;
          font-size: 13px;
          font-weight: 500;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          cursor: pointer;
          -webkit-tap-highlight-color: transparent;
          transition: background 0.16s ease, color 0.16s ease, transform 0.1s ease;
        }
        .action-btn:active { transform: scale(0.97); }
        .action-btn.confirm {
          background: var(--md-sys-color-tertiary-container, var(--warning-color, #f59e0b));
          color: var(--md-sys-color-on-tertiary-container, #000);
          font-weight: 600;
        }
        .action-btn.on {
          background: var(--md-sys-color-primary-container, var(--primary-color, #03a9f4));
          color: var(--md-sys-color-on-primary-container, #fff);
        }
        ha-icon {
          --mdc-icon-size: 20px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
        }
        .hf-btn ha-icon {
          --mdc-icon-size: 22px;
        }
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
            <button id="btn-handsfree" class="hf-btn" title="Start hands-free call" aria-pressed="false">
              ${this._iconCallStart()}
            </button>
          </div>
          <div id="speaker-row" class="vol-row">
            <span class="vol-lbl">${this._iconVolumeOn()}Doorbell</span>
            <input id="speaker-slider" class="vol-slider" type="range" min="0" max="${MAX_SPEAKER_PCT}" step="5" value="${this._speakerVolume}" aria-label="Doorbell volume" />
            <span id="speaker-val" class="vol-val">${this._speakerVolume}%</span>
            <button id="btn-speaker-pin" class="pin-btn" title="Pin doorbell volume">${this._iconPinOutline()}</button>
          </div>
          <div id="mic-row" class="vol-row">
            <span class="vol-lbl">${this._iconMic()}Mic</span>
            <input id="mic-slider" class="vol-slider" type="range" min="0" max="${MAX_MIC_PCT}" step="5" value="${this._micVolume}" aria-label="Microphone volume" />
            <span id="mic-val" class="vol-val">${this._micVolume}%</span>
            <button id="btn-mic-pin" class="pin-btn" title="Pin mic volume">${this._iconPinOutline()}</button>
          </div>
          <div id="extras" class="extras" style="display:${hasDoor || hasGate || hasWdr || hasNv ? "flex" : "none"}">
            ${hasDoor ? `<button id="btn-door" class="action-btn">${this._iconLock()}<span class="lbl">Unlock Door</span></button>` : ""}
            ${hasGate ? `<button id="btn-gate" class="action-btn">${this._iconGate()}<span class="lbl">Unlock Gate</span></button>` : ""}
            ${hasWdr ? `<button id="btn-wdr" class="action-btn">${this._iconWdr()}<span class="lbl">WDR</span></button>` : ""}
            ${hasNv ? `<button id="btn-nv" class="action-btn">${this._icon("mdi:brightness-auto")}<span class="lbl">Auto IR</span></button>` : ""}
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

    const speakerSlider = this.shadowRoot.getElementById("speaker-slider");
    speakerSlider.addEventListener("input", (e) => {
      this._setSpeakerVolume(e.target.value, false);
    });
    speakerSlider.addEventListener("change", (e) => {
      this._setSpeakerVolume(e.target.value, true);
    });
    this.shadowRoot.getElementById("btn-speaker-pin").addEventListener("click", () => {
      this._toggleSpeakerPin();
    });

    const micSlider = this.shadowRoot.getElementById("mic-slider");
    micSlider.addEventListener("input", (e) => {
      this._setMicVolume(e.target.value, false);
    });
    micSlider.addEventListener("change", (e) => {
      this._setMicVolume(e.target.value, true);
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
    const nvBtn = this.shadowRoot.getElementById("btn-nv");
    if (nvBtn) {
      nvBtn.addEventListener("click", () => this._handleNightVisionToggle());
    }

    this._updateVolumeSlidersUi();
    this._updateEntityStates();
  }

  _icon(name) {
    return `<ha-icon icon="${name}"></ha-icon>`;
  }
  _iconMic() {
    return this._icon("mdi:microphone");
  }
  _iconCallStart() {
    return this._icon("mdi:phone");
  }
  _iconCallEnd() {
    return this._icon("mdi:phone-hangup");
  }
  _iconPin() {
    return this._icon("mdi:pin");
  }
  _iconPinOutline() {
    return this._icon("mdi:pin-outline");
  }
  _iconVolumeOff() {
    return this._icon("mdi:volume-off");
  }
  _iconVolumeOn() {
    return this._icon("mdi:volume-high");
  }
  _iconRefresh() {
    return this._icon("mdi:refresh");
  }
  _iconFullscreen() {
    return this._icon("mdi:fullscreen");
  }
  _iconLock() {
    return this._icon("mdi:door-open");
  }
  _iconGate() {
    return this._icon("mdi:gate");
  }
  _iconWdr() {
    return this._icon("mdi:contrast-circle");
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
      speaker_volume: 100,
      pin_speaker_volume: false,
      show_speaker_slider: true,
      door_entity: "",
      gate_entity: "",
      wdr_entity: "",
      night_vision_entity: "",
      ...config,
    };
    if (!this._rendered) {
      this._render();
    } else {
      this._syncInputs();
    }
  }

  set hass(hass) {
    const prevCount = this._hass?.states ? Object.keys(this._hass.states).length : 0;
    const nextCount = hass?.states ? Object.keys(hass.states).length : 0;
    this._hass = hass;
    if (this._rendered && (prevCount === 0 || prevCount !== nextCount)) {
      this._populateSelects();
    }
  }

  _emit(patch) {
    const next = { ...this._config, ...patch };
    // Clean empty optional entity strings so YAML stays tidy
    for (const k of ["title", "door_entity", "gate_entity", "wdr_entity", "night_vision_entity"]) {
      if (next[k] === "") delete next[k];
    }
    const entityChanged = patch.entity !== undefined && patch.entity !== this._config.entity;
    this._config = {
      entity: "",
      title: "",
      mic_volume: 100,
      pin_mic_volume: false,
      show_mic_slider: true,
      speaker_volume: 100,
      pin_speaker_volume: false,
      show_speaker_slider: true,
      door_entity: "",
      gate_entity: "",
      wdr_entity: "",
      night_vision_entity: "",
      ...next,
    };
    if (entityChanged && this._rendered) {
      this._populateSelects();
    }
    this.dispatchEvent(
      new CustomEvent("config-changed", {
        detail: { config: next },
        bubbles: true,
        composed: true,
      })
    );
  }

  _entityLabel(entId) {
    const st = this._hass?.states?.[entId];
    const fn = st?.attributes?.friendly_name;
    return fn && fn !== entId ? `${fn} (${entId})` : entId;
  }

  _sameDeviceIds() {
    const camId = this._config.entity;
    const matched = new Set();
    if (!camId || !this._hass?.states) return matched;

    const reg = this._hass.entities;
    const camDevId = reg?.[camId]?.device_id;
    if (camDevId) {
      for (const [eid, meta] of Object.entries(reg)) {
        if (meta?.device_id === camDevId) matched.add(eid);
      }
    }
    const base = camId.replace(/^camera\./, "").replace(/_live$/, "");
    if (base) {
      for (const eid of Object.keys(this._hass.states)) {
        const objId = eid.split(".")[1] || "";
        if (objId === base || objId.startsWith(`${base}_`)) {
          matched.add(eid);
        }
      }
    }
    return matched;
  }

  _fillEntitySelect(selectId, currentVal, { domains, optional = true, preferKeywords = [] }) {
    const sel = this.shadowRoot?.getElementById(selectId);
    if (!sel) return;
    const states = this._hass?.states || {};
    const sameDev = this._sameDeviceIds();

    const matches = Object.keys(states).filter((eid) => {
      const dom = eid.split(".")[0];
      return domains.includes(dom);
    });

    const score = (eid) => {
      const low = eid.toLowerCase();
      let s = 0;
      if (sameDev.has(eid)) s += 100;
      for (let i = 0; i < preferKeywords.length; i++) {
        if (low.includes(preferKeywords[i])) {
          s += 20 - i;
          break;
        }
      }
      return s;
    };

    const primary = [];
    const others = [];
    for (const eid of matches) {
      if (sameDev.has(eid)) primary.push(eid);
      else others.push(eid);
    }
    const byScoreThenName = (a, b) => score(b) - score(a) || a.localeCompare(b);
    primary.sort(byScoreThenName);
    others.sort(byScoreThenName);

    sel.innerHTML = "";
    if (optional) {
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = "— None —";
      sel.appendChild(noneOpt);
    } else if (!currentVal) {
      const ph = document.createElement("option");
      ph.value = "";
      ph.textContent = "— Select camera —";
      sel.appendChild(ph);
    }

    const addGroup = (label, list) => {
      if (!list.length) return;
      const grp = document.createElement("optgroup");
      grp.label = label;
      for (const eid of list) {
        const opt = document.createElement("option");
        opt.value = eid;
        opt.textContent = this._entityLabel(eid);
        grp.appendChild(opt);
      }
      sel.appendChild(grp);
    };

    if (primary.length && others.length) {
      addGroup("This Doorbell", primary);
      addGroup("Other Compatible Entities", others);
    } else {
      for (const eid of [...primary, ...others]) {
        const opt = document.createElement("option");
        opt.value = eid;
        opt.textContent = this._entityLabel(eid);
        sel.appendChild(opt);
      }
    }

    // Preserve any configured entity that wasn't in the filtered list
    if (currentVal && !matches.includes(currentVal)) {
      const curOpt = document.createElement("option");
      curOpt.value = currentVal;
      curOpt.textContent = `${currentVal} (custom)`;
      sel.appendChild(curOpt);
    }
    sel.value = currentVal || "";
  }

  _populateSelects() {
    this._fillEntitySelect("ed-entity", this._config.entity || "", {
      domains: ["camera"],
      optional: false,
      preferKeywords: ["_live", "domofon", "doorbell", "ezviz"],
    });
    this._fillEntitySelect("ed-door", this._config.door_entity || "", {
      domains: ["button", "lock"],
      optional: true,
      preferKeywords: ["unlock_door", "door", "unlock", "lock"],
    });
    this._fillEntitySelect("ed-gate", this._config.gate_entity || "", {
      domains: ["button", "lock", "cover"],
      optional: true,
      preferKeywords: ["unlock_gate", "gate", "unlock"],
    });
    this._fillEntitySelect("ed-wdr", this._config.wdr_entity || "", {
      domains: ["switch"],
      optional: true,
      preferKeywords: ["wide_dynamic_range", "wdr"],
    });
    this._fillEntitySelect("ed-nv", this._config.night_vision_entity || "", {
      domains: ["select", "switch"],
      optional: true,
      preferKeywords: ["night_vision", "infrared", "ir_light", "night"],
    });
  }

  _syncInputs() {
    const sr = this.shadowRoot;
    if (!sr) return;
    this._populateSelects();
    const setVal = (id, v) => {
      const el = sr.getElementById(id);
      if (el && el.value !== String(v ?? "")) el.value = String(v ?? "");
    };
    const setChk = (id, v) => {
      const el = sr.getElementById(id);
      if (el) el.checked = Boolean(v);
    };
    setVal("ed-title", this._config.title || "");

    const sv = clampVolume(this._config.speaker_volume, 100, MAX_SPEAKER_PCT);
    setVal("ed-spk-vol", sv);
    const spkLbl = sr.getElementById("ed-spk-vol-lbl");
    if (spkLbl) spkLbl.textContent = `${sv}%`;
    setChk("ed-pin-spk", this._config.pin_speaker_volume);
    setChk("ed-show-spk", this._config.show_speaker_slider !== false);

    const mv = clampVolume(this._config.mic_volume, 100, MAX_MIC_PCT);
    setVal("ed-mic-vol", mv);
    const lbl = sr.getElementById("ed-mic-vol-lbl");
    if (lbl) lbl.textContent = `${mv}%`;
    setChk("ed-pin-mic", this._config.pin_mic_volume);
    setChk("ed-show-mic", this._config.show_mic_slider !== false);
  }

  _render() {
    this._rendered = true;
    const sv = clampVolume(this._config.speaker_volume, 100, MAX_SPEAKER_PCT);
    const mv = clampVolume(this._config.mic_volume, 100, MAX_MIC_PCT);
    this.shadowRoot.innerHTML = `
      <style>
        .form {
          display: flex;
          flex-direction: column;
          gap: 12px;
          padding: 4px 0;
          color: var(--md-sys-color-on-surface, var(--primary-text-color));
          font-family: var(--md-ref-typeface-plain, var(--paper-font-body1_-_font-family, inherit));
        }
        .section {
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 12px;
          border-radius: var(--md-sys-shape-corner-large, 16px);
          background: var(--md-sys-color-surface-container-high, rgba(127,127,127,0.08));
          border: 1px solid var(--md-sys-color-outline-variant, var(--divider-color, rgba(127,127,127,0.25)));
        }
        .section-title {
          font-size: 13px;
          font-weight: 600;
          color: var(--md-sys-color-on-surface, var(--primary-text-color));
        }
        .field {
          display: flex;
          flex-direction: column;
          gap: 5px;
        }
        label {
          font-size: 13px;
          font-weight: 500;
          color: var(--md-sys-color-on-surface-variant, var(--secondary-text-color));
        }
        input[type="text"],
        select {
          width: 100%;
          box-sizing: border-box;
          padding: 10px 12px;
          border-radius: var(--md-sys-shape-corner-medium, 12px);
          border: 1px solid var(--md-sys-color-outline-variant, var(--divider-color, rgba(127,127,127,0.35)));
          background: var(--md-sys-color-surface-container-high, var(--card-background-color, #1e1f25));
          color: var(--md-sys-color-on-surface, var(--primary-text-color));
          font-family: inherit;
          font-size: 14px;
        }
        select {
          cursor: pointer;
        }
        select option,
        select optgroup {
          background: var(--md-sys-color-surface-container, var(--card-background-color, #1e1f25));
          color: var(--md-sys-color-on-surface, var(--primary-text-color));
        }
        .slider-row {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .slider-row input[type="range"] {
          flex: 1;
          accent-color: var(--md-sys-color-primary, var(--primary-color, #03a9f4));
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
          color: var(--md-sys-color-on-surface, var(--primary-text-color));
          cursor: pointer;
        }
        .chk input[type="checkbox"] {
          accent-color: var(--md-sys-color-primary, var(--primary-color, #03a9f4));
        }
        .hint {
          font-size: 12px;
          color: var(--md-sys-color-on-surface-variant, var(--secondary-text-color));
          opacity: 0.85;
        }
      </style>
      <div class="form">
        <div class="field">
          <label for="ed-entity">Camera Entity (required)</label>
          <select id="ed-entity"></select>
        </div>
        <div class="field">
          <label for="ed-title">Card Title</label>
          <input id="ed-title" type="text" placeholder="Doorbell" />
        </div>

        <div class="section">
          <div class="section-title">Doorbell Volume (Incoming Audio, 0–300%)</div>
          <div class="slider-row">
            <input id="ed-spk-vol" type="range" min="0" max="${MAX_SPEAKER_PCT}" step="5" value="${sv}" />
            <span id="ed-spk-vol-lbl" class="slider-val">${sv}%</span>
          </div>
          <label class="chk">
            <input id="ed-pin-spk" type="checkbox" />
            <span>Pin doorbell volume to this level on all clients (locks slider)</span>
          </label>
          <label class="chk">
            <input id="ed-show-spk" type="checkbox" />
            <span>Show doorbell volume slider on card</span>
          </label>
        </div>

        <div class="section">
          <div class="section-title">Microphone Volume (Outgoing Voice, 0–200%)</div>
          <div class="slider-row">
            <input id="ed-mic-vol" type="range" min="0" max="${MAX_MIC_PCT}" step="5" value="${mv}" />
            <span id="ed-mic-vol-lbl" class="slider-val">${mv}%</span>
          </div>
          <label class="chk">
            <input id="ed-pin-mic" type="checkbox" />
            <span>Pin mic volume to this level on all clients (locks slider)</span>
          </label>
          <label class="chk">
            <input id="ed-show-mic" type="checkbox" />
            <span>Show mic volume slider on card</span>
          </label>
          <span class="hint">100% is calibrated for the HP7 doorbell speaker. Unpinned sliders sync across all devices via Home Assistant's Intercom Volume entities; checking Pin locks the card's level on every device.</span>
        </div>

        <div class="field">
          <label for="ed-door">Unlock Door Entity (optional)</label>
          <select id="ed-door"></select>
        </div>
        <div class="field">
          <label for="ed-gate">Unlock Gate Entity (optional)</label>
          <select id="ed-gate"></select>
        </div>
        <div class="field">
          <label for="ed-wdr">WDR Switch Entity (optional)</label>
          <select id="ed-wdr"></select>
        </div>
        <div class="field">
          <label for="ed-nv">Night Vision Entity (optional)</label>
          <select id="ed-nv"></select>
        </div>
      </div>
    `;

    const sr = this.shadowRoot;
    const bindField = (id, key) => {
      sr.getElementById(id).addEventListener("change", (e) => {
        this._emit({ [key]: e.target.value.trim() });
      });
    };
    bindField("ed-entity", "entity");
    bindField("ed-title", "title");
    bindField("ed-door", "door_entity");
    bindField("ed-gate", "gate_entity");
    bindField("ed-wdr", "wdr_entity");
    bindField("ed-nv", "night_vision_entity");

    const spkEl = sr.getElementById("ed-spk-vol");
    const spkLbl = sr.getElementById("ed-spk-vol-lbl");
    spkEl.addEventListener("input", (e) => {
      const v = clampVolume(e.target.value, 100, MAX_SPEAKER_PCT);
      spkLbl.textContent = `${v}%`;
      this._emit({ speaker_volume: v });
    });
    sr.getElementById("ed-pin-spk").addEventListener("change", (e) => {
      this._emit({ pin_speaker_volume: e.target.checked });
    });
    sr.getElementById("ed-show-spk").addEventListener("change", (e) => {
      this._emit({ show_speaker_slider: e.target.checked });
    });

    const volEl = sr.getElementById("ed-mic-vol");
    const volLbl = sr.getElementById("ed-mic-vol-lbl");
    volEl.addEventListener("input", (e) => {
      const v = clampVolume(e.target.value, 100, MAX_MIC_PCT);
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
