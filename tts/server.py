import hashlib
import json
import logging
import os
import subprocess
import tempfile
from array import array
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import torch


SETTINGS = {"speaker": "baya", "sample_rate": 24000, "bitrate": 24}
MAX_TEXT_BYTES = 2048
CACHE_DIR = Path(os.environ.get("TTS_CACHE_DIR", "/cache"))
CACHE_MAX_FILES = 2000
torch.set_num_threads(1)
model = torch.package.PackageImporter("model.pt").load_pickle("tts_models", "model")
model.to(torch.device("cpu"))


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


MODEL_SHA256 = file_sha256("model.pt")


def synthesize(text):
    with torch.inference_mode():
        audio = model.apply_tts(text=text, speaker=SETTINGS["speaker"], sample_rate=SETTINGS["sample_rate"])
    pcm = array("h", audio.clamp(-1, 1).mul(32767).to(torch.int16).tolist())
    return subprocess.run(
        ["opusenc", "--quiet", "--raw", "--raw-rate", str(SETTINGS["sample_rate"]), "--raw-chan", "1",
         "--bitrate", str(SETTINGS["bitrate"]), "-", "-"],
        input=pcm.tobytes(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=5,
    ).stdout


def cache_path(text):
    key = json.dumps({**SETTINGS, "model": MODEL_SHA256, "text": text}, ensure_ascii=False, sort_keys=True)
    return CACHE_DIR / f"{hashlib.sha256(key.encode()).hexdigest()}.ogg"


def read_cache(path):
    try:
        audio = path.read_bytes()
    except FileNotFoundError:
        return None
    except OSError as error:
        logging.error("TTS cache read failed: %s", type(error).__name__)
        return None
    if not audio.startswith(b"OggS"):
        return None
    try:
        os.utime(path)  # Keeps recently used entries during pruning.
    except OSError:
        pass
    return audio


def write_cache(path, audio):
    try:
        fd, temporary = tempfile.mkstemp(dir=CACHE_DIR, suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as file:
                file.write(audio)
            os.replace(temporary, path)
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            raise
        entries = sorted(CACHE_DIR.glob("*.ogg"), key=lambda entry: entry.stat().st_mtime)
        for entry in entries[:-CACHE_MAX_FILES]:
            entry.unlink(missing_ok=True)
    except OSError as error:
        logging.error("TTS cache write failed: %s", type(error).__name__)


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(8)
        super().setup()

    def do_POST(self):
        if self.path != "/synthesize":
            self.send_error(404)
            return
        if self.headers.get_content_type() != "text/plain":
            self.send_error(415)
            return
        length = self.headers.get("Content-Length", "")
        if not length.isascii() or not length.isdecimal() or len(length) > 4:
            self.send_error(400)
            return
        size = int(length)
        if not 0 < size <= MAX_TEXT_BYTES:
            self.send_error(400)
            return
        try:
            body = self.rfile.read(size)
            text = " ".join(body.decode("utf-8").split())
        except (UnicodeDecodeError, TimeoutError):
            self.send_error(400)
            return
        if not text or len(body) != size:
            self.send_error(400)
            return
        path = cache_path(text)
        audio = read_cache(path)
        cache_status = "hit" if audio else "miss"
        if not audio:
            try:
                audio = synthesize(text)
            except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
                logging.error("Speech synthesis failed: %s", type(error).__name__)
                self.send_error(500)
                return
            write_cache(path, audio)
        self.send_response(200)
        self.send_header("Content-Type", "audio/ogg")
        self.send_header("Content-Length", str(len(audio)))
        self.send_header("X-TTS-Cache", cache_status)
        self.end_headers()
        self.wfile.write(audio)


if __name__ == "__main__":
    for leftover in CACHE_DIR.glob("*.tmp"):
        leftover.unlink(missing_ok=True)
    with HTTPServer(("0.0.0.0", 8080), Handler) as server:
        print("Silero TTS ready", flush=True)
        server.serve_forever()
