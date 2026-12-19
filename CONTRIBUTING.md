# Contributing

1. Fork the repository and create a focused branch.
2. Keep the server dependency-free: Python standard library only.
3. Never commit personal Equalizer APO configurations, VST DLLs or backups.
4. Run the validation suite:

```powershell
python -m unittest discover -s tests -v
node --check web/app.js
python -m json.tool web/commands.json
```

5. Use a Conventional Commit message (`feat:`, `fix:`, `docs:`, `test:`).
6. Explain user-visible changes in `CHANGELOG.md`.

Configuration examples must be generic, documented and conservative about headroom.
