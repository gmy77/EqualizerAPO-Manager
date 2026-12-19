<div align="center">
  <img src="assets/icon-256.png" width="112" alt="EqualizerAPO Manager icon">
  <h1>EqualizerAPO Manager</h1>
  <p><strong>A safe, visual profile manager for Equalizer APO on Windows.</strong></p>

  [![Release](https://img.shields.io/github/v/release/gmy77/EqualizerAPO-Manager?display_name=tag&style=flat-square&color=8b5cf6)](https://github.com/gmy77/EqualizerAPO-Manager/releases)
  [![CI](https://img.shields.io/github/actions/workflow/status/gmy77/EqualizerAPO-Manager/ci.yml?branch=main&style=flat-square&label=tests)](https://github.com/gmy77/EqualizerAPO-Manager/actions/workflows/ci.yml)
  ![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?style=flat-square)
  ![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?style=flat-square&logo=python&logoColor=white)
  [![License](https://img.shields.io/github/license/gmy77/EqualizerAPO-Manager?style=flat-square&color=22c55e)](LICENSE)
</div>

> **Italiano:** editor locale per gestire profili Equalizer APO senza modificare a mano i file di configurazione. Include diagnostica, backup, import/export verificato ed esempi 5.1.

EqualizerAPO Manager turns each configuration line into an understandable control while preserving the original text format. It runs locally, uses only the Python standard library and never replaces or registers an audio driver.

This is an independent companion project. [Equalizer APO](https://sourceforge.net/projects/equalizerapo/) remains a separate project by its original authors.

## Interface

| Profile editor | Command reference |
|---|---|
| [![Profile editor](docs/screenshots/profile.png)](docs/screenshots/profile.png) | [![Command reference](docs/screenshots/commands.png)](docs/screenshots/commands.png) |

| Profiles and portable packages | Built-in guide |
|---|---|
| [![Profiles](docs/screenshots/profiles.png)](docs/screenshots/profiles.png) | [![Guide](docs/screenshots/guide.png)](docs/screenshots/guide.png) |

## Why use it?

- **Structured editing** — controls for Preamp, Channel, Filter, GraphicEQ, Delay, Copy, Include, Convolution, VSTPlugin and `LoudnessCorrection`.
- **Profile health** — highlights clipping risk, missing files, unknown commands and unbalanced `If` blocks.
- **Recursive dependency graph** — follows nested `Include` directives and detects missing files or cycles.
- **Recoverable writes** — creates a backup before replacing a configuration file.
- **Portable profile packages** — exports local configuration dependencies and impulse responses with a SHA-256 manifest.
- **Defensive imports** — rejects ZIP traversal, checksum changes, undeclared files, executables and Windows case collisions.
- **External VST policy** — records VST dependencies but never redistributes plugin DLLs.
- **Original editor access** — opens the installed Equalizer APO Editor with the correct Qt working directory.

## Quick start

### Requirements

- Windows 10 or Windows 11
- [Equalizer APO](https://sourceforge.net/projects/equalizerapo/) installed
- Python 3.10 or newer available as `python`

### Run

1. Download the latest ZIP from [Releases](https://github.com/gmy77/EqualizerAPO-Manager/releases).
2. Extract it to a normal folder.
3. Double-click `launch.bat`.
4. Accept the UAC prompt: administrator rights are needed only because Equalizer APO stores configuration under `Program Files`.
5. The manager opens at `http://127.0.0.1:8765`.

Close the console window to stop the local server.

## Example 5.1 profiles

The [`examples`](examples/) directory contains conservative, anonymous starting points:

| File | Purpose |
|---|---|
| [`5.1-balanced.txt`](examples/5.1-balanced.txt) | General 5.1 balance with headroom |
| [`5.1-cinema-dialogue.txt`](examples/5.1-cinema-dialogue.txt) | Dialogue clarity and controlled LFE |
| [`5.1-distance-alignment.txt`](examples/5.1-distance-alignment.txt) | Documented delay calculation using fictional distances |
| [`config.txt`](examples/config.txt) | Minimal `Include` entry point |

These are educational examples, not measurements of your room. Start at a moderate volume, keep negative global headroom and adapt delays to actual speaker distances.

## Portable package format

An `.apo-profile.zip` contains:

```text
manifest.json
config/
  root-profile.txt
  included-profile.txt
  impulses/room.wav
```

`manifest.json` identifies the root profile, every bundled file, its size and SHA-256. Dynamic expressions and VST2 libraries remain listed as external dependencies.

Limits: 64 MiB uncompressed, 256 files, configuration/audio extensions only.

## Local security model

- Listens only on `127.0.0.1`.
- Rejects non-local `Host` headers.
- Preserves encoding and line endings.
- Uses atomic replacement for writes.
- Refuses executable content in imported packages.
- Does not upload telemetry or configuration data.

See [SECURITY.md](SECURITY.md) for reporting and deployment guidance.

## Versioning

Releases use Semantic Versioning from [`VERSION`](VERSION). While running from Git, the header and `/api/health` expose:

```text
1.1.0+<short-commit-sha>
```

An uncommitted workspace adds `.dirty`, so every committed revision has a distinct build identity. A tag such as `v1.1.0` must match `VERSION`; GitHub Actions then validates the project, builds the ZIP and publishes the release.

## Development

```powershell
python -m unittest discover -s tests -v
node --check web/app.js
python -m json.tool web/commands.json
python server.py --version
```

The runtime deliberately has no third-party Python dependencies. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Project status

| Check | State |
|---|---|
| Local-only server | **TRUE** |
| Import integrity tests | **TRUE — 6/6** |
| Original Editor launch | **TRUE** |
| VST DLL bundling | **FALSE — intentionally blocked** |
| Native VST3 engine support | **OPEN — requires Equalizer APO engine work** |

## License

EqualizerAPO Manager is released under the [MIT License](LICENSE). Equalizer APO and third-party plugins keep their own licenses.

Copyright © 2026 Gimmy ([gmy77](https://github.com/gmy77)).
