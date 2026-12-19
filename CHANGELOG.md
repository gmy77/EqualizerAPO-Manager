# Changelog

All notable changes are documented here. Releases follow Semantic Versioning.

## [1.1.0] - 2026-12-18

### Added

- Structured local editor for Equalizer APO profiles.
- Recursive `Include` graph with missing-file and cycle detection.
- Portable `.apo-profile.zip` import/export with SHA-256 integrity checks.
- Recoverable backups before profile writes and package overwrites.
- Native `LoudnessCorrection` directive editor.
- Profile diagnostics for clipping risk, unknown commands and unbalanced conditions.
- Safe dependency policy: VST DLLs remain external and are never bundled.
- Git-aware build identity (`VERSION` + short commit SHA).

### Fixed

- Launch the original Equalizer APO Editor from its installation directory so Qt can find `qwindows.dll`.
