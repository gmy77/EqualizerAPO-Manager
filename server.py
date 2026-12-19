#!/usr/bin/env python3
"""
EqualizerAPO Manager - server locale.

Serve una piccola interfaccia web per leggere e modificare i file di
configurazione di EqualizerAPO senza toccare a mano il testo.

- Solo libreria standard di Python.
- Ascolta su 127.0.0.1 (nessun accesso dalla rete).
- Fa un backup di ogni file prima di sovrascriverlo.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import io
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import threading
import webbrowser
import zipfile
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, "web")
BACKUP_DIR = os.environ.get("EAPO_BACKUP_DIR") or os.path.join(BASE_DIR, "backups")

APP_NAME = "EqualizerAPO Manager"


def detect_app_version() -> str:
    """Versione release + revisione Git: ogni commit produce una build distinta."""
    forced = os.environ.get("EAPO_APP_VERSION", "").strip()
    if forced:
        return forced
    version_file = os.path.join(BASE_DIR, "VERSION")
    try:
        with open(version_file, "r", encoding="utf-8") as fh:
            base = fh.read().strip()
    except OSError:
        base = "0.0.0-dev"
    try:
        revision = subprocess.run(
            ["git", "-C", BASE_DIR, "rev-parse", "--short=8", "HEAD"],
            capture_output=True,
            text=True,
            timeout=3,
            check=True,
        ).stdout.strip()
        dirty = subprocess.run(
            ["git", "-C", BASE_DIR, "status", "--porcelain"],
            capture_output=True,
            text=True,
            timeout=3,
            check=True,
        ).stdout.strip()
        return f"{base}+{revision}{'.dirty' if dirty else ''}"
    except (OSError, subprocess.SubprocessError):
        return base


APP_VERSION = detect_app_version()

PACKAGE_SCHEMA = "apo-next-profile-package/v1"
PACKAGE_MAX_BYTES = 64 * 1024 * 1024
PACKAGE_MAX_FILES = 256
PACKAGE_ALLOWED_EXTENSIONS = {
    ".txt", ".wav", ".flac", ".ogg", ".ir", ".aiff", ".aif", ".au",
}

INCLUDE_RE = re.compile(r"^(\s*)Include\s*:\s*(.+?)\s*$", re.IGNORECASE)
CONVOLUTION_RE = re.compile(r"^\s*Convolution\s*:\s*(.+?)\s*$", re.IGNORECASE)
VST_RE = re.compile(r"^\s*VSTPlugin\s*:\s*Library\s+(.+?)(?:\s+ChunkData\s+.*)?$", re.IGNORECASE)


# --------------------------------------------------------------------------
# Percorsi
# --------------------------------------------------------------------------

def detect_paths() -> tuple[str, str]:
    """Legge InstallPath/ConfigPath dal registro, con fallback."""
    install = os.environ.get("EAPO_INSTALL", r"C:\Program Files\EqualizerAPO")
    config = os.environ.get("EAPO_CONFIG", "")
    if config:
        return install, config
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\EqualizerAPO") as key:
            try:
                install = winreg.QueryValueEx(key, "InstallPath")[0] or install
            except OSError:
                pass
            try:
                config = winreg.QueryValueEx(key, "ConfigPath")[0] or config
            except OSError:
                pass
    except Exception:
        pass
    if not config:
        config = os.path.join(install, "config")
    return install, config


INSTALL_DIR, CONFIG_DIR = detect_paths()
CONFIG_FILE = os.path.join(CONFIG_DIR, "config.txt")
EDITOR_EXE = os.path.join(INSTALL_DIR, "Editor.exe")


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# --------------------------------------------------------------------------
# File: lettura/scrittura con codifica e fine riga originali
# --------------------------------------------------------------------------

def read_text(path: str) -> tuple[str, str, str]:
    with open(path, "rb") as fh:
        data = fh.read()

    encoding = "utf-8"
    text = None
    candidates = ("utf-8-sig", "utf-8", "cp1252") if data.startswith(b"\xef\xbb\xbf") else ("utf-8", "cp1252")
    for enc in candidates:
        try:
            text = data.decode(enc)
            encoding = enc
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = data.decode("latin-1")
        encoding = "latin-1"

    newline = "\r\n" if b"\r\n" in data else "\n"
    return text.replace("\r\n", "\n"), encoding, newline


def backup_file(path: str) -> str | None:
    if not os.path.isfile(path):
        return None
    name = os.path.basename(path)
    folder = os.path.join(BACKUP_DIR, name)
    os.makedirs(folder, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    dest = os.path.join(folder, f"{stamp}_{name}")
    shutil.copy2(path, dest)
    # tiene solo gli ultimi 40 backup per file
    files = sorted(
        (os.path.join(folder, f) for f in os.listdir(folder) if f.endswith(".txt")),
        key=os.path.getmtime,
    )
    for old in files[:-40]:
        try:
            os.remove(old)
        except OSError:
            pass
    return dest


def write_text(path: str, text: str, encoding: str, newline: str) -> None:
    backup_file(path)
    data = text.replace("\n", newline).encode(encoding, errors="strict")
    tmp = path + ".eapo-manager.tmp"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def profile_path(name: str) -> str:
    if (
        not name
        or name != os.path.basename(name)
        or name.startswith(".")
        or not name.lower().endswith(".txt")
        or ".." in name
    ):
        raise ApiError(400, "Nome profilo non valido")
    path = os.path.join(CONFIG_DIR, name)
    if not os.path.isfile(path):
        raise ApiError(404, f"Profilo non trovato: {name}")
    return path


def safe_new_name(name: str) -> str:
    name = (name or "").strip()
    if not name.lower().endswith(".txt"):
        name += ".txt"
    if (
        not name
        or name != os.path.basename(name)
        or name.startswith(".")
        or ".." in name
        or re.search(r'[<>:"/\\|?*]', name)
    ):
        raise ApiError(400, "Nome file non valido")
    return name


def list_includes(text: str) -> list[str]:
    out = []
    for line in text.split("\n"):
        m = INCLUDE_RE.match(line)
        if m:
            out.append(m.group(2).strip().strip('"'))
    return out


def normalize_relative_path(value: str, parent: str = "") -> str:
    """Normalizza un percorso di config e impedisce uscite dalla cartella."""
    value = (value or "").strip().strip('"').replace("\\", "/")
    if not value or "\0" in value or "`" in value or re.match(r"^[A-Za-z]:", value):
        raise ApiError(400, f"Percorso non portabile: {value or '(vuoto)'}")
    if value.startswith("/"):
        raise ApiError(400, f"Percorso assoluto non consentito: {value}")
    rel = posixpath.normpath(posixpath.join(posixpath.dirname(parent), value))
    if rel in ("", ".", "..") or rel.startswith("../"):
        raise ApiError(400, f"Percorso fuori dalla cartella config: {value}")
    return rel


def config_path_for(relative: str) -> str:
    relative = normalize_relative_path(relative)
    root = os.path.realpath(CONFIG_DIR)
    target = os.path.realpath(os.path.join(root, *relative.split("/")))
    if os.path.commonpath((root, target)) != root:
        raise ApiError(400, f"Percorso fuori dalla cartella config: {relative}")
    return target


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def extract_dependency_references(text: str, parent: str) -> tuple[list[str], list[str], list[dict]]:
    includes, assets, external = [], [], []
    for line_no, line in enumerate(text.splitlines(), 1):
        match = INCLUDE_RE.match(line)
        if match:
            raw = match.group(2).strip()
            try:
                includes.append(normalize_relative_path(raw, parent))
            except ApiError:
                external.append({"type": "include-expression", "value": raw, "line": line_no})
            continue
        match = CONVOLUTION_RE.match(line)
        if match:
            raw = match.group(1).strip()
            try:
                assets.append(normalize_relative_path(raw, parent))
            except ApiError:
                external.append({"type": "convolution-expression", "value": raw, "line": line_no})
            continue
        match = VST_RE.match(line)
        if match:
            external.append({"type": "vst2-library", "value": match.group(1).strip().strip('"'), "line": line_no})
    return includes, assets, external


def dependency_graph(root_name: str) -> dict:
    """Segue gli Include ricorsivi, segnala file mancanti e cicli."""
    root = normalize_relative_path(root_name)
    if not root.lower().endswith(".txt"):
        raise ApiError(400, "Il profilo radice deve essere un file .txt")
    nodes, missing, cycles, external = {}, [], [], []
    visiting: list[str] = []

    def visit(relative: str) -> None:
        key = relative.casefold()
        if key in (item.casefold() for item in visiting):
            start = next(i for i, item in enumerate(visiting) if item.casefold() == key)
            cycle = visiting[start:] + [relative]
            if cycle not in cycles:
                cycles.append(cycle)
            return
        if key in (item.casefold() for item in nodes):
            return
        path = config_path_for(relative)
        if not os.path.isfile(path):
            if relative not in missing:
                missing.append(relative)
            return
        text, _encoding, _newline = read_text(path)
        includes, assets, ext = extract_dependency_references(text, relative)
        nodes[relative] = {"includes": includes, "assets": assets}
        external.extend({"source": relative, **item} for item in ext)
        visiting.append(relative)
        for child in includes:
            visit(child)
        visiting.pop()

    visit(root)
    assets = sorted({asset for node in nodes.values() for asset in node["assets"]}, key=str.casefold)
    for asset in assets:
        if not os.path.isfile(config_path_for(asset)) and asset not in missing:
            missing.append(asset)
    return {
        "root": root,
        "nodes": nodes,
        "assets": assets,
        "missing": sorted(missing, key=str.casefold),
        "cycles": cycles,
        "externalDependencies": external,
    }


def build_profile_package(root_name: str) -> tuple[bytes, dict]:
    graph = dependency_graph(root_name)
    if graph["missing"]:
        raise ApiError(409, "Dipendenze mancanti: " + ", ".join(graph["missing"]))
    if graph["cycles"]:
        raise ApiError(409, "Ciclo Include rilevato: " + " -> ".join(graph["cycles"][0]))

    relatives = list(graph["nodes"]) + graph["assets"]
    files, payloads = [], {}
    total = 0
    for relative in relatives:
        with open(config_path_for(relative), "rb") as fh:
            data = fh.read()
        total += len(data)
        if total > PACKAGE_MAX_BYTES:
            raise ApiError(413, "Pacchetto troppo grande")
        payloads[relative] = data
        files.append({
            "path": relative,
            "kind": "config" if relative.lower().endswith(".txt") else "asset",
            "size": len(data),
            "sha256": sha256_bytes(data),
        })

    manifest = {
        "schema": PACKAGE_SCHEMA,
        "createdAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "generator": f"{APP_NAME} {APP_VERSION}",
        "root": graph["root"],
        "files": files,
        "externalDependencies": graph["externalDependencies"],
    }
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        for relative, data in payloads.items():
            archive.writestr("config/" + relative, data)
    return output.getvalue(), manifest


def validate_profile_package(data: bytes) -> tuple[dict, dict[str, bytes]]:
    if len(data) > PACKAGE_MAX_BYTES:
        raise ApiError(413, "Pacchetto troppo grande")
    try:
        archive = zipfile.ZipFile(io.BytesIO(data), "r")
    except (zipfile.BadZipFile, OSError):
        raise ApiError(400, "Archivio ZIP non valido")
    with archive:
        infos = [info for info in archive.infolist() if not info.is_dir()]
        if len(infos) > PACKAGE_MAX_FILES:
            raise ApiError(413, "Troppi file nel pacchetto")
        archive_names = [info.filename for info in infos]
        if len({name.casefold() for name in archive_names}) != len(archive_names):
            raise ApiError(400, "Nomi duplicati o ambigui nell'archivio")
        if any(info.flag_bits & 0x1 for info in infos):
            raise ApiError(400, "Archivi cifrati non supportati")
        if sum(info.file_size for info in infos) > PACKAGE_MAX_BYTES:
            raise ApiError(413, "Contenuto decompresso troppo grande")
        names = {info.filename: info for info in infos}
        if "manifest.json" not in names:
            raise ApiError(400, "manifest.json mancante")
        try:
            manifest = json.loads(archive.read("manifest.json").decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "Manifest non valido")
        if manifest.get("schema") != PACKAGE_SCHEMA or not isinstance(manifest.get("files"), list):
            raise ApiError(400, "Formato pacchetto non supportato")
        if len(manifest["files"]) > PACKAGE_MAX_FILES - 1:
            raise ApiError(413, "Troppi file dichiarati")

        payloads = {}
        declared = set()
        declared_folded = set()
        for item in manifest["files"]:
            if not isinstance(item, dict):
                raise ApiError(400, "Voce manifest non valida")
            relative = normalize_relative_path(str(item.get("path") or ""))
            if relative.casefold() in declared_folded:
                raise ApiError(400, f"File duplicato nel manifest: {relative}")
            declared.add(relative)
            declared_folded.add(relative.casefold())
            if os.path.splitext(relative)[1].lower() not in PACKAGE_ALLOWED_EXTENSIONS:
                raise ApiError(400, f"Tipo di file non consentito: {relative}")
            zip_name = "config/" + relative
            if zip_name not in names:
                raise ApiError(400, f"File dichiarato ma assente: {relative}")
            payload = archive.read(zip_name)
            if len(payload) != item.get("size") or sha256_bytes(payload) != item.get("sha256"):
                raise ApiError(400, f"Integrità non valida: {relative}")
            payloads[relative] = payload
        unexpected = [name for name in names if name != "manifest.json" and not (name.startswith("config/") and name[7:] in declared)]
        if unexpected:
            raise ApiError(400, "File non dichiarati nel pacchetto: " + ", ".join(unexpected[:5]))
        root = normalize_relative_path(str(manifest.get("root") or ""))
        if root != posixpath.basename(root) or root not in payloads or not root.lower().endswith(".txt"):
            raise ApiError(400, "Profilo radice non valido")
        manifest["root"] = root
        return manifest, payloads


def install_profile_package(data: bytes, overwrite: bool = False) -> dict:
    manifest, payloads = validate_profile_package(data)
    conflicts = [relative for relative in payloads if os.path.exists(config_path_for(relative))]
    if conflicts and not overwrite:
        raise ApiError(409, "File già presenti: " + ", ".join(conflicts))

    backup_root = None
    if conflicts:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        backup_root = os.path.join(BACKUP_DIR, "_imports", stamp)
        for relative in conflicts:
            dest = os.path.join(backup_root, *relative.split("/"))
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.copy2(config_path_for(relative), dest)
    for relative, payload in payloads.items():
        target = config_path_for(relative)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        tmp = target + ".apo-next-import.tmp"
        with open(tmp, "wb") as fh:
            fh.write(payload)
        os.replace(tmp, target)
    return {"root": manifest["root"], "files": sorted(payloads, key=str.casefold), "backup": backup_root}


def profile_list() -> list[dict]:
    items = []
    active = active_profile()
    for entry in sorted(os.listdir(CONFIG_DIR)):
        if not entry.lower().endswith(".txt"):
            continue
        path = os.path.join(CONFIG_DIR, entry)
        if not os.path.isfile(path):
            continue
        stat = os.stat(path)
        items.append(
            {
                "name": entry,
                "size": stat.st_size,
                "mtime": stat.st_mtime,
                "isActive": entry.lower() == (active or "").lower(),
                "isMain": entry.lower() == "config.txt",
            }
        )
    items.sort(key=lambda x: (not x["isMain"], x["name"].lower()))
    return items


def active_profile() -> str | None:
    try:
        text, _, _ = read_text(CONFIG_FILE)
    except OSError:
        return None
    includes = list_includes(text)
    return includes[-1] if includes else None


def is_admin() -> bool:
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def editor_running() -> bool:
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq Editor.exe", "/NH"],
            capture_output=True,
            text=True,
            timeout=4,
        ).stdout
        return "Editor.exe" in out
    except Exception:
        return False


def config_txt_files() -> list[str]:
    try:
        return sorted(f for f in os.listdir(CONFIG_DIR) if f.lower().endswith(".txt"))
    except OSError:
        return []


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


class Handler(BaseHTTPRequestHandler):
    server_version = f"EAPOManager/{APP_VERSION}"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # ---- helpers ----

    def send_json(self, obj, status: int = 200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status: int, message: str) -> None:
        self.send_json({"error": message}, status)

    def send_bytes(self, body: bytes, content_type: str, filename: str | None = None) -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if filename:
            safe = re.sub(r"[^A-Za-z0-9._-]+", "_", filename)
            self.send_header("Content-Disposition", f'attachment; filename="{safe}"')
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, maximum: int) -> bytes:
        length = int(self.headers.get("Content-Length") or 0)
        if length < 0 or length > maximum:
            raise ApiError(413, "Payload troppo grande")
        return self.rfile.read(length) if length else b""

    def read_json(self) -> dict:
        raw = self.read_body(4 * 1024 * 1024)
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError:
            raise ApiError(400, "JSON non valido")

    def guard_host(self) -> None:
        host = (self.headers.get("Host") or "").split(":")[0]
        if host not in ("127.0.0.1", "localhost", "::1"):
            raise ApiError(403, "Host non consentito")

    def serve_static(self, path: str) -> None:
        rel = path.lstrip("/") or "index.html"
        target = os.path.normpath(os.path.join(WEB_DIR, rel))
        if not target.startswith(WEB_DIR + os.sep) or not os.path.isfile(target):
            raise ApiError(404, "File non trovato")
        ext = os.path.splitext(target)[1].lower()
        with open(target, "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", CONTENT_TYPES.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    # ---- routing ----

    def do_GET(self):
        try:
            self.guard_host()
            parsed = urlparse(self.path)
            if parsed.path.startswith("/api/"):
                self.handle_api("GET", parsed)
            else:
                self.serve_static(parsed.path)
        except ApiError as exc:
            self.send_error_json(exc.status, exc.message)
        except Exception as exc:  # pragma: no cover - diagnosi
            self.send_error_json(500, f"Errore interno: {exc}")

    def do_POST(self):
        try:
            self.guard_host()
            parsed = urlparse(self.path)
            if not parsed.path.startswith("/api/"):
                raise ApiError(404, "Endpoint non trovato")
            self.handle_api("POST", parsed)
        except ApiError as exc:
            self.send_error_json(exc.status, exc.message)
        except Exception as exc:  # pragma: no cover - diagnosi
            self.send_error_json(500, f"Errore interno: {exc}")

    def handle_api(self, method: str, parsed) -> None:
        route = parsed.path
        query = parse_qs(parsed.query)

        if method == "GET" and route == "/api/health":
            self.send_json({"ok": True, "version": APP_VERSION})
            return

        if method == "GET" and route == "/api/state":
            includes = []
            try:
                text, _, _ = read_text(CONFIG_FILE)
                includes = list_includes(text)
            except OSError:
                pass
            self.send_json(
                {
                    "app": APP_NAME,
                    "version": APP_VERSION,
                    "installDir": INSTALL_DIR,
                    "configDir": CONFIG_DIR,
                    "configFile": CONFIG_FILE,
                    "editorExe": EDITOR_EXE,
                    "isAdmin": is_admin(),
                    "editorRunning": editor_running(),
                    "active": includes[-1] if includes else None,
                    "includes": includes,
                    "profiles": profile_list(),
                    "txtFiles": config_txt_files(),
                }
            )
            return

        if method == "GET" and route == "/api/profile":
            name = (query.get("name") or [""])[0]
            path = profile_path(name)
            text, encoding, newline = read_text(path)
            stat = os.stat(path)
            self.send_json(
                {
                    "name": name,
                    "text": text,
                    "encoding": encoding,
                    "newline": "crlf" if newline == "\r\n" else "lf",
                    "mtime": stat.st_mtime,
                    "size": stat.st_size,
                }
            )
            return

        if method == "GET" and route == "/api/profile/graph":
            name = (query.get("name") or [""])[0]
            profile_path(name)
            self.send_json(dependency_graph(name))
            return

        if method == "GET" and route == "/api/package/export":
            name = (query.get("name") or [""])[0]
            profile_path(name)
            body, _manifest = build_profile_package(name)
            stem = os.path.splitext(os.path.basename(name))[0]
            self.send_bytes(body, "application/zip", f"{stem}.apo-profile.zip")
            return

        if method == "GET" and route == "/api/backups":
            name = (query.get("name") or [""])[0]
            profile_path(name)
            folder = os.path.join(BACKUP_DIR, name)
            items = []
            if os.path.isdir(folder):
                for f in os.listdir(folder):
                    p = os.path.join(folder, f)
                    if os.path.isfile(p):
                        st = os.stat(p)
                        items.append({"file": f, "size": st.st_size, "mtime": st.st_mtime})
            items.sort(key=lambda x: x["mtime"], reverse=True)
            self.send_json({"backups": items[:60]})
            return

        if method == "GET" and route == "/api/files":
            kind = (query.get("kind") or ["txt"])[0]
            files = []
            if kind == "txt":
                files = config_txt_files()
            elif kind == "audio":
                for root, _dirs, names in os.walk(CONFIG_DIR):
                    for n in names:
                        if n.lower().endswith((".wav", ".flac", ".ogg", ".ir", ".aiff", ".au")):
                            full = os.path.join(root, n)
                            files.append(os.path.relpath(full, CONFIG_DIR).replace("\\", "/"))
            elif kind == "vst":
                for base in (CONFIG_DIR, os.path.join(INSTALL_DIR, "VSTPlugins")):
                    if os.path.isdir(base):
                        for n in os.listdir(base):
                            if n.lower().endswith(".dll"):
                                full = os.path.join(base, n)
                                files.append(os.path.relpath(full, CONFIG_DIR).replace("\\", "/"))
            self.send_json({"files": sorted(set(files), key=str.lower)})
            return

        if method == "POST" and route == "/api/profile/save":
            payload = self.read_json()
            name = payload.get("name") or ""
            path = profile_path(name)
            text = payload.get("text")
            if not isinstance(text, str):
                raise ApiError(400, "Testo mancante")

            if not payload.get("force") and payload.get("mtime"):
                current = os.path.getmtime(path)
                if int(current) != int(float(payload["mtime"])):
                    raise ApiError(
                        409,
                        "Il file è cambiato su disco dopo l'apertura "
                        "(forse l'Editor di EqualizerAPO l'ha riscritto). "
                        "Ricarica il profilo oppure salva forzando.",
                    )

            _old, encoding, newline = read_text(path)
            if payload.get("encoding") in ("utf-8", "utf-8-sig", "cp1252", "latin-1"):
                encoding = payload["encoding"]
            write_text(path, text, encoding, newline)
            stat = os.stat(path)
            self.send_json(
                {
                    "ok": True,
                    "name": name,
                    "mtime": stat.st_mtime,
                    "size": stat.st_size,
                    "encoding": encoding,
                    "backup": os.path.join(BACKUP_DIR, name),
                }
            )
            return

        if method == "POST" and route == "/api/package/import":
            content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if content_type not in ("application/zip", "application/octet-stream"):
                raise ApiError(415, "Invia un pacchetto ZIP")
            overwrite = (query.get("overwrite") or ["0"])[0].lower() in ("1", "true", "yes")
            result = install_profile_package(self.read_body(PACKAGE_MAX_BYTES), overwrite)
            self.send_json({"ok": True, **result})
            return

        if method == "POST" and route == "/api/profile/activate":
            payload = self.read_json()
            name = payload.get("name") or ""
            profile_path(name)

            config_text, encoding, newline = read_text(CONFIG_FILE)
            lines = config_text.split("\n")
            hits = [i for i, line in enumerate(lines) if INCLUDE_RE.match(line)]
            if len(hits) > 1:
                raise ApiError(
                    409,
                    "config.txt contiene più righe Include: l'attivazione automatica "
                    "sarebbe ambigua. Apri config.txt e cambia a mano la riga giusta.",
                )
            if len(hits) == 1:
                idx = hits[0]
                m = INCLUDE_RE.match(lines[idx])
                lines[idx] = f"{m.group(1)}Include: {name}"
            else:
                if lines and lines[-1].strip():
                    lines.append("")
                lines.append(f"Include: {name}")
            write_text(CONFIG_FILE, "\n".join(lines), encoding, newline)
            self.send_json({"ok": True, "active": name})
            return

        if method == "POST" and route == "/api/profile/create":
            payload = self.read_json()
            name = safe_new_name(payload.get("name") or "")
            path = os.path.join(CONFIG_DIR, name)
            if os.path.exists(path):
                raise ApiError(409, f"Esiste già: {name}")
            text = payload.get("text")
            if not isinstance(text, str):
                text = (
                    f"# {name}\n"
                    "# Profilo creato con EqualizerAPO Manager.\n"
                    "# Ogni riga è un comando: vedi la scheda Comandi per la sintassi.\n\n"
                    "Preamp: -6 dB\n"
                )
            with open(path, "wb") as fh:
                fh.write(text.replace("\n", "\r\n").encode("utf-8"))
            self.send_json({"ok": True, "name": name})
            return

        if method == "POST" and route == "/api/profile/duplicate":
            payload = self.read_json()
            source = profile_path(payload.get("name") or "")
            new_name = safe_new_name(payload.get("as") or "")
            dest = os.path.join(CONFIG_DIR, new_name)
            if os.path.exists(dest):
                raise ApiError(409, f"Esiste già: {new_name}")
            shutil.copy2(source, dest)
            self.send_json({"ok": True, "name": new_name})
            return

        if method == "POST" and route == "/api/profile/delete":
            payload = self.read_json()
            name = payload.get("name") or ""
            path = profile_path(name)
            if name.lower() == "config.txt":
                raise ApiError(400, "config.txt non si può eliminare: è il file che EqualizerAPO legge.")
            if name.lower() == (active_profile() or "").lower():
                raise ApiError(400, "Questo profilo è attivo: attivane un altro prima di eliminarlo.")
            folder = os.path.join(BACKUP_DIR, "_deleted")
            os.makedirs(folder, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
            shutil.move(path, os.path.join(folder, f"{stamp}_{name}"))
            self.send_json({"ok": True})
            return

        if method == "POST" and route == "/api/profile/restore":
            payload = self.read_json()
            name = payload.get("name") or ""
            backup = payload.get("backup") or ""
            path = profile_path(name)
            if backup != os.path.basename(backup):
                raise ApiError(400, "Nome backup non valido")
            src = os.path.join(BACKUP_DIR, name, backup)
            if not os.path.isfile(src):
                raise ApiError(404, "Backup non trovato")
            text, encoding, newline = read_text(src)
            write_text(path, text, encoding, newline)
            stat = os.stat(path)
            self.send_json({"ok": True, "mtime": stat.st_mtime})
            return

        if method == "POST" and route == "/api/open":
            payload = self.read_json()
            target = payload.get("target")
            if target == "folder":
                subprocess.Popen(["explorer.exe", CONFIG_DIR])
            elif target == "editor":
                if not os.path.isfile(EDITOR_EXE):
                    raise ApiError(404, "Editor.exe non trovato")
                # Equalizer APO distribuisce qwindows.dll in qt\platforms e
                # l'Editor risolve quel percorso rispetto alla directory di
                # avvio. Senza cwd, Qt termina perché non trova il plugin.
                subprocess.Popen([EDITOR_EXE], cwd=INSTALL_DIR)
            elif target == "file":
                name = payload.get("name") or ""
                path = profile_path(name)
                os.startfile(path)  # noqa: S606
            elif target == "backups":
                os.makedirs(BACKUP_DIR, exist_ok=True)
                subprocess.Popen(["explorer.exe", BACKUP_DIR])
            else:
                raise ApiError(400, "Destinazione sconosciuta")
            self.send_json({"ok": True})
            return

        raise ApiError(404, "Endpoint non trovato")


# --------------------------------------------------------------------------
# Avvio
# --------------------------------------------------------------------------

def open_browser(url: str) -> None:
    """Apre il browser con i privilegi normali, anche se il server è elevato."""
    try:
        if is_admin():
            # explorer gira a integrità media: il browser non eredita l'admin
            subprocess.Popen(["explorer.exe", url])
        else:
            webbrowser.open(url)
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description=APP_NAME)
    parser.add_argument("--version", action="version", version=APP_VERSION)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--open", action="store_true", help="apre il browser all'avvio")
    parser.add_argument("--no-open", action="store_true", help="non apre il browser")
    args = parser.parse_args()

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    if not os.path.isdir(CONFIG_DIR):
        print(f"Cartella di configurazione non trovata: {CONFIG_DIR}")
        return 1

    os.makedirs(BACKUP_DIR, exist_ok=True)

    port = args.port
    httpd = None
    for candidate in range(port, port + 20):
        try:
            httpd = ThreadingHTTPServer(("127.0.0.1", candidate), Handler)
            port = candidate
            break
        except OSError:
            continue
    if httpd is None:
        print("Nessuna porta libera tra", args.port, "e", args.port + 19)
        return 1

    httpd.daemon_threads = True
    url = f"http://127.0.0.1:{port}/"
    print(f"{APP_NAME} {APP_VERSION}")
    print(f"Config: {CONFIG_DIR}")
    print(f"Admin: {'sì' if is_admin() else 'no (il salvataggio fallirà)'}")
    print(f"Apri: {url}")
    print("Chiudi questa finestra per fermare il server.")

    if args.open and not args.no_open:
        threading.Timer(0.6, lambda: open_browser(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
