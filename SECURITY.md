# Security policy

## Supported version

Only the latest tagged release receives fixes.

## Local security model

- The HTTP server binds only to `127.0.0.1`.
- Requests with a non-local `Host` header are rejected.
- Imported packages are size-limited, extension-limited and checksum-verified.
- ZIP traversal, undeclared files and case-ambiguous Windows paths are rejected.
- VST DLLs and executable files are never imported from a profile package.
- Existing files are backed up before an import overwrite.

Do not expose port `8765` through a proxy, firewall rule or tunnel.

## Reporting a vulnerability

Open a GitHub Security Advisory for the repository. Do not publish a working exploit in a public issue.
