"""Ultra-low-latency local RTSP-over-TCP server with ONVIF two-way audio.

Bridges ``Hp7StreamRelay``'s raw decrypted video/audio elementary streams
directly into an entity-bound RTSP URL (``rtsp://127.0.0.1:<port>/live``) via
an in-process zero-buffer PyAV pipeline — eliminating both intermediate FFmpeg
subprocesses, MPEG-TS mux/demux buffering, ``analyzeduration`` probe waits,
and frame-threaded HEVC decode lag:

  - Video: Direct ``PesParser`` HEVC/H.264 Access Units -> PyAV ``hevc``
    (``SLICE`` threading, ``LOW_DELAY``, 0 buffered frames) -> PyAV ``libx264``
    (``ultrafast``, ``zerolatency``, ``sliced-threads=1``, ``rc-lookahead=0``)
    -> direct RFC 6184 H.264 RTP (~40 ms median on FX-8100, 0 frames buffered;
    or zero-copy passthrough when the camera already emits H.264).
  - Audio (doorbell -> viewer): Direct ``PesParser`` ADTS AAC 16 kHz mono ->
    in-process PyAV ``libopus`` (48 kHz, 20 ms low-delay RFC 7587 RTP for
    zero-transcode WebRTC) + zero-transcode RFC 3640 AAC-LC RTP for HLS/MSE.
  - Backchannel (viewer -> doorbell): advertises ONVIF ``a=sendonly`` track
    (``opus/48000/2``, ``PCMU/8000``, ``PCMA/8000``) to go2rtc / ONVIF clients,
    forwarding incoming RTP payloads directly to ``Hp7TalkBridge`` (Cloud TTS).
"""

from __future__ import annotations

import asyncio
import base64
from contextlib import suppress
from dataclasses import dataclass, field
from fractions import Fraction
import logging
import queue
import re
import secrets
import struct
import threading
import time
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .live_camera import Hp7StreamRelay
    from .talk import Hp7TalkBridge

_LOGGER = logging.getLogger(__name__)

_PT_H264 = 96
_PT_OPUS = 97
_PT_AAC = 98
_PT_BC_OPUS = 99
_PT_BC_PCMU = 0
_PT_BC_PCMA = 8

_RTSP_IDLE_TIMEOUT = 12.0
_READY_TIMEOUT = 15.0
_MAX_RTP_PAYLOAD = 1200


# ---------------------------------------------------------------------------
# Bitstream & RTP helpers
# ---------------------------------------------------------------------------


def _parse_rtp_payload(pkt: bytes) -> tuple[int, bytes] | None:
    """Return ``(payload_type, payload_bytes)`` from an RTP packet, or None."""
    if len(pkt) < 12:
        return None
    b0 = pkt[0]
    if (b0 >> 6) != 2:
        return None
    padding = bool(b0 & 0x20)
    has_ext = bool(b0 & 0x10)
    csrc_count = b0 & 0x0F
    pt = pkt[1] & 0x7F
    off = 12 + csrc_count * 4
    if off > len(pkt):
        return None
    if has_ext:
        if off + 4 > len(pkt):
            return None
        ext_words = struct.unpack_from("!H", pkt, off + 2)[0]
        off += 4 + ext_words * 4
        if off > len(pkt):
            return None
    end = len(pkt)
    if padding:
        pad_len = pkt[-1]
        if pad_len == 0 or off + pad_len > end:
            return None
        end -= pad_len
    return pt, pkt[off:end]


def _extract_h264_sps_pps_from_rtp(pkt: bytes) -> tuple[bytes | None, bytes | None]:
    """Inspect an RFC 6184 H.264 RTP packet for SPS (type 7) and PPS (type 8)."""
    parsed = _parse_rtp_payload(pkt)
    if parsed is None:
        return None, None
    _, payload = parsed
    if not payload:
        return None, None
    nal_type = payload[0] & 0x1F
    sps: bytes | None = None
    pps: bytes | None = None
    if nal_type == 7:
        sps = payload
    elif nal_type == 8:
        pps = payload
    elif nal_type == 24:  # STAP-A
        off = 1
        n = len(payload)
        while off + 2 <= n:
            sz = struct.unpack_from("!H", payload, off)[0]
            off += 2
            if sz == 0 or off + sz > n:
                break
            unit = payload[off : off + sz]
            off += sz
            ut = unit[0] & 0x1F
            if ut == 7:
                sps = unit
            elif ut == 8:
                pps = unit
    return sps, pps


def _is_h264_keyframe_start_rtp(pkt: bytes) -> bool:
    """True when an RFC 6184 RTP packet starts an SPS, STAP-A(SPS), or IDR."""
    parsed = _parse_rtp_payload(pkt)
    if parsed is None:
        return False
    _, payload = parsed
    if not payload:
        return False
    nal_type = payload[0] & 0x1F
    if nal_type in (5, 7):
        return True
    if nal_type == 24:
        return len(payload) > 3 and (payload[3] & 0x1F) in (5, 7)
    if nal_type == 28:  # FU-A: start bit (0x80) + IDR (5)
        return len(payload) > 1 and bool(payload[1] & 0x80) and (payload[1] & 0x1F) == 5
    return False


def _split_annexb_nals(data: bytes) -> list[bytes]:
    """Split an Annex-B H.264/HEVC byte stream into raw NAL units (no start codes)."""
    nals: list[bytes] = []
    n = len(data)
    pos = data.find(b"\x00\x00\x01")
    if pos < 0:
        return nals
    while pos >= 0:
        nal_start = pos + 3
        nxt = data.find(b"\x00\x00\x01", nal_start)
        if nxt < 0:
            nal_end = n
        else:
            nal_end = nxt - 1 if (nxt > nal_start and data[nxt - 1] == 0) else nxt
        if nal_end > nal_start:
            nals.append(data[nal_start:nal_end])
        pos = nxt
    return nals


def _first_nal_header_byte(payload: bytes) -> int | None:
    """Return the first NAL header byte after a 3/4-byte Annex-B start code."""
    idx = payload.find(b"\x00\x00\x01")
    if idx < 0 or idx + 3 >= len(payload):
        return None
    return payload[idx + 3]


def _sniff_es_codec(payload: bytes) -> str | None:
    """Sniff HEVC vs H.264 from a raw Annex-B video PES payload."""
    pos = 0
    for _ in range(8):
        idx = payload.find(b"\x00\x00\x01", pos)
        if idx < 0 or idx + 4 >= len(payload):
            break
        b0 = payload[idx + 3]
        b1 = payload[idx + 4]
        hevc_nt = (b0 >> 1) & 0x3F
        if hevc_nt in (32, 33, 34, 19, 20) and (b0 & 0x80) == 0 and (b1 & 0x07) == 1:
            return "hevc"
        h264_nt = b0 & 0x1F
        if h264_nt in (7, 8) and (b0 & 0x80) == 0:
            return "h264"
        pos = idx + 3
    return None


def _packetize_h264_rtp(
    nals: list[bytes],
    seq_box: list[int],
    ts_90k: int,
    ssrc: int,
) -> list[bytes]:
    """Packetize one H.264 Access Unit's NALs into RFC 6184 RTP packets."""
    # Drop empty / AUD (9) / filler (12) NALs
    filtered = [nal for nal in nals if nal and (nal[0] & 0x1F) not in (9, 12)]
    if not filtered:
        return []

    pkts: list[bytes] = []
    ts = ts_90k & 0xFFFFFFFF
    last_nal_idx = len(filtered) - 1
    seq = seq_box[0]

    for idx, nal in enumerate(filtered):
        is_last_nal = idx == last_nal_idx
        if len(nal) <= _MAX_RTP_PAYLOAD:
            m_pt = (0x80 if is_last_nal else 0x00) | _PT_H264
            hdr = struct.pack("!BBHII", 0x80, m_pt, seq & 0xFFFF, ts, ssrc)
            pkts.append(hdr + nal)
            seq = (seq + 1) & 0xFFFF
        else:
            fu_ind = (nal[0] & 0xE0) | 28
            nal_type = nal[0] & 0x1F
            body = nal[1:]
            max_chunk = _MAX_RTP_PAYLOAD - 2
            off = 0
            blen = len(body)
            while off < blen:
                end = min(off + max_chunk, blen)
                first = off == 0
                last = end == blen
                fu_hdr = nal_type | (0x80 if first else 0) | (0x40 if last else 0)
                m_pt = (0x80 if (last and is_last_nal) else 0x00) | _PT_H264
                hdr = struct.pack(
                    "!BBHIIBB", 0x80, m_pt, seq & 0xFFFF, ts, ssrc, fu_ind, fu_hdr
                )
                pkts.append(hdr + body[off:end])
                seq = (seq + 1) & 0xFFFF
                off = end

    seq_box[0] = seq
    return pkts


def _split_adts_frames(data: bytes) -> list[bytes]:
    """Split a buffer into individual ADTS AAC frames (sync 0xFFFx)."""
    frames: list[bytes] = []
    n = len(data)
    off = 0
    while off + 7 <= n:
        if data[off] != 0xFF or (data[off + 1] & 0xF0) != 0xF0:
            nxt = data.find(b"\xff", off + 1)
            if nxt < 0:
                break
            off = nxt
            continue
        flen = (
            ((data[off + 3] & 0x03) << 11)
            | (data[off + 4] << 3)
            | ((data[off + 5] >> 5) & 0x07)
        )
        if flen < 7 or off + flen > n:
            break
        frames.append(data[off : off + flen])
        off += flen
    return frames


# ---------------------------------------------------------------------------
# RTSP client state & server
# ---------------------------------------------------------------------------


@dataclass(eq=False)
class _RtspClient:
    writer: asyncio.StreamWriter
    session_id: str
    # track_id -> interleaved RTP channel number (even)
    send_tracks: dict[int, int] = field(default_factory=dict)
    # interleaved RTP channel number for incoming ONVIF backchannel audio
    backchannel_channel: int | None = None
    playing: bool = False
    video_synced: bool = False
    used_backchannel: bool = False
    out_q: asyncio.Queue[bytes | None] = field(
        default_factory=lambda: asyncio.Queue(maxsize=512)
    )
    write_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    writer_task: asyncio.Task[None] | None = None


class Hp7RtspServer:
    """Ultra-low-latency local RTSP server with direct in-process PyAV RTP."""

    def __init__(
        self,
        relay: "Hp7StreamRelay",
        talk_bridge: "Hp7TalkBridge | None" = None,
        *,
        ffmpeg_path: str = "ffmpeg",
        bind_host: str = "127.0.0.1",
        listen_port: int = 0,
        transcode_to_h264: bool = True,
    ) -> None:
        self._relay = relay
        self._talk_bridge = talk_bridge
        self._ffmpeg_path = ffmpeg_path
        self._bind_host = bind_host
        self._listen_port = listen_port
        self._transcode_to_h264 = transcode_to_h264

        self._server: asyncio.AbstractServer | None = None
        self._port: int = 0

        # Direct zero-buffer PyAV worker threads (1 video + 1 audio)
        self._pipe_lock = asyncio.Lock()
        self._direct_pair: (
            tuple[queue.Queue[bytes | None], queue.Queue[bytes | None]] | None
        ) = None
        self._direct_stop = threading.Event()
        self._force_idr = threading.Event()
        self._video_thread: threading.Thread | None = None
        self._audio_thread: threading.Thread | None = None
        self._idle_handle: asyncio.TimerHandle | None = None

        # Cached H.264 parameter sets (for SDP sprop-parameter-sets)
        self._sps: bytes | None = None
        self._pps: bytes | None = None
        self._ready_evt = asyncio.Event()

        self._clients: set[_RtspClient] = set()

    def request_keyframe(self) -> None:
        """Request an immediate H.264 IDR keyframe on the very next frame."""
        self._force_idr.set()

    @property
    def port(self) -> int:
        return self._port

    @property
    def rtsp_url(self) -> str:
        return f"rtsp://127.0.0.1:{self._port}/live"

    async def start(self) -> None:
        if self._server is not None:
            return
        self._server = await asyncio.start_server(
            self._handle_connection, self._bind_host, self._listen_port
        )
        sock = self._server.sockets[0]
        self._port = int(sock.getsockname()[1])
        _LOGGER.info(
            "Hp7RtspServer listening on rtsp://%s:%d/live (serial=%s)",
            self._bind_host,
            self._port,
            self._relay._serial,
        )

    async def stop(self) -> None:
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None
        for c in list(self._clients):
            with suppress(Exception):
                c.out_q.put_nowait(None)
            with suppress(Exception):
                c.writer.close()
        self._clients.clear()
        await self._stop_pipeline()
        if self._talk_bridge is not None:
            self._talk_bridge.stop()
        if self._server is not None:
            self._server.close()
            with suppress(Exception):
                await self._server.wait_closed()
            self._server = None
            self._port = 0

    # ------------------------------------------------------------------
    # Shared direct in-process PyAV -> RTP pipeline
    # ------------------------------------------------------------------

    async def _ensure_pipeline(self) -> bool:
        """Start the shared zero-buffer PyAV RTP producer if not already running."""
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None

        async with self._pipe_lock:
            if (
                self._video_thread is not None
                and self._video_thread.is_alive()
                and not self._direct_stop.is_set()
            ):
                return True

            await self._stop_pipeline_unlocked()

            try:
                v_q, a_q = await self._relay.subscribe_direct_es()
            except Exception as exc:  # noqa: BLE001
                _LOGGER.warning(
                    "Hp7RtspServer: subscribe_direct_es failed: %s", exc
                )
                return False

            if self._talk_bridge is not None:
                self._talk_bridge.prewarm_metadata_async()

            self._direct_pair = (v_q, a_q)
            self._direct_stop.clear()
            self._force_idr.set()
            self._sps = None
            self._pps = None
            self._ready_evt.clear()

            catchup = self._relay.direct_es_gop_snapshot()
            loop = asyncio.get_running_loop()
            t0 = time.monotonic()

            self._video_thread = threading.Thread(
                target=self._video_worker,
                args=(v_q, self._direct_stop, loop, t0, catchup),
                name=f"hp7-rtsp-vid-{self._relay._serial}",
                daemon=True,
            )
            self._audio_thread = threading.Thread(
                target=self._audio_worker,
                args=(a_q, self._direct_stop, loop, t0),
                name=f"hp7-rtsp-aud-{self._relay._serial}",
                daemon=True,
            )
            self._video_thread.start()
            self._audio_thread.start()
            _LOGGER.info(
                "Hp7RtspServer: started zero-buffer direct PyAV RTP pipeline (serial=%s)",
                self._relay._serial,
            )
            return True

    async def _stop_pipeline(self) -> None:
        async with self._pipe_lock:
            await self._stop_pipeline_unlocked()

    async def _stop_pipeline_unlocked(self) -> None:
        self._direct_stop.set()
        pair, self._direct_pair = self._direct_pair, None
        if pair is not None:
            v_q, a_q = pair
            self._relay.unsubscribe_direct_es(pair)
            for q in (v_q, a_q):
                with suppress(queue.Full):
                    q.put_nowait(None)

        vt, self._video_thread = self._video_thread, None
        at, self._audio_thread = self._audio_thread, None
        loop = asyncio.get_running_loop()
        for t in (vt, at):
            if t is not None and t.is_alive():
                with suppress(Exception):
                    await loop.run_in_executor(None, t.join, 2.0)
        self._ready_evt.clear()

    def _schedule_idle_stop(self) -> None:
        if self._clients:
            return
        if self._idle_handle is not None:
            self._idle_handle.cancel()
        loop = asyncio.get_running_loop()
        self._idle_handle = loop.call_later(
            _RTSP_IDLE_TIMEOUT,
            lambda: asyncio.create_task(self._idle_stop_if_empty()),
        )

    async def _idle_stop_if_empty(self) -> None:
        self._idle_handle = None
        if self._clients:
            return
        _LOGGER.debug("Hp7RtspServer: idle timeout — stopping direct PyAV RTP pipeline")
        await self._stop_pipeline()

    # ------------------------------------------------------------------
    # Direct PyAV Video Worker (zero buffered frames!)
    # ------------------------------------------------------------------

    def _video_worker(
        self,
        v_q: "queue.Queue[bytes | None]",
        stop_evt: threading.Event,
        loop: asyncio.AbstractEventLoop,
        t0: float,
        catchup_payloads: list[bytes] | None = None,
    ) -> None:
        import av

        codec: str | None = self._relay.detected_codec
        dec: Any = None
        enc: Any = None
        au_buf = bytearray()
        has_vcl = False
        got_keyframe = False

        ssrc = secrets.randbits(32)
        seq_box = [secrets.randbelow(65535)]
        last_ts = -1
        enc_pts = 0
        frames_out = 0

        def emit_h264_au(h264_bytes: bytes) -> None:
            nonlocal last_ts, frames_out
            nals = _split_annexb_nals(h264_bytes)
            if not nals:
                return
            ts = int((time.monotonic() - t0) * 90000) & 0xFFFFFFFF
            if last_ts >= 0 and ((ts - last_ts) & 0xFFFFFFFF) == 0:
                ts = (last_ts + 1) & 0xFFFFFFFF
            last_ts = ts
            pkts = _packetize_h264_rtp(nals, seq_box, ts, ssrc)
            if pkts:
                frames_out += 1
                with suppress(RuntimeError):
                    loop.call_soon_threadsafe(self._on_rtp_batch, 0, pkts)

        def process_au(au: bytes, *, encode: bool = True) -> None:
            nonlocal dec, enc, got_keyframe, enc_pts
            if not au:
                return
            if codec == "h264" or not self._transcode_to_h264:
                if encode:
                    emit_h264_au(au)
                return

            # Wait for first keyframe (VPS/SPS/PPS/IDR) before feeding HEVC decoder
            if not got_keyframe:
                if (
                    b"\x00\x00\x01\x40" not in au
                    and b"\x00\x00\x01\x42" not in au
                    and b"\x00\x00\x01\x26" not in au
                    and b"\x00\x00\x01\x28" not in au
                ):
                    return
                got_keyframe = True

            if dec is None:
                dec = av.CodecContext.create("hevc", "r")
                dec.thread_type = "SLICE"
                dec.thread_count = 4
                dec.flags |= av.codec.context.Flags.low_delay
                dec.open()

            try:
                frames = dec.decode(av.Packet(au))
            except Exception as exc:  # noqa: BLE001
                _LOGGER.debug("Hp7RtspServer: HEVC decode error: %s", exc)
                return

            if not encode:
                return

            for frame in frames:
                if enc is None:
                    enc = av.CodecContext.create("libx264", "w")
                    enc.width = frame.width
                    enc.height = frame.height
                    enc.pix_fmt = "yuv420p"
                    enc.time_base = Fraction(1, 90000)
                    enc.framerate = 15
                    enc.gop_size = 10
                    enc.max_b_frames = 0
                    enc.thread_count = 4
                    enc.options = {
                        "preset": "ultrafast",
                        "tune": "zerolatency",
                        "profile": "main",
                        "level": "4.1",
                        "crf": "23",
                        "maxrate": "4M",
                        "bufsize": "4M",
                        "x264-params": (
                            "keyint=10:min-keyint=1:scenecut=0:"
                            "sliced-threads=1:rc-lookahead=0:"
                            "sync-lookahead=0:bframes=0:repeat-headers=1"
                        ),
                    }
                    enc.open()
                frame.pts = enc_pts
                if self._force_idr.is_set():
                    self._force_idr.clear()
                    frame.pict_type = av.video.frame.PictureType.I
                else:
                    frame.pict_type = 0
                enc_pts += 6000
                try:
                    out_pkts = enc.encode(frame)
                except Exception as exc:  # noqa: BLE001
                    _LOGGER.debug("Hp7RtspServer: H.264 encode error: %s", exc)
                    continue
                for op in out_pkts:
                    b = bytes(op)
                    if b:
                        emit_h264_au(b)

        def feed_es_payload(payload: bytes, *, encode: bool) -> None:
            nonlocal codec, has_vcl
            if codec is None:
                codec = self._relay.detected_codec or _sniff_es_codec(payload)
                if codec is None:
                    return

            b0 = _first_nal_header_byte(payload)
            if codec == "hevc":
                is_non_vcl = b0 is not None and ((b0 >> 1) & 0x3F) in (
                    32, 33, 34, 35, 39, 40
                )
            else:
                is_non_vcl = b0 is not None and (b0 & 0x1F) in (6, 7, 8, 9)

            if is_non_vcl:
                if has_vcl and au_buf:
                    process_au(bytes(au_buf), encode=encode)
                    au_buf.clear()
                    has_vcl = False
                au_buf.extend(payload)
                return

            au_buf.extend(payload)
            has_vcl = True
            if len(payload) < 60000:
                process_au(bytes(au_buf), encode=encode)
                au_buf.clear()
                has_vcl = False

        try:
            # Silent HEVC GOP catch-up: decode cached frames since the camera's
            # last IDR (without encoding them) so the very first live frame can
            # emit an instant H.264 IDR instead of waiting up to 4s.
            if catchup_payloads:
                t_cu = time.monotonic()
                for idx, cp in enumerate(catchup_payloads):
                    if stop_evt.is_set():
                        return
                    is_last = idx == len(catchup_payloads) - 1
                    feed_es_payload(cp, encode=is_last)
                _LOGGER.debug(
                    "Hp7RtspServer: silent GOP catch-up (%d chunks) in %.0fms",
                    len(catchup_payloads),
                    (time.monotonic() - t_cu) * 1000,
                )

            while not stop_evt.is_set():
                try:
                    payload = v_q.get(timeout=0.1)
                except queue.Empty:
                    continue
                if payload is None:
                    break
                if not payload:
                    continue
                feed_es_payload(payload, encode=True)
        except Exception as exc:  # noqa: BLE001
            _LOGGER.warning("Hp7RtspServer: video worker exited: %s", exc)
        finally:
            _LOGGER.debug(
                "Hp7RtspServer: video worker done (frames_out=%d)", frames_out
            )
            if not stop_evt.is_set():
                # Upstream dropped — close active clients so go2rtc reconnects cleanly
                with suppress(RuntimeError):
                    loop.call_soon_threadsafe(self._notify_upstream_eof)

    # ------------------------------------------------------------------
    # Direct PyAV Audio Worker (Opus 48 kHz WebRTC + AAC-LC 16 kHz HLS)
    # ------------------------------------------------------------------

    def _audio_worker(
        self,
        a_q: "queue.Queue[bytes | None]",
        stop_evt: threading.Event,
        loop: asyncio.AbstractEventLoop,
        t0: float,
    ) -> None:
        import av

        opus_ssrc = secrets.randbits(32)
        opus_seq = secrets.randbelow(65535)
        opus_ts: int | None = None

        aac_ssrc = secrets.randbits(32)
        aac_seq = secrets.randbelow(65535)
        aac_ts: int | None = None

        dec: Any = None
        resampler: Any = None
        fifo: Any = None
        opus_enc: Any = None
        opus_pts = 0

        try:
            dec = av.CodecContext.create("aac", "r")
            dec.open()
            resampler = av.AudioResampler(format="s16", layout="mono", rate=48000)
            fifo = av.AudioFifo()
            opus_enc = av.CodecContext.create("libopus", "w")
            opus_enc.sample_rate = 48000
            opus_enc.layout = "mono"
            opus_enc.format = "s16"
            opus_enc.bit_rate = 32000
            opus_enc.options = {"application": "lowdelay", "frame_duration": "20"}
            opus_enc.open()
            opus_frame_samples = opus_enc.frame_size or 960
        except Exception as exc:  # noqa: BLE001
            _LOGGER.warning("Hp7RtspServer: audio codec init failed: %s", exc)
            return

        try:
            while not stop_evt.is_set():
                try:
                    payload = a_q.get(timeout=0.1)
                except queue.Empty:
                    continue
                if payload is None:
                    break
                if not payload:
                    continue

                # Drain stale backlog if audio ever fell >3 frames (~192 ms) behind
                while a_q.qsize() > 3:
                    nxt = a_q.get_nowait()
                    if nxt is None:
                        return
                    payload = nxt

                adts_frames = _split_adts_frames(payload)
                if not adts_frames:
                    continue

                now = time.monotonic()
                aac_pkts: list[bytes] = []
                opus_pkts: list[bytes] = []

                for af in adts_frames:
                    # 1. Zero-transcode Track 2 (RFC 3640 AAC-LC 16 kHz)
                    hdr_len = 7 if (af[1] & 0x01) else 9
                    if len(af) > hdr_len:
                        raw_aac = af[hdr_len:]
                        wall_16k = int((now - t0) * 16000) & 0xFFFFFFFF
                        if aac_ts is None:
                            aac_ts = wall_16k
                        else:
                            drift = (wall_16k - aac_ts) & 0xFFFFFFFF
                            if 2400 < drift < 0x80000000:
                                aac_ts = wall_16k
                        au_hdr = struct.pack("!HH", 16, len(raw_aac) << 3)
                        rtp_hdr = struct.pack(
                            "!BBHII",
                            0x80,
                            0x80 | _PT_AAC,
                            aac_seq & 0xFFFF,
                            aac_ts & 0xFFFFFFFF,
                            aac_ssrc,
                        )
                        aac_pkts.append(rtp_hdr + au_hdr + raw_aac)
                        aac_seq = (aac_seq + 1) & 0xFFFF
                        aac_ts = (aac_ts + 1024) & 0xFFFFFFFF

                    # 2. Low-delay Track 1 (RFC 7587 Opus 48 kHz for WebRTC)
                    try:
                        decoded = dec.decode(av.Packet(af))
                    except Exception:  # noqa: BLE001
                        continue
                    for df in decoded:
                        for rf in resampler.resample(df):
                            if rf.samples > 0:
                                fifo.write(rf)

                    while fifo.samples >= opus_frame_samples:
                        ef = fifo.read(opus_frame_samples)
                        if ef is None:
                            break
                        ef.pts = opus_pts
                        opus_pts += ef.samples
                        for op in opus_enc.encode(ef):
                            ob = bytes(op)
                            if not ob:
                                continue
                            wall_48k = int((time.monotonic() - t0) * 48000) & 0xFFFFFFFF
                            if opus_ts is None:
                                opus_ts = wall_48k
                            else:
                                drift = (wall_48k - opus_ts) & 0xFFFFFFFF
                                if 7200 < drift < 0x80000000:
                                    opus_ts = wall_48k
                            rtp_hdr = struct.pack(
                                "!BBHII",
                                0x80,
                                _PT_OPUS,
                                opus_seq & 0xFFFF,
                                opus_ts & 0xFFFFFFFF,
                                opus_ssrc,
                            )
                            opus_pkts.append(rtp_hdr + ob)
                            opus_seq = (opus_seq + 1) & 0xFFFF
                            opus_ts = (opus_ts + opus_frame_samples) & 0xFFFFFFFF

                if opus_pkts:
                    with suppress(RuntimeError):
                        loop.call_soon_threadsafe(self._on_rtp_batch, 1, opus_pkts)
                if aac_pkts:
                    with suppress(RuntimeError):
                        loop.call_soon_threadsafe(self._on_rtp_batch, 2, aac_pkts)
        except Exception as exc:  # noqa: BLE001
            _LOGGER.debug("Hp7RtspServer: audio worker exited: %s", exc)

    def _notify_upstream_eof(self) -> None:
        for c in list(self._clients):
            with suppress(Exception):
                c.out_q.put_nowait(None)

    # ------------------------------------------------------------------
    # RTP ingress & fan-out (event loop thread)
    # ------------------------------------------------------------------

    def _on_rtp_batch(self, track_id: int, pkts: list[bytes]) -> None:
        for pkt in pkts:
            self._on_rtp_packet(track_id, pkt)

    def _on_rtp_packet(self, track_id: int, pkt: bytes) -> None:
        if len(pkt) < 12:
            return
        if track_id == 0:
            sps, pps = _extract_h264_sps_pps_from_rtp(pkt)
            if sps is not None:
                self._sps = sps
            if pps is not None:
                self._pps = pps
            if (
                self._sps is not None
                and self._pps is not None
                and not self._ready_evt.is_set()
            ):
                self._ready_evt.set()

        if not self._clients:
            return

        plen = len(pkt)
        is_kf_start = (track_id == 0) and _is_h264_keyframe_start_rtp(pkt)
        for client in list(self._clients):
            if not client.playing:
                continue
            ch = client.send_tracks.get(track_id)
            if ch is None:
                continue
            if track_id == 0 and not client.video_synced:
                if not is_kf_start:
                    continue
                client.video_synced = True
            framed = struct.pack("!BBH", 0x24, ch, plen) + pkt
            try:
                client.out_q.put_nowait(framed)
            except asyncio.QueueFull:
                with suppress(asyncio.QueueEmpty):
                    client.out_q.get_nowait()
                with suppress(asyncio.QueueFull):
                    client.out_q.put_nowait(framed)

    # ------------------------------------------------------------------
    # SDP generation
    # ------------------------------------------------------------------

    def _build_sdp(self, *, include_backchannel: bool) -> str:
        sprop = ""
        if self._sps and self._pps:
            b64_sps = base64.b64encode(self._sps).decode("ascii")
            b64_pps = base64.b64encode(self._pps).decode("ascii")
            profile_id = self._sps[1:4].hex() if len(self._sps) >= 4 else "4d4029"
            sprop = f";profile-level-id={profile_id};sprop-parameter-sets={b64_sps},{b64_pps}"

        dir_attr = ["a=recvonly"] if include_backchannel else []
        lines = [
            "v=0",
            "o=- 0 0 IN IP4 127.0.0.1",
            "s=EZVIZ HP7 Live",
            "c=IN IP4 0.0.0.0",
            "t=0 0",
            "a=control:*",
            # Track 0: H.264 video
            f"m=video 0 RTP/AVP {_PT_H264}",
            f"a=rtpmap:{_PT_H264} H264/90000",
            f"a=fmtp:{_PT_H264} packetization-mode=1{sprop}",
            *dir_attr,
            "a=control:trackID=0",
            # Track 1: Opus audio (WebRTC native)
            f"m=audio 0 RTP/AVP {_PT_OPUS}",
            f"a=rtpmap:{_PT_OPUS} opus/48000/2",
            f"a=fmtp:{_PT_OPUS} minptime=10;useinbandfec=1",
            *dir_attr,
            "a=control:trackID=1",
            # Track 2: AAC-LC 16 kHz mono (HLS / recording native)
            f"m=audio 0 RTP/AVP {_PT_AAC}",
            f"a=rtpmap:{_PT_AAC} mpeg4-generic/16000/1",
            (
                f"a=fmtp:{_PT_AAC} streamtype=5;profile-level-id=1;mode=AAC-hbr;"
                "sizelength=13;indexlength=3;indexdeltalength=3;config=1408"
            ),
            *dir_attr,
            "a=control:trackID=2",
        ]

        if include_backchannel and self._talk_bridge is not None:
            lines += [
                f"m=audio 0 RTP/AVP {_PT_BC_OPUS} {_PT_BC_PCMU} {_PT_BC_PCMA}",
                f"a=rtpmap:{_PT_BC_OPUS} opus/48000/2",
                f"a=rtpmap:{_PT_BC_PCMU} PCMU/8000",
                f"a=rtpmap:{_PT_BC_PCMA} PCMA/8000",
                "a=sendonly",
                "a=control:trackID=3",
            ]

        return "\r\n".join(lines) + "\r\n"

    # ------------------------------------------------------------------
    # RTSP connection handler
    # ------------------------------------------------------------------

    async def _send_raw(self, client: _RtspClient, data: bytes) -> None:
        async with client.write_lock:
            client.writer.write(data)
            await client.writer.drain()

    async def _client_writer_loop(self, client: _RtspClient) -> None:
        try:
            while True:
                item = await client.out_q.get()
                if item is None:
                    return
                # Batch any already-queued RTP frames into one TCP write
                buf = bytearray(item)
                while len(buf) < 32768:
                    try:
                        nxt = client.out_q.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if nxt is None:
                        async with client.write_lock:
                            client.writer.write(buf)
                            await client.writer.drain()
                        return
                    buf.extend(nxt)
                async with client.write_lock:
                    client.writer.write(buf)
                    await client.writer.drain()
        except (ConnectionResetError, BrokenPipeError, OSError, asyncio.CancelledError):
            return

    def _handle_backchannel_rtp(self, client: _RtspClient, rtp_pkt: bytes) -> None:
        if self._talk_bridge is None:
            return
        parsed = _parse_rtp_payload(rtp_pkt)
        if parsed is None:
            return
        pt, payload = parsed
        if not payload:
            return
        client.used_backchannel = True
        if pt == _PT_BC_OPUS or (96 <= pt <= 127):
            self._talk_bridge.feed_rtp("opus", payload, sample_rate=48000, channels=2)
        elif pt == _PT_BC_PCMU:
            self._talk_bridge.feed_rtp("pcmu", payload, sample_rate=8000, channels=1)
        elif pt == _PT_BC_PCMA:
            self._talk_bridge.feed_rtp("pcma", payload, sample_rate=8000, channels=1)

    async def _handle_connection(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        # Disable Nagle on localhost RTSP socket so every RTP frame flushes immediately
        sock = writer.get_extra_info("socket")
        if sock is not None:
            with suppress(OSError):
                import socket as _socket

                sock.setsockopt(_socket.IPPROTO_TCP, _socket.TCP_NODELAY, 1)

        session_id = secrets.token_hex(6)
        client = _RtspClient(writer=writer, session_id=session_id)
        self._clients.add(client)
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None

        next_ch = 0
        try:
            while True:
                first = await reader.readexactly(1)
                if first == b"$":
                    hdr_rest = await reader.readexactly(3)
                    ch = hdr_rest[0]
                    length = struct.unpack("!H", hdr_rest[1:3])[0]
                    payload = await reader.readexactly(length) if length else b""
                    if (
                        client.backchannel_channel is not None
                        and ch == client.backchannel_channel
                    ):
                        self._handle_backchannel_rtp(client, payload)
                    continue

                rest_line = await reader.readline()
                if not rest_line:
                    break
                req_line = (first + rest_line).decode("ascii", errors="replace").strip()
                if not req_line:
                    continue
                parts = req_line.split(" ")
                if len(parts) < 2:
                    continue
                method, uri = parts[0].upper(), parts[1]

                headers: dict[str, str] = {}
                while True:
                    hline = await reader.readline()
                    if not hline or hline in (b"\r\n", b"\n"):
                        break
                    text = hline.decode("ascii", errors="replace").strip()
                    if ":" in text:
                        k, v = text.split(":", 1)
                        headers[k.strip().lower()] = v.strip()

                clen = int(headers.get("content-length") or 0)
                if clen > 0:
                    await reader.readexactly(clen)

                cseq = headers.get("cseq", "1")

                if method == "OPTIONS":
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))

                elif method == "DESCRIBE":
                    ok = await self._ensure_pipeline()
                    if not ok:
                        await self._send_raw(
                            client,
                            f"RTSP/1.0 503 Service Unavailable\r\nCSeq: {cseq}\r\n\r\n".encode(
                                "ascii"
                            ),
                        )
                        continue

                    if not self._ready_evt.is_set():
                        with suppress(asyncio.TimeoutError):
                            await asyncio.wait_for(
                                self._ready_evt.wait(), timeout=_READY_TIMEOUT
                            )

                    req_hdr = headers.get("require", "").lower()
                    ua_hdr = headers.get("user-agent", "").lower()
                    want_bc = (
                        "www.onvif.org/ver20/backchannel" in req_hdr
                        or "go2rtc" in ua_hdr
                    )
                    _LOGGER.info(
                        "Hp7RtspServer: DESCRIBE ua=%r require=%r want_bc=%s sps=%s",
                        headers.get("user-agent", ""),
                        headers.get("require", ""),
                        want_bc,
                        self._sps is not None,
                    )
                    sdp = self._build_sdp(include_backchannel=want_bc).encode("ascii")
                    base_uri = uri if uri.endswith("/") else uri + "/"
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        f"Content-Base: {base_uri}\r\n"
                        "Content-Type: application/sdp\r\n"
                        f"Content-Length: {len(sdp)}\r\n"
                        "\r\n"
                    ).encode("ascii") + sdp
                    await self._send_raw(client, resp)

                elif method == "SETUP":
                    m_tid = re.search(r"trackID=(\d+)", uri)
                    track_id = int(m_tid.group(1)) if m_tid else 0
                    transport = headers.get("transport", "")
                    m_il = re.search(r"interleaved=(\d+)(?:-(\d+))?", transport)
                    if m_il:
                        c1 = int(m_il.group(1))
                        c2 = int(m_il.group(2)) if m_il.group(2) else c1 + 1
                    else:
                        c1, c2 = next_ch, next_ch + 1
                        next_ch += 2

                    if track_id == 3:
                        client.backchannel_channel = c1
                        _LOGGER.info(
                            "Hp7RtspServer: client set up ONVIF backchannel on ch=%d",
                            c1,
                        )
                    else:
                        client.send_tracks[track_id] = c1

                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        f"Session: {client.session_id};timeout=60\r\n"
                        f"Transport: RTP/AVP/TCP;unicast;interleaved={c1}-{c2}\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))

                elif method == "PLAY":
                    await self._ensure_pipeline()
                    self.request_keyframe()
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        f"Session: {client.session_id}\r\n"
                        "Range: npt=0.000-\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))
                    client.video_synced = False
                    client.playing = True
                    if client.writer_task is None:
                        client.writer_task = asyncio.create_task(
                            self._client_writer_loop(client)
                        )

                elif method in ("GET_PARAMETER", "SET_PARAMETER"):
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        f"Session: {client.session_id}\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))

                elif method == "TEARDOWN":
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        f"Session: {client.session_id}\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))
                    break

                else:
                    resp = (
                        "RTSP/1.0 405 Method Not Allowed\r\n"
                        f"CSeq: {cseq}\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))

        except (
            asyncio.IncompleteReadError,
            ConnectionResetError,
            BrokenPipeError,
            OSError,
            asyncio.CancelledError,
        ):
            pass
        finally:
            client.playing = False
            self._clients.discard(client)
            if client.writer_task is not None:
                with suppress(asyncio.QueueFull):
                    client.out_q.put_nowait(None)
                with suppress(Exception):
                    await asyncio.wait_for(client.writer_task, timeout=1.0)
            if client.used_backchannel and self._talk_bridge is not None:
                if not any(c.backchannel_channel is not None for c in self._clients):
                    self._talk_bridge.stop()
            with suppress(Exception):
                writer.close()
                await writer.wait_closed()
            self._schedule_idle_stop()
