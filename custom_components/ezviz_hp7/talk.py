"""Two-way audio (talkback) client for EZVIZ HP7 / HPD7 via Cloud TTS relay.

The HP7/HPD7 rejects HCNetSDK port-8000 talk commands (status 0x0d), while the
EZVIZ Cloud TTS relay (discovered via ``pagelist?filter=TTS,VTM``) works
concurrently alongside the local CPD7 LAN video stream without interrupting it.

Wire framing matches EZVIZ's ordinary legacy TTS protocol:
  - 16-byte big-endian header: ``!IIII`` (kind, selector, status, body_len)
  - Control START (``kind=5, sel=4``): ``$\\x01`` ECDH P-256 + AES-256-ECB +
    ChaCha20 + native CRC-HMAC envelope carrying the ``tts://`` session JSON.
  - START reply (``kind=6, sel=1, status=0``): ``$\\x02`` ChaCha20-encrypted
    metadata containing ``audio_code_value`` (``7`` = AAC-LC 16 kHz mono ADTS,
    1024 samples / 64 ms per frame) and ``ecdh`` (the device's ``$\\x01``
    ECDH handshake carrying the 32-byte ChaCha20 media key).
  - Outgoing audio (``kind=7, sel=0x4100``): ``$\\x02`` ChaCha20-encrypted
    ADTS frames (or 160-byte G.711 units if negotiated).
  - Control STOP (``kind=5, sel=2``): ``$\\x02`` ChaCha20-encrypted session URL.
"""

from __future__ import annotations

import base64
from collections import deque
import hashlib
import hmac
import logging
import queue
import secrets
import select
import socket
import struct
import threading
import time
from typing import TYPE_CHECKING, Any, Callable
import zlib

from Crypto.Cipher import AES, ChaCha20
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

from .pylocalapi.cloud_stream import get_vtdu_token_v2

if TYPE_CHECKING:
    from .api import Hp7Api

_LOGGER = logging.getLogger(__name__)

_TTS_HEADER = struct.Struct("!IIII")
_KIND_ENC_CMD_REQ = 5
_KIND_ENC_CMD_RSP = 6
_KIND_ENC_AUDIO = 7
_SEL_START_RSP = 1
_SEL_STOP = 2
_SEL_EXTENDED_START = 4
_SEL_FULL_DUPLEX_AUDIO = 0x4100

# Audio codec codes advertised in START reply (audio_code_value / audio_code_type).
_AUDIO_CODE_PCMU = 1   # G.711 u-law, 8 kHz, mono, 160 B / 20 ms
_AUDIO_CODE_PCMA = 2   # G.711 A-law, 8 kHz, mono, 160 B / 20 ms
_AUDIO_CODE_AAC = 7    # AAC-LC, 16 kHz, mono, 32 kbps, ADTS, 1024 samples / 64 ms

_TTS_META_TTL = 900.0        # Cache TTS host/port/pubkey for 15 min
_TTS_TOKEN_TTL = 1800.0      # Cache vtdutoken2 batch for 30 min
_TALK_IDLE_TIMEOUT = 5.0     # Keep Cloud TTS warm between sentences (0 ms reconnect)
_TALK_MAX_QUEUE_FRAMES = 2   # ~128 ms max queued frames — pinned near physical floor


def _native_mac(key: bytes, header: bytes, ciphertext: bytes) -> bytes:
    """Native EZVIZ ECDH packet HMAC-SHA256 over the 8-byte CRC32 text."""
    crc_text = f"{zlib.crc32(header)}{zlib.crc32(ciphertext)}".encode("ascii")
    msg = crc_text[:8].ljust(8, b"\x00")
    return hmac.digest(key, msg, hashlib.sha256)


def _encode_ecdh_request(
    priv_key: ec.EllipticCurvePrivateKey,
    peer_pub_der: bytes,
    key_version: int,
    session_key: bytes,
    body: bytes,
) -> bytes:
    """Wrap plaintext body in an EZVIZ ``$\\x01`` ECDH request envelope."""
    pub_der = priv_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    peer_pub = serialization.load_der_public_key(peer_pub_der)
    master = priv_key.exchange(ec.ECDH(), peer_pub)
    enc_key = AES.new(master, AES.MODE_ECB).encrypt(session_key)
    hdr = (
        b"$\x01\x00"
        + len(body).to_bytes(2, "big")
        + bytes((1, key_version))
        + (1).to_bytes(4, "big")
        + enc_key
        + pub_der
    )
    ct = ChaCha20.new(key=session_key, nonce=b"\x01" + b"\x00" * 11).encrypt(body)
    return hdr + ct + _native_mac(master, hdr, ct)


def _encode_ecdh_data(session_key: bytes, seq: int, body: bytes) -> bytes:
    """Wrap plaintext body in an EZVIZ ``$\\x02`` ChaCha20 data envelope."""
    hdr = (
        b"$\x02\x00"
        + len(body).to_bytes(2, "big")
        + b"\x00\x00"
        + seq.to_bytes(4, "big")
    )
    ct = ChaCha20.new(
        key=session_key, nonce=seq.to_bytes(4, "little") + b"\x00" * 8
    ).encrypt(body)
    return hdr + ct + _native_mac(session_key, hdr, ct)


def _decode_ecdh_data(session_key: bytes, wire: bytes) -> bytes:
    """Decrypt an EZVIZ ``$\\x02`` ChaCha20 data envelope."""
    if len(wire) < 44 or wire[:3] != b"$\x02\x00":
        raise RuntimeError("Invalid TTS data envelope")
    plen = int.from_bytes(wire[3:5], "big")
    if 11 + plen + 32 > len(wire):
        raise RuntimeError("Truncated TTS data envelope")
    seq = int.from_bytes(wire[7:11], "big")
    ct = wire[11 : 11 + plen]
    return ChaCha20.new(
        key=session_key, nonce=seq.to_bytes(4, "little") + b"\x00" * 8
    ).decrypt(ct)


def _recv_exact(sock: socket.socket, size: int) -> bytes:
    buf = bytearray()
    while len(buf) < size:
        chunk = sock.recv(size - len(buf))
        if not chunk:
            raise EOFError(f"TTS socket closed ({len(buf)}/{size} B)")
        buf.extend(chunk)
    return bytes(buf)


def _adts_wrap_aac_16k_mono(raw_aac: bytes) -> bytes:
    """Prepend a 7-byte MPEG-4 ADTS header for AAC-LC 16 kHz mono."""
    frame_len = 7 + len(raw_aac)
    # sync=0xFFF, ID=0 (MPEG-4), layer=0, protection_absent=1
    # profile=1 (AAC-LC -> object_type - 1 = 1), freq_idx=8 (16000 Hz), ch=1
    hdr = bytearray(7)
    hdr[0] = 0xFF
    hdr[1] = 0xF1
    hdr[2] = (1 << 6) | (8 << 2) | 0  # profile=1, freq_idx=8, private=0, ch_high=0
    hdr[3] = (1 << 6) | ((frame_len >> 11) & 0x03)
    hdr[4] = (frame_len >> 3) & 0xFF
    hdr[5] = ((frame_len & 0x07) << 5) | 0x1F
    hdr[6] = 0xFC
    return bytes(hdr) + raw_aac


class TalkAudioTranscoder:
    """In-process PyAV transcoder from backchannel RTP payloads to TTS units.

    Uses a single persistent ``av.AudioResampler`` + ``av.AudioFifo`` so there
    are zero SIMD line-size padding artifacts and zero filter-reset clicks
    between frames. Supports incoming ``opus`` (48 kHz), ``pcmu`` (8 kHz),
    ``pcma`` (8 kHz), and raw ``pcm16`` (16 kHz mono) and outputs complete
    frames matching the doorbell's negotiated TTS codec (AAC-LC 16 kHz mono
    ADTS or G.711).
    """

    def __init__(
        self,
        target_audio_code: int = _AUDIO_CODE_AAC,
        *,
        mic_gain_getter: Callable[[], float] | None = None,
    ) -> None:
        self._target_code = target_audio_code
        self._mic_gain_getter = mic_gain_getter
        self._in_codec: str | None = None
        self._dec: Any = None
        self._enc: Any = None
        self._resampler: Any = None
        self._fifo: Any = None
        self._pts = 0
        self._init_encoder()

    def _init_encoder(self) -> None:
        import av

        if self._target_code == _AUDIO_CODE_AAC:
            self._enc = av.CodecContext.create("aac", "w")
            self._enc.sample_rate = 16000
            self._enc.layout = "mono"
            self._enc.format = "fltp"
            self._enc.bit_rate = 32000
            self._enc.open()
            self._target_rate = 16000
            self._target_fmt = "fltp"
            self._frame_samples = self._enc.frame_size or 1024
        elif self._target_code in (_AUDIO_CODE_PCMU, _AUDIO_CODE_PCMA):
            cname = "pcm_mulaw" if self._target_code == _AUDIO_CODE_PCMU else "pcm_alaw"
            self._enc = av.CodecContext.create(cname, "w")
            self._enc.sample_rate = 8000
            self._enc.layout = "mono"
            self._enc.format = "s16"
            self._enc.open()
            self._target_rate = 8000
            self._target_fmt = "s16"
            self._frame_samples = 160
        else:
            raise RuntimeError(f"Unsupported TTS target audio_code={self._target_code}")

        self._fifo = av.AudioFifo()

    def _ensure_decoder(self, codec_name: str, sample_rate: int, channels: int) -> None:
        key = f"{codec_name}:{sample_rate}:{channels}"
        if self._in_codec == key:
            return
        import av

        self._in_codec = key
        self._dec = None
        self._fifo = av.AudioFifo()

        cname = codec_name.lower()
        if cname in ("pcmu", "mulaw", "pcm_mulaw"):
            av_name = "pcm_mulaw"
        elif cname in ("pcma", "alaw", "pcm_alaw"):
            av_name = "pcm_alaw"
        elif cname in ("opus", "libopus"):
            av_name = "libopus"
        elif cname in ("pcm16", "s16le", "l16"):
            av_name = None
        else:
            raise RuntimeError(f"Unsupported backchannel input codec: {codec_name}")

        if av_name is not None:
            dec = av.CodecContext.create(av_name, "r")
            dec.sample_rate = sample_rate
            dec.layout = "stereo" if channels == 2 else "mono"
            dec.open()
            self._dec = dec

        # Single persistent resampler directly to encoder's exact format/rate/layout.
        self._resampler = av.AudioResampler(
            format=self._target_fmt,
            layout="mono",
            rate=self._target_rate,
        )

    def transcode(
        self,
        codec_name: str,
        payload: bytes,
        *,
        sample_rate: int = 8000,
        channels: int = 1,
    ) -> list[bytes]:
        """Decode one incoming RTP payload and emit 0+ complete TTS audio units."""
        import av

        if not payload:
            return []
        self._ensure_decoder(codec_name, sample_rate, channels)

        if self._dec is None:
            # Raw signed 16-bit LE mono PCM
            n_samples = len(payload) // 2
            frame = av.AudioFrame(
                format="s16",
                layout="mono",
                samples=n_samples,
            )
            frame.sample_rate = sample_rate
            frame.planes[0].update(payload[: n_samples * 2])
            decoded_frames = [frame]
        else:
            pkt = av.Packet(payload)
            try:
                decoded_frames = self._dec.decode(pkt)
            except Exception as exc:  # noqa: BLE001
                _LOGGER.debug("Hp7Talk: audio decode error (%s): %s", codec_name, exc)
                return []

        for df in decoded_frames:
            for rf in self._resampler.resample(df):
                if rf.samples > 0:
                    self._fifo.write(rf)

        return self._drain_encoded()

    def _apply_gain(self, frame: Any) -> Any:
        if self._mic_gain_getter is None:
            return frame
        try:
            gain = max(0.0, min(2.0, float(self._mic_gain_getter())))
        except Exception:  # noqa: BLE001
            return frame
        if abs(gain - 1.0) <= 1e-3:
            return frame
        import av
        import numpy as np

        if self._target_fmt == "fltp":
            arr = frame.to_ndarray() * np.float32(gain)
            abs_a = np.abs(arr)
            over = abs_a > 0.85
            if np.any(over):
                arr = np.where(
                    over,
                    np.sign(arr) * (0.85 + 0.13 * np.tanh((abs_a - 0.85) / 0.13)),
                    arr,
                ).astype(np.float32)
            out_f = av.AudioFrame.from_ndarray(arr, format="fltp", layout="mono")
            out_f.sample_rate = self._target_rate
            return out_f
        if self._target_fmt == "s16":
            arr = np.clip(
                frame.to_ndarray().astype(np.float32) * gain, -32768.0, 32767.0
            ).astype(np.int16)
            out_f = av.AudioFrame.from_ndarray(arr, format="s16", layout="mono")
            out_f.sample_rate = self._target_rate
            return out_f
        return frame

    def _drain_encoded(self) -> list[bytes]:
        out: list[bytes] = []
        while self._fifo.samples >= self._frame_samples:
            ef = self._fifo.read(self._frame_samples)
            if ef is None:
                break
            ef = self._apply_gain(ef)
            ef.pts = self._pts
            self._pts += ef.samples
            for pkt in self._enc.encode(ef):
                data = bytes(pkt)
                if not data:
                    continue
                if self._target_code == _AUDIO_CODE_AAC:
                    out.append(_adts_wrap_aac_16k_mono(data))
                else:
                    out.append(data)
        return out

    def flush(self) -> list[bytes]:
        """Flush buffered samples at the end of a talk burst."""
        out: list[bytes] = []
        if self._enc is None:
            return out
        try:
            if self._resampler is not None:
                for rf in self._resampler.resample(None):
                    if rf.samples > 0:
                        self._fifo.write(rf)
            out.extend(self._drain_encoded())
            for pkt in self._enc.encode(None):
                data = bytes(pkt)
                if not data:
                    continue
                if self._target_code == _AUDIO_CODE_AAC:
                    out.append(_adts_wrap_aac_16k_mono(data))
                else:
                    out.append(data)
        except Exception:  # noqa: BLE001
            pass
        return out


class Hp7TalkSession:
    """Single Cloud TTS talk session to an EZVIZ HP7 / HPD7 device."""

    def __init__(
        self,
        host: str,
        port: int,
        serial: str,
        peer_pub_der: bytes,
        peer_pub_ver: int,
        auth_token: str,
        client_uuid: str,
        channel: int = 1,
        timeout: float = 6.0,
    ) -> None:
        self._host = host
        self._port = port
        self._serial = serial
        self._peer_pub_der = peer_pub_der
        self._peer_pub_ver = peer_pub_ver
        self._auth_token = auth_token
        self._client_uuid = client_uuid
        self._channel = channel
        self._timeout = timeout

        self._sock: socket.socket | None = None
        self._cmd_key: bytes = b""
        self._cmd_seq: int = 1
        self._dev_key: bytes = b""
        self._dev_seq: int = 1
        self._url: str = ""
        self.audio_code: int = _AUDIO_CODE_AAC
        self._closed = False

    @property
    def frame_duration(self) -> float:
        if self.audio_code == _AUDIO_CODE_AAC:
            return 1024.0 / 16000.0  # 0.064 s
        return 160.0 / 8000.0        # 0.020 s

    def start(self) -> None:
        """Open TCP to the TTS relay and complete the ECDH START handshake."""
        priv = ec.generate_private_key(ec.SECP256R1())
        self._cmd_key = secrets.token_bytes(32)
        self._cmd_seq = 1

        ts = int(time.time() * 1000)
        self._url = (
            f"tts://{self._host}:{self._port}/talk"
            f"?dev={self._serial}&chann={self._channel}"
            f"&encodetype=0&authssn={self._auth_token}&cln=1&talktype=1"
        )
        start_json = (
            f'{{\r\n"url":"{self._url}",\r\n'
            f'"timestamp":"{ts}",\r\n'
            f'"uuid":"{self._client_uuid}"\r\n}}'
        ).encode("ascii")

        env = _encode_ecdh_request(
            priv, self._peer_pub_der, self._peer_pub_ver, self._cmd_key, start_json
        )
        frame = _TTS_HEADER.pack(_KIND_ENC_CMD_REQ, _SEL_EXTENDED_START, 0, len(env)) + env

        sock = socket.create_connection((self._host, self._port), timeout=self._timeout)
        sock.settimeout(self._timeout)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._sock = sock

        try:
            sock.sendall(frame)
            rh = _recv_exact(sock, _TTS_HEADER.size)
            kind, sel, status, rlen = _TTS_HEADER.unpack(rh)
            rbody = _recv_exact(sock, rlen) if rlen > 0 else b""
            if (kind, sel, status) != (_KIND_ENC_CMD_RSP, _SEL_START_RSP, 0):
                raise RuntimeError(
                    f"TTS START rejected (kind={kind} sel={sel} status={status})"
                )
            plain = _decode_ecdh_data(self._cmd_key, rbody)
            meta: dict[bytes, bytes] = {}
            for part in plain.split(b";"):
                if b"=" in part:
                    k, v = part.split(b"=", 1)
                    meta[k.strip()] = v.strip()

            code_raw = meta.get(b"audio_code_value") or meta.get(b"audio_code_type")
            if code_raw and code_raw.isdigit():
                self.audio_code = int(code_raw)

            ecdh_b64 = meta.get(b"ecdh")
            if not ecdh_b64:
                raise RuntimeError("TTS START reply missing device ecdh field")
            dev_pkt = base64.b64decode(ecdh_b64)
            if len(dev_pkt) < 0x2B + 91 or dev_pkt[:3] != b"$\x01\x00":
                raise RuntimeError("Malformed device ECDH packet in TTS START reply")
            dev_enc_key = dev_pkt[0x0B:0x2B]
            dev_pub_der = dev_pkt[0x2B : 0x2B + 91]
            dev_master = priv.exchange(
                ec.ECDH(), serialization.load_der_public_key(dev_pub_der)
            )
            self._dev_key = AES.new(dev_master, AES.MODE_ECB).decrypt(dev_enc_key)
            self._dev_seq = 1
            _LOGGER.info(
                "Hp7Talk: Cloud TTS session active (%s:%d, audio_code=%d)",
                self._host,
                self._port,
                self.audio_code,
            )
        except Exception:
            self.close(send_stop=False)
            raise

    def send_audio_frame(self, encoded_unit: bytes) -> None:
        """Encrypt and send one complete encoded audio unit (ADTS or G.711)."""
        sock = self._sock
        if sock is None or self._closed:
            raise RuntimeError("TTS talk session is closed")
        self._dev_seq += 1
        env = _encode_ecdh_data(self._dev_key, self._dev_seq, encoded_unit)
        pkt = _TTS_HEADER.pack(_KIND_ENC_AUDIO, _SEL_FULL_DUPLEX_AUDIO, 0, len(env)) + env
        sock.sendall(pkt)

    def drain_incoming(self) -> int:
        """Non-blocking drain of camera-to-client records so TCP never stalls."""
        sock = self._sock
        if sock is None or self._closed:
            return 0
        drained = 0
        for _ in range(16):
            rlist, _, _ = select.select([sock], [], [], 0.0)
            if not rlist:
                break
            try:
                rh = _recv_exact(sock, _TTS_HEADER.size)
                _kind, _sel, _status, rlen = _TTS_HEADER.unpack(rh)
                if rlen > 65536:
                    break
                if rlen > 0:
                    _recv_exact(sock, rlen)
                drained += 1
            except (OSError, EOFError):
                break
        return drained

    def close(self, *, send_stop: bool = True) -> None:
        """Send encrypted STOP (best-effort) and close the TTS socket."""
        if self._closed:
            return
        self._closed = True
        sock, self._sock = self._sock, None
        if sock is None:
            return
        if send_stop and self._cmd_key and self._url:
            try:
                sock.settimeout(2.0)
                self._cmd_seq += 1
                env = _encode_ecdh_data(
                    self._cmd_key, self._cmd_seq, self._url.encode("ascii")
                )
                pkt = (
                    _TTS_HEADER.pack(_KIND_ENC_CMD_REQ, _SEL_STOP, 0, len(env))
                    + env
                )
                sock.sendall(pkt)
            except OSError:
                pass
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass


class Hp7TalkBridge:
    """Lazy, thread-safe talkback bridge fed by RTSP backchannel RTP packets.

    Opens a Cloud TTS session on demand when the first backchannel audio
    arrives, transcodes incoming RTP frames via PyAV in-process, paces
    outgoing AAC-LC frames to the doorbell, and tears down cleanly after
    ``_TALK_IDLE_TIMEOUT`` seconds of silence or on explicit ``stop()``.
    """

    def __init__(
        self,
        api: "Hp7Api",
        serial: str,
        channel: int = 1,
        *,
        mic_gain_getter: Callable[[], float] | None = None,
    ) -> None:
        self._api = api
        self._serial = serial
        self._channel = channel
        self._mic_gain_getter = mic_gain_getter

        self._lock = threading.Lock()
        self._meta_cache: tuple[str, int, bytes, int, float] | None = None
        self._tokens: deque[str] = deque()
        self._tokens_ts: float = 0.0

        self._in_q: queue.Queue[tuple[str, bytes, int, int] | None] = queue.Queue(
            maxsize=200
        )
        self._worker: threading.Thread | None = None
        self._stop_evt = threading.Event()
        self._last_rx: float = 0.0
        self._last_fail: float = 0.0
        self._active = False

    @property
    def active(self) -> bool:
        return self._active

    def _get_tts_meta(self, force: bool = False) -> tuple[str, int, bytes, int]:
        now = time.monotonic()
        if (
            not force
            and self._meta_cache is not None
            and (now - self._meta_cache[4]) < _TTS_META_TTL
        ):
            host, port, pub_der, ver, _ = self._meta_cache
            return host, port, pub_der, ver

        self._api.ensure_client()
        client = self._api._client
        if client is None:
            raise RuntimeError("EZVIZ client unavailable for talkback")
        pl = client._api_get_pagelist(page_filter="TTS,VTM", limit=50)
        tts_map = pl.get("TTS") or {}
        vtm_map = pl.get("VTM") or {}
        tts_entry = tts_map.get(self._serial)
        if not isinstance(tts_entry, dict):
            raise RuntimeError("Device has no TTS relay metadata in pagelist")
        host = str(tts_entry.get("domain") or "").strip()
        port = int(tts_entry.get("port") or 0)
        if not host or not port:
            raise RuntimeError("Invalid TTS host/port in pagelist")

        pk_obj = None
        for res in pl.get("resourceInfos") or []:
            if (
                isinstance(res, dict)
                and res.get("deviceSerial") == self._serial
                and str(res.get("localIndex")) == str(self._channel)
            ):
                vtm_entry = vtm_map.get(res.get("resourceId"))
                if isinstance(vtm_entry, dict):
                    pk_obj = vtm_entry.get("publicKey")
                    break
        if not isinstance(pk_obj, dict):
            pk_obj = tts_entry.get("publicKey")
        if not isinstance(pk_obj, dict) or not pk_obj.get("key"):
            raise RuntimeError("Missing TTS/VTM publicKey in pagelist")
        pub_der = base64.b64decode(pk_obj["key"])
        ver = int(pk_obj.get("version") or 1)
        self._meta_cache = (host, port, pub_der, ver, now)
        return host, port, pub_der, ver

    def _pop_token(self) -> str:
        now = time.monotonic()
        if self._tokens and (now - self._tokens_ts) < _TTS_TOKEN_TTL:
            return self._tokens.popleft()
        self._api.ensure_client()
        client = self._api._client
        if client is None:
            raise RuntimeError("EZVIZ client unavailable for VTDU token")
        # Ensure session is fresh if token was restored from storage
        resp = get_vtdu_token_v2(client)
        toks = [t for t in (resp.get("tokens") or []) if isinstance(t, str) and t]
        if not toks:
            raise RuntimeError("No streaming tokens returned by vtdutoken2")
        self._tokens = deque(toks)
        self._tokens_ts = now
        return self._tokens.popleft()

    def feed_rtp(
        self,
        codec_name: str,
        payload: bytes,
        *,
        sample_rate: int = 8000,
        channels: int = 1,
    ) -> None:
        """Enqueue one incoming backchannel audio payload (non-blocking)."""
        if not payload:
            return
        now = time.monotonic()
        self._last_rx = now
        with self._lock:
            if self._worker is None or not self._worker.is_alive():
                if (now - self._last_fail) < 3.0:
                    return
                self._stop_evt.clear()
                # Clear stale items from any prior burst
                try:
                    while True:
                        self._in_q.get_nowait()
                except queue.Empty:
                    pass
                self._worker = threading.Thread(
                    target=self._run_session,
                    name=f"hp7-talk-{self._serial}",
                    daemon=True,
                )
                self._worker.start()
        try:
            self._in_q.put_nowait((codec_name, payload, sample_rate, channels))
        except queue.Full:
            try:
                self._in_q.get_nowait()
                self._in_q.put_nowait((codec_name, payload, sample_rate, channels))
            except (queue.Empty, queue.Full):
                pass

    def stop(self) -> None:
        """Stop any active talkback session cleanly."""
        self._stop_evt.set()
        try:
            self._in_q.put_nowait(None)
        except queue.Full:
            pass
        w = self._worker
        if w is not None and w.is_alive() and threading.current_thread() is not w:
            w.join(timeout=3.0)

    def _open_session(self) -> Hp7TalkSession:
        last_exc: Exception | None = None
        for attempt in range(2):
            try:
                host, port, pub_der, ver = self._get_tts_meta(force=(attempt > 0))
                token = self._pop_token()
                client = self._api._client
                uid = getattr(client, "_feature_code", None) or secrets.token_hex(16)
                sess = Hp7TalkSession(
                    host=host,
                    port=port,
                    serial=self._serial,
                    peer_pub_der=pub_der,
                    peer_pub_ver=ver,
                    auth_token=token,
                    client_uuid=str(uid),
                    channel=self._channel,
                )
                sess.start()
                return sess
            except Exception as exc:  # noqa: BLE001
                last_exc = exc
                self._meta_cache = None
                self._tokens.clear()
                _LOGGER.debug(
                    "Hp7Talk: session open attempt %d failed: %s", attempt + 1, exc
                )
        assert last_exc is not None
        raise last_exc

    def prewarm_metadata_async(self) -> None:
        """Warm TTS relay metadata and VTDU tokens in the background.

        Called when live video opens so pressing Talk only pays one TCP+ECDH
        round-trip (~150 ms) instead of two sequential cloud HTTP fetches.
        """
        now = time.monotonic()
        have_meta = (
            self._meta_cache is not None
            and (now - self._meta_cache[4]) < _TTS_META_TTL
        )
        have_toks = bool(self._tokens) and (now - self._tokens_ts) < _TTS_TOKEN_TTL
        if have_meta and have_toks:
            return

        def _warm() -> None:
            try:
                self._get_tts_meta(force=False)
                if not self._tokens or (time.monotonic() - self._tokens_ts) >= _TTS_TOKEN_TTL:
                    # Populate token batch without consuming one
                    self._api.ensure_client()
                    client = self._api._client
                    if client is not None:
                        resp = get_vtdu_token_v2(client)
                        toks = [t for t in (resp.get("tokens") or []) if isinstance(t, str) and t]
                        if toks:
                            self._tokens = deque(toks)
                            self._tokens_ts = time.monotonic()
            except Exception as exc:  # noqa: BLE001
                _LOGGER.debug("Hp7Talk: prewarm metadata skipped: %s", type(exc).__name__)

        threading.Thread(
            target=_warm,
            name=f"hp7-talk-warm-{self._serial}",
            daemon=True,
        ).start()

    def _run_session(self) -> None:
        sess: Hp7TalkSession | None = None
        sent_frames = 0
        try:
            sess = self._open_session()
            self._active = True
            transcoder = TalkAudioTranscoder(
                target_audio_code=sess.audio_code,
                mic_gain_getter=self._mic_gain_getter,
            )
            pending_units: deque[bytes] = deque()

            # Discard stale RTP packets accumulated during the TCP+START
            # handshake, keeping only the latest ~4 packets (~80 ms) so
            # talkback starts right at the live edge with zero backlog.
            recent: deque[tuple[str, bytes, int, int]] = deque(maxlen=4)
            try:
                while True:
                    it = self._in_q.get_nowait()
                    if it is None:
                        self._stop_evt.set()
                        break
                    recent.append(it)
            except queue.Empty:
                pass
            for cname, payload, sr, ch in recent:
                for unit in transcoder.transcode(
                    cname, payload, sample_rate=sr, channels=ch
                ):
                    pending_units.append(unit)

            while not self._stop_evt.is_set():
                try:
                    item = self._in_q.get(timeout=0.02)
                    if item is None:
                        break
                    cname, payload, sr, ch = item
                    for unit in transcoder.transcode(
                        cname, payload, sample_rate=sr, channels=ch
                    ):
                        pending_units.append(unit)
                    # Drain any additional queued packets immediately
                    while not self._in_q.empty():
                        item2 = self._in_q.get_nowait()
                        if item2 is None:
                            self._stop_evt.set()
                            break
                        c2, p2, sr2, ch2 = item2
                        for unit in transcoder.transcode(
                            c2, p2, sample_rate=sr2, channels=ch2
                        ):
                            pending_units.append(unit)
                except queue.Empty:
                    pass

                # Strictly cap backlog to <= 3 frames (~192 ms) so latency can
                # never drift behind realtime.
                while len(pending_units) > _TALK_MAX_QUEUE_FRAMES:
                    pending_units.popleft()

                # Incoming RTP from the browser microphone is already paced at
                # 1.0x realtime, so send every completed frame immediately with
                # zero artificial pacing delay.
                while pending_units:
                    unit = pending_units.popleft()
                    sess.send_audio_frame(unit)
                    sent_frames += 1

                sess.drain_incoming()

                # Idle auto-close when user releases microphone
                if (
                    not pending_units
                    and self._last_rx > 0
                    and (time.monotonic() - self._last_rx) >= _TALK_IDLE_TIMEOUT
                ):
                    _LOGGER.debug(
                        "Hp7Talk: idle %.1fs — closing TTS session (%d frames sent)",
                        _TALK_IDLE_TIMEOUT,
                        sent_frames,
                    )
                    break

            # Flush trailing encoder frame on clean stop
            for unit in transcoder.flush():
                try:
                    sess.send_audio_frame(unit)
                    sent_frames += 1
                except Exception:  # noqa: BLE001
                    break
        except Exception as exc:  # noqa: BLE001
            self._last_fail = time.monotonic()
            # Never log raw URLs/tokens (e.g. ssid/sign query parameters).
            msg = str(exc).split("?", 1)[0]
            _LOGGER.warning(
                "Hp7Talk: talkback session failed (%s): %s",
                type(exc).__name__,
                msg[:200],
            )
        finally:
            self._active = False
            if sess is not None:
                sess.close(send_stop=True)
            _LOGGER.info("Hp7Talk: session ended (frames_sent=%d)", sent_frames)
