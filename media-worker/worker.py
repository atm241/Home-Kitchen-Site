#!/usr/bin/env python3
"""Optional media extraction worker for Simmer.

Downloads short cooking videos with yt-dlp inside a throwaway temp directory,
extracts up to 4 evenly-spaced JPEG keyframes with ffmpeg, and transcribes
spoken audio via an OpenAI-compatible transcription endpoint (or optional
faster-whisper if installed).

Endpoints:
  GET  /health   -> 200 {"status": "ok"}
  POST /extract  -> 200 {"title", "author", "description", "transcript",
                         "frames", "thumbnail_base64"}
"""

from __future__ import annotations

import base64
import glob
import hmac
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

PORT = int(os.environ.get("PORT", "8090"))
MAX_BODY_BYTES = 64 * 1024
MAX_DURATION_SEC = 360
MAX_FILESIZE = "50M"
MAX_FRAMES = 4
FRAME_MAX_WIDTH = 768
YTDLP_TIMEOUT_SEC = 90
FFMPEG_TIMEOUT_SEC = 45
TRANSCRIBE_TIMEOUT_SEC = 90

_WHISPER_MODEL: Any = None


def _is_private_or_loopback_host(hostname: str) -> bool:
    host = hostname.strip().lower().rstrip(".")
    if not host or host in {"localhost", "localhost.localdomain"} or host.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(host)
        return (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        )
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
        for info in infos:
            addr = info[4][0]
            ip = ipaddress.ip_address(addr)
            if (
                ip.is_private
                or ip.is_loopback
                or ip.is_link_local
                or ip.is_multicast
                or ip.is_reserved
                or ip.is_unspecified
            ):
                return True
    except OSError:
        # Let yt-dlp surface DNS errors for non-local hostnames.
        return False
    return False


def validate_http_url(raw_url: Any) -> str:
    if not isinstance(raw_url, str):
        raise ValueError("URL must be a string")
    url = raw_url.strip()
    if not url or len(url) > 2048:
        raise ValueError("URL is required")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("Only http(s) URLs are supported")
    if _is_private_or_loopback_host(parsed.hostname):
        raise ValueError("Private or local network URLs are not allowed")
    return url


def _probe_duration_sec(video_path: Path) -> float | None:
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(video_path),
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        val = float((proc.stdout or "").strip())
        if val > 0:
            return val
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None


def _extract_audio(video_path: Path, tmpdir: Path) -> Path | None:
    audio_path = tmpdir / "audio.mp3"
    try:
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(video_path),
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-b:a",
                "48k",
                str(audio_path),
            ],
            capture_output=True,
            timeout=FFMPEG_TIMEOUT_SEC,
            check=False,
        )
        if proc.returncode == 0 and audio_path.exists() and audio_path.stat().st_size > 0:
            return audio_path
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _extract_keyframes(video_path: Path, duration_sec: float | None, tmpdir: Path) -> list[dict[str, Any]]:
    dur = duration_sec if (duration_sec and duration_sec > 0) else 20.0
    if dur < 3.0:
        timestamps = [round(dur * 0.5, 2)]
    else:
        # 4 evenly-spaced timestamps across the video body (15%, 40%, 65%, 85%).
        ratios = [0.15, 0.40, 0.65, 0.85][:MAX_FRAMES]
        timestamps = [round(max(0.1, min(dur - 0.1, dur * r)), 2) for r in ratios]

    frames: list[dict[str, Any]] = []
    for idx, ts in enumerate(timestamps):
        out_path = tmpdir / f"frame_{idx}.jpg"
        try:
            proc = subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-ss",
                    f"{ts:.2f}",
                    "-i",
                    str(video_path),
                    "-frames:v",
                    "1",
                    "-vf",
                    f"scale='min({FRAME_MAX_WIDTH},iw)':-2",
                    "-q:v",
                    "4",
                    str(out_path),
                ],
                capture_output=True,
                timeout=FFMPEG_TIMEOUT_SEC,
                check=False,
            )
            if proc.returncode == 0 and out_path.exists() and out_path.stat().st_size > 0:
                encoded = base64.b64encode(out_path.read_bytes()).decode("ascii")
                frames.append(
                    {
                        "timestamp_sec": round(ts, 1),
                        "image_base64": encoded,
                        "media_type": "image/jpeg",
                    }
                )
        except (OSError, subprocess.SubprocessError):
            continue
    return frames


def _transcribe_via_api(audio_path: Path) -> str | None:
    api_url = os.environ.get("TRANSCRIBE_API_URL", "").strip()
    api_key = os.environ.get("TRANSCRIBE_API_KEY", "").strip()
    if not api_url or not api_key:
        return None

    model = os.environ.get("TRANSCRIBE_MODEL", "whisper-1").strip() or "whisper-1"
    boundary = f"----SimmerMediaWorker{uuid.uuid4().hex}"
    audio_bytes = audio_path.read_bytes()

    parts: list[bytes] = []
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="model"\r\n\r\n'
            f"{model}\r\n"
        ).encode("utf-8")
    )
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{audio_path.name}"\r\n'
            f"Content-Type: audio/mpeg\r\n\r\n"
        ).encode("utf-8")
    )
    parts.append(audio_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)

    req = urllib.request.Request(
        api_url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=TRANSCRIBE_TIMEOUT_SEC) as resp:
            raw = resp.read().decode("utf-8", errors="replace").strip()
            if not raw:
                return None
            try:
                parsed = json.loads(raw)
                text = parsed.get("text") if isinstance(parsed, dict) else None
                return text.strip() if isinstance(text, str) and text.strip() else None
            except json.JSONDecodeError:
                return raw
    except (urllib.error.URLError, OSError, TimeoutError):
        return None


def _transcribe_via_faster_whisper(audio_path: Path) -> str | None:
    global _WHISPER_MODEL
    try:
        from faster_whisper import WhisperModel  # type: ignore[import-not-found]
    except ImportError:
        return None

    try:
        if _WHISPER_MODEL is None:
            model_name = os.environ.get("WHISPER_MODEL", "base").strip() or "base"
            _WHISPER_MODEL = WhisperModel(model_name, device="cpu", compute_type="int8")
        segments, _info = _WHISPER_MODEL.transcribe(str(audio_path), beam_size=1)
        text = " ".join(seg.text.strip() for seg in segments if getattr(seg, "text", "").strip()).strip()
        return text or None
    except Exception:
        return None


def _read_vtt_subtitles(tmpdir: Path) -> str | None:
    vtt_files = sorted(tmpdir.glob("*.vtt"))
    if not vtt_files:
        return None
    try:
        raw = vtt_files[0].read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None

    lines: list[str] = []
    seen_prev = ""
    for line in raw.splitlines():
        s = line.strip()
        if (
            not s
            or s.startswith("WEBVTT")
            or s.startswith("Kind:")
            or s.startswith("Language:")
            or "-->" in s
            or s.isdigit()
        ):
            continue
        cleaned = re.sub(r"<[^>]+>", "", s).strip()
        if cleaned and cleaned != seen_prev:
            lines.append(cleaned)
            seen_prev = cleaned
    joined = " ".join(lines).strip()
    return joined or None


def _read_thumbnail_base64(tmpdir: Path) -> str | None:
    for pattern in ("media*.jpg", "media*.jpeg", "media*.png", "media*.webp"):
        for match in sorted(glob.glob(str(tmpdir / pattern))):
            p = Path(match)
            if p.name.startswith("frame_"):
                continue
            try:
                data = p.read_bytes()
                if data:
                    return base64.b64encode(data).decode("ascii")
            except OSError:
                continue
    return None


def _find_downloaded_media(tmpdir: Path) -> Path | None:
    ignore_exts = {".json", ".jpg", ".jpeg", ".png", ".webp", ".vtt", ".srt", ".part", ".ytdl", ".mp3"}
    candidates: list[Path] = []
    for entry in tmpdir.iterdir():
        if not entry.is_file():
            continue
        if entry.suffix.lower() in ignore_exts:
            continue
        if entry.name.startswith("media"):
            candidates.append(entry)
    if not candidates:
        return None
    candidates.sort(key=lambda p: p.stat().st_size, reverse=True)
    return candidates[0]


def extract_media(url: str) -> dict[str, Any]:
    tmpdir_str = tempfile.mkdtemp(prefix="simmer-media-")
    tmpdir = Path(tmpdir_str)
    try:
        cmd = [
            "yt-dlp",
            "--no-playlist",
            "--max-filesize",
            MAX_FILESIZE,
            "--match-filter",
            f"duration <= {MAX_DURATION_SEC}",
            "--write-info-json",
            "--write-thumbnail",
            "--convert-thumbnails",
            "jpg",
            "--write-subs",
            "--write-auto-subs",
            "--sub-langs",
            "en.*,en",
            "--sub-format",
            "vtt",
            "--socket-timeout",
            "30",
            "--max-downloads",
            "1",
            "-f",
            "bv*[filesize<=45M]+ba/b[filesize<=50M]/b",
            "-o",
            str(tmpdir / "media.%(ext)s"),
            url,
        ]
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=YTDLP_TIMEOUT_SEC,
            check=False,
        )

        info: dict[str, Any] = {}
        info_files = sorted(tmpdir.glob("*.info.json"))
        if info_files:
            try:
                info = json.loads(info_files[0].read_text(encoding="utf-8", errors="replace"))
            except (OSError, json.JSONDecodeError):
                info = {}

        video_path = _find_downloaded_media(tmpdir)
        if not video_path and not info:
            stderr_tail = (proc.stderr or "").strip().splitlines()[-1:] or ["yt-dlp failed to download video"]
            raise RuntimeError(stderr_tail[0])

        duration = info.get("duration")
        duration_sec = float(duration) if isinstance(duration, (int, float)) and duration > 0 else None
        if duration_sec is not None and duration_sec > MAX_DURATION_SEC:
            raise ValueError(f"Video exceeds maximum duration of {MAX_DURATION_SEC}s")

        frames: list[dict[str, Any]] = []
        transcript: str | None = None

        if video_path is not None:
            if duration_sec is None:
                duration_sec = _probe_duration_sec(video_path)
            if duration_sec is not None and duration_sec > MAX_DURATION_SEC:
                raise ValueError(f"Video exceeds maximum duration of {MAX_DURATION_SEC}s")

            frames = _extract_keyframes(video_path, duration_sec, tmpdir)
            audio_path = _extract_audio(video_path, tmpdir)
            if audio_path is not None:
                transcript = _transcribe_via_api(audio_path) or _transcribe_via_faster_whisper(audio_path)

        if not transcript:
            transcript = _read_vtt_subtitles(tmpdir)

        thumbnail_b64 = _read_thumbnail_base64(tmpdir)

        title = info.get("title") if isinstance(info.get("title"), str) else None
        author = (
            info.get("uploader")
            or info.get("channel")
            or info.get("creator")
            or info.get("uploader_id")
        )
        author_str = author if isinstance(author, str) else None
        description = info.get("description") if isinstance(info.get("description"), str) else None

        return {
            "title": title,
            "author": author_str,
            "description": description,
            "transcript": transcript,
            "frames": frames,
            "thumbnail_base64": thumbnail_b64,
        }
    finally:
        shutil.rmtree(tmpdir_str, ignore_errors=True)


class MediaWorkerHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _authorized(self) -> bool:
        expected = os.environ.get("MEDIA_WORKER_SECRET", "").strip()
        if not expected:
            return True
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        token = header[len("Bearer ") :].strip()
        return hmac.compare_digest(token, expected)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") == "/health":
            self._send_json(200, {"status": "ok"})
            return
        self._send_json(404, {"error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path.rstrip("/") != "/extract":
            self._send_json(404, {"error": "Not found"})
            return
        if not self._authorized():
            self._send_json(401, {"error": "Unauthorized"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "Invalid Content-Length"})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(400, {"error": "Request body missing or too large"})
            return

        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"error": "Invalid JSON body"})
            return

        try:
            url = validate_http_url(body.get("url") if isinstance(body, dict) else None)
        except ValueError as err:
            self._send_json(400, {"error": str(err)})
            return

        try:
            result = extract_media(url)
            self._send_json(200, result)
        except ValueError as err:
            self._send_json(422, {"error": str(err)})
        except subprocess.TimeoutExpired:
            self._send_json(504, {"error": "Media extraction timed out"})
        except Exception as err:
            self._send_json(502, {"error": f"Extraction failed: {err}"})

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        print(f"[media-worker] {self.address_string()} - {format % args}")


def main() -> None:
    server = ThreadingHTTPServer(("0.0.0.0", PORT), MediaWorkerHandler)
    print(f"[media-worker] listening on 0.0.0.0:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
