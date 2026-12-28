"""Lightweight local RTSP-over-TCP server with ONVIF two-way audio backchannel.

Bridges ``Hp7StreamRelay`` (local MPEG-TS) into an entity-bound RTSP URL
(``rtsp://127.0.0.1:<port>/live``) that works natively with:
  - Home Assistant's built-in ``go2rtc`` WebRTC provider (eliminating the
    ``tcp://`` ``MissingField: url`` crash and any external ``go2rtc.yaml``)
  - AlexxIT's ``WebRTC Camera`` card (``entity: camera.*_live``)
  - ``Advanced Camera Card`` (``camera_entity: camera.*_live``)
  - Home Assistant's ``stream`` / HLS / recording pipeline

Architecture:
  - One shared low-latency FFmpeg transcoder starts lazily on first RTSP viewer
    and stops after ``RTSP_IDLE_TIMEOUT`` seconds with no viewers (0% CPU idle).
  - Video: HEVC -> H.264 (``libx264 veryfast zerolatency``, 1s IDR with repeated
    SPS/PPS) or ``copy`` when the doorbell already emits H.264.
  - Audio (doorbell -> viewer): Opus 48 kHz (zero-transcode WebRTC) + AAC-LC
    16 kHz (native HLS/MSE/recording).
  - Backchannel (viewer -> doorbell): advertises ONVIF ``a=sendonly`` track
    (``opus/48000/2``, ``PCMU/8000``, ``PCMA/8000``) whenever the client sends
    ``Require: www.onvif.org/ver20/backchannel``, forwarding incoming RTP
    audio payloads directly to ``Hp7TalkBridge`` (Cloud TTS).
"""

from __future__ import annotations

import asyncio
import base64
from contextlib import suppress
from dataclasses import dataclass, field
import logging
import re
import secrets
import socket
import struct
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

_TRACK_PT: dict[int, int] = {
    0: _PT_H264,
    1: _PT_OPUS,
    2: _PT_AAC,
}

_RTSP_IDLE_TIMEOUT = 12.0
_READY_TIMEOUT = 15.0
_FFMPEG_KILL_TIMEOUT = 2.0


def _free_udp_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])
    finally:
        s.close()


def _parse_rtp_payload(pkt: bytes) -> tuple[int, bytes] | None:
    """Return ``(payload_type, payload_bytes)`` from an RTP packet, or None."""
    if len(pkt) < 12:
        return None
    b0 = pkt[0]
    if (b0 >> 6) != 2:  # RTP version 2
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
    if nal_type in (5, 7):  # IDR or SPS
        return True
    if nal_type == 24:  # STAP-A
        return len(payload) > 3 and (payload[3] & 0x1F) in (5, 7)
    if nal_type == 28:  # FU-A: start bit (0x80) + IDR (5)
        return len(payload) > 1 and bool(payload[1] & 0x80) and (payload[1] & 0x1F) == 5
    return False


@dataclass(eq=False)
class _RtspClient:
    writer: asyncio.StreamWriter
    session_id: str
    # track_id -> interleaved RTP channel number (even)
    send_tracks: dict[int, int] = field(default_factory=dict)
    # interleaved RTP channel number for incoming ONVIF backchannel audio
    backchannel_channel: int | None = None
    # True when this TCP connection is our local FFmpeg ANNOUNCE/RECORD ingest
    is_ingest: bool = False
    # interleaved RTP channel -> track_id (0=H264, 1=Opus, 2=AAC) for ingest
    ingest_channels: dict[int, int] = field(default_factory=dict)
    # control path / streamid -> track_id parsed from ANNOUNCE SDP
    ingest_control_map: dict[str, int] = field(default_factory=dict)
    playing: bool = False
    video_synced: bool = False
    used_backchannel: bool = False
    # Queue of pre-framed RTSP interleaved bytes ($ + ch + len + rtp)
    out_q: asyncio.Queue[bytes | None] = field(
        default_factory=lambda: asyncio.Queue(maxsize=512)
    )
    write_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    writer_task: asyncio.Task[None] | None = None


class Hp7RtspServer:
    """Local asyncio RTSP server with shared H.264/Opus/AAC transcoder and talkback."""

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

        # Shared FFmpeg transcoder state
        self._pipe_lock = asyncio.Lock()
        self._proc: asyncio.subprocess.Process | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._wait_task: asyncio.Task[None] | None = None
        self._udp_transports: list[asyncio.DatagramTransport] = []
        self._idle_handle: asyncio.TimerHandle | None = None

        # Cached H.264 parameter sets (captured from RTP stream for SDP)
        self._sps: bytes | None = None
        self._pps: bytes | None = None
        self._sps_rtp: bytes | None = None
        self._pps_rtp: bytes | None = None
        self._ready_evt = asyncio.Event()

        self._clients: set[_RtspClient] = set()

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
    # Shared FFmpeg -> UDP RTP pipeline
    # ------------------------------------------------------------------

    async def _ensure_pipeline(self) -> bool:
        """Start the shared FFmpeg RTP producer if not already running."""
        if self._idle_handle is not None:
            self._idle_handle.cancel()
            self._idle_handle = None

        async with self._pipe_lock:
            if self._proc is not None and self._proc.returncode is None:
                return True

            await self._stop_pipeline_unlocked()

            if self._relay.port == 0:
                _LOGGER.warning("Hp7RtspServer: relay port is 0, cannot start")
                return False

            # Prewarm the underlying LAN/VTM source and Cloud TTS metadata
            # so pressing Talk pays zero cloud HTTP latency.
            await self._relay.prewarm()
            if self._talk_bridge is not None:
                self._talk_bridge.prewarm_metadata_async()

            self._sps = None
            self._pps = None
            self._sps_rtp = None
            self._pps_rtp = None
            self._ready_evt.clear()

            # Decide whether to transcode video to H.264
            detected = self._relay.detected_codec
            need_h264_transcode = self._transcode_to_h264 and (detected != "h264")

            upstream = f"tcp://127.0.0.1:{self._relay.port}"
            cmd = [
                self._ffmpeg_path,
                "-hide_banner",
                "-loglevel",
                "warning",
                "-fflags",
                "+discardcorrupt+flush_packets",
                "-flags",
                "low_delay",
                "-analyzeduration",
                "1500000",
                "-probesize",
                "1500000",
                "-max_delay",
                "0",
                "-f",
                "mpegts",
                "-i",
                upstream,
            ]

            # Output 0: H.264 RTP
            cmd += ["-map", "0:v:0"]
            if need_h264_transcode:
                cmd += [
                    "-c:v",
                    "libx264",
                    "-preset",
                    "superfast",
                    "-tune",
                    "zerolatency",
                    "-profile:v",
                    "main",
                    "-level:v",
                    "4.1",
                    "-crf",
                    "23",
                    "-maxrate",
                    "4M",
                    "-bufsize",
                    "4M",
                    "-g",
                    "15",
                    "-keyint_min",
                    "15",
                    "-sc_threshold",
                    "0",
                    "-bf",
                    "0",
                    "-threads",
                    "3",
                    "-pix_fmt",
                    "yuv420p",
                    "-x264-params",
                    "repeat-headers=1",
                ]
            else:
                cmd += ["-c:v", "copy"]

            # Track 1: Opus 48 kHz (native WebRTC audio, zero transcode in go2rtc)
            cmd += [
                "-map",
                "0:a:0?",
                "-c:a:0",
                "libopus",
                "-ar:a:0",
                "48000",
                "-ac:a:0",
                "1",
                "-b:a:0",
                "32k",
                "-application:a:0",
                "lowdelay",
                "-frame_duration:a:0",
                "20",
            ]

            # Track 2: AAC-LC 16 kHz (native HLS / MSE / recording audio)
            cmd += [
                "-map",
                "0:a:0?",
                "-c:a:1",
                "aac",
                "-ar:a:1",
                "16000",
                "-ac:a:1",
                "1",
                "-b:a:1",
                "32k",
            ]

            # Publish all tracks over a single lossless RTSP-over-TCP loopback
            # connection so big 2K H.264 IDR bursts never drop packets on
            # small Linux UDP rmem buffers.
            cmd += [
                "-rtsp_transport",
                "tcp",
                "-f",
                "rtsp",
                f"rtsp://127.0.0.1:{self._port}/ingest",
            ]

            _LOGGER.info(
                "Hp7RtspServer: starting shared TCP-RTSP producer (transcode=%s, detected=%s)",
                need_h264_transcode,
                detected,
            )
            self._proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            if self._proc.stderr is not None:
                self._stderr_task = asyncio.create_task(
                    self._drain_stderr(self._proc.stderr)
                )
            self._wait_task = asyncio.create_task(self._watch_proc(self._proc))
            return True

    async def _drain_stderr(self, stream: asyncio.StreamReader) -> None:
        try:
            while True:
                line = await stream.readline()
                if not line:
                    return
                text = line.decode(errors="replace").rstrip()
                if text:
                    _LOGGER.debug("Hp7RtspServer ffmpeg | %s", text)
        except asyncio.CancelledError:
            return
        except Exception:  # noqa: BLE001
            return

    async def _watch_proc(self, proc: asyncio.subprocess.Process) -> None:
        try:
            rc = await proc.wait()
            if proc is self._proc:
                _LOGGER.debug("Hp7RtspServer: shared FFmpeg exited (rc=%s)", rc)
                # Close active clients so go2rtc cleanly reconnects if needed
                for c in list(self._clients):
                    with suppress(Exception):
                        c.out_q.put_nowait(None)
        except asyncio.CancelledError:
            return

    async def _stop_pipeline(self) -> None:
        async with self._pipe_lock:
            await self._stop_pipeline_unlocked()

    async def _stop_pipeline_unlocked(self) -> None:
        proc, self._proc = self._proc, None
        if self._wait_task is not None:
            self._wait_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await self._wait_task
            self._wait_task = None
        if proc is not None:
            if proc.returncode is None:
                with suppress(ProcessLookupError):
                    proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=_FFMPEG_KILL_TIMEOUT)
                except asyncio.TimeoutError:
                    with suppress(ProcessLookupError):
                        proc.kill()
                    with suppress(Exception):
                        await asyncio.wait_for(proc.wait(), timeout=1.0)
        if self._stderr_task is not None:
            self._stderr_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await self._stderr_task
            self._stderr_task = None
        for tr in self._udp_transports:
            with suppress(Exception):
                tr.close()
        self._udp_transports.clear()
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
        _LOGGER.debug("Hp7RtspServer: idle timeout — stopping shared RTP producer")
        await self._stop_pipeline()

    # ------------------------------------------------------------------
    # RTP ingress & fan-out
    # ------------------------------------------------------------------

    def _on_rtp_packet(self, track_id: int, pkt: bytes) -> None:
        if len(pkt) < 12:
            return
        if track_id == 0:
            sps, pps = _extract_h264_sps_pps_from_rtp(pkt)
            if sps is not None:
                self._sps = sps
                self._sps_rtp = pkt
            if pps is not None:
                self._pps = pps
                self._pps_rtp = pkt
            if self._sps is not None and self._pps is not None and not self._ready_evt.is_set():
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
                # Drop oldest frame to keep latency strictly bounded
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
            # ONVIF Streaming Spec §5.2.2: a=sendonly in DESCRIBE SDP advertises
            # a client-to-camera backchannel audio track.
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
                async with client.write_lock:
                    client.writer.write(item)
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
                    # Interleaved binary RTP/RTCP frame from client or FFmpeg ingest
                    hdr_rest = await reader.readexactly(3)
                    ch = hdr_rest[0]
                    length = struct.unpack("!H", hdr_rest[1:3])[0]
                    payload = await reader.readexactly(length) if length else b""
                    if client.is_ingest:
                        track_id = client.ingest_channels.get(ch)
                        if track_id is not None and len(payload) >= 12:
                            target_pt = _TRACK_PT.get(track_id)
                            if target_pt is not None and (payload[1] & 0x7F) != target_pt:
                                b = bytearray(payload)
                                b[1] = (b[1] & 0x80) | target_pt
                                payload = bytes(b)
                            self._on_rtp_packet(track_id, payload)
                    elif (
                        client.backchannel_channel is not None
                        and ch == client.backchannel_channel
                    ):
                        self._handle_backchannel_rtp(client, payload)
                    continue

                # RTSP text request line + headers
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
                body = await reader.readexactly(clen) if clen > 0 else b""

                cseq = headers.get("cseq", "1")

                if method == "OPTIONS":
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        "Public: OPTIONS, DESCRIBE, ANNOUNCE, SETUP, PLAY, RECORD, TEARDOWN, GET_PARAMETER\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))

                elif method == "ANNOUNCE":
                    client.is_ingest = True
                    self._clients.discard(client)
                    self._parse_announce_sdp(client, body.decode("ascii", errors="replace"))
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        f"Session: {client.session_id};timeout=60\r\n"
                        "\r\n"
                    )
                    await self._send_raw(client, resp.encode("ascii"))

                elif method == "RECORD":
                    resp = (
                        "RTSP/1.0 200 OK\r\n"
                        f"CSeq: {cseq}\r\n"
                        f"Session: {client.session_id}\r\n"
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
                    # Always advertise the ONVIF backchannel track to go2rtc
                    # (even on an initial recvonly DESCRIBE) so go2rtc keeps
                    # audio sendonly ready when the user later presses Talk.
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
                    transport = headers.get("transport", "")
                    m_il = re.search(r"interleaved=(\d+)(?:-(\d+))?", transport)
                    if m_il:
                        c1 = int(m_il.group(1))
                        c2 = int(m_il.group(2)) if m_il.group(2) else c1 + 1
                    else:
                        c1, c2 = next_ch, next_ch + 1
                        next_ch += 2

                    if client.is_ingest or "mode=record" in transport.lower():
                        client.is_ingest = True
                        self._clients.discard(client)
                        ctrl = uri.rstrip("/").rsplit("/", 1)[-1]
                        track_id = client.ingest_control_map.get(ctrl)
                        if track_id is None:
                            m_sid = re.search(r"(?:streamid|trackID)=(\d+)", uri)
                            track_id = int(m_sid.group(1)) if m_sid else len(client.ingest_channels)
                        client.ingest_channels[c1] = track_id
                        resp = (
                            "RTSP/1.0 200 OK\r\n"
                            f"CSeq: {cseq}\r\n"
                            f"Session: {client.session_id};timeout=60\r\n"
                            f"Transport: RTP/AVP/TCP;unicast;interleaved={c1}-{c2};mode=record\r\n"
                            "\r\n"
                        )
                        await self._send_raw(client, resp.encode("ascii"))
                    else:
                        m_tid = re.search(r"trackID=(\d+)", uri)
                        track_id = int(m_tid.group(1)) if m_tid else 0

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
                # Only stop if no other connected client holds a backchannel
                if not any(c.backchannel_channel is not None for c in self._clients):
                    self._talk_bridge.stop()
            with suppress(Exception):
                writer.close()
                await writer.wait_closed()
            if not client.is_ingest:
                self._schedule_idle_stop()

    def _parse_announce_sdp(self, client: _RtspClient, sdp: str) -> None:
        """Map FFmpeg ANNOUNCE media sections to track IDs (0=H264, 1=Opus, 2=AAC)."""
        cur_media = ""
        cur_codec = ""
        for raw_line in sdp.splitlines():
            line = raw_line.strip()
            if line.startswith("m="):
                cur_media = line[2:].split(" ", 1)[0].lower()
                cur_codec = ""
            elif line.startswith("a=rtpmap:"):
                cur_codec = line.lower()
            elif line.startswith("a=fmtp:") and "sprop-parameter-sets=" in line:
                m = re.search(r"sprop-parameter-sets=([^;\s]+)", line)
                if m:
                    parts = m.group(1).split(",")
                    if len(parts) >= 2:
                        with suppress(Exception):
                            self._sps = base64.b64decode(parts[0])
                            self._pps = base64.b64decode(parts[1])
                            self._ready_evt.set()
            elif line.startswith("a=control:") and cur_media:
                ctrl = line[len("a=control:"):].strip().rstrip("/").rsplit("/", 1)[-1]
                if cur_media == "video":
                    client.ingest_control_map[ctrl] = 0
                elif cur_media == "audio":
                    if "opus" in cur_codec:
                        client.ingest_control_map[ctrl] = 1
                    else:
                        client.ingest_control_map[ctrl] = 2
