# Optional private CPU worker • 6.0.0

The static site works in Local mode without this service. GitHub Pages hosts the front end. Run the optional worker under a dedicated unprivileged OS account on a trusted machine. Use an organization-approved network, access control and data retention policy. This service is a single-slot worker for a controlled pilot.

## Local integration test

Use Node.js 24. No npm dependencies are required. Start both commands from the extracted repository root. Use test imagery only.

1. Start the site from terminal A.

```sh
python -m http.server 8000 --bind 127.0.0.1
```

2. In PowerShell terminal B generate a temporary key and start the worker.

```powershell
$env:SR_ORIGIN = "http://127.0.0.1:8000"
$env:SR_KEYS = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:SR_KEYS | Set-Clipboard
node server/server.mjs
```

3. Visit http://127.0.0.1:8000 and press Local. Select Private CPU server, enter http://127.0.0.1:8790 and paste the temporary key into the key field. Use Test connection. Clear clipboard history after pasting. The file-based standalone edition is for Local work.
4. Import the test TIFF in Quality. Confirm the destination in the prompt. Expect 259,888 valid pixels under Single Band 1 and a completed FAIL decision. Test a Precision footprint and Research ×2 with Bicubic. Return to Local afterwards. Close the test terminal and destroy the temporary key.

## Team hosting

- Install the full source tree including assets, data and server outside the static site root. The service binds to 127.0.0.1 on PORT (default 8790). Place a dedicated authenticated HTTPS reverse proxy on that host, with no public anonymous access. Allow OPTIONS with the correct CORS headers. Forward the original Origin, Authorization, Content-Length and Content-Type headers unchanged. Disable request buffering or set a secure spool directory. Block logging of request bodies and credentials. Expose only /health and the required /v1 routes.
- Configure SR_ORIGIN with the exact browser origin, for example https://usefulspace.github.io without path or trailing slash. All repositories on the same Pages hostname share that origin. For sensitive deployments use a separate trusted hostname, limit other scripts on that origin, and restrict network access. An origin check by itself does not authenticate users.
- Provision SR_KEYS in an OS secret store as a comma-separated list of independent high-entropy keys, 32–256 characters each using letters, digits, underscores and hyphens. Distribute one key per approved user via a secure channel. Rotate and restart to revoke a key. Keep secrets out of Git, browser storage, issue reports and screenshots. This worker does not accept a Google token as its key.
- Set proxy size and timeout limits in line with organizational policy. Each input file may be at most 10,000,000,000 bytes plus framing overhead of up to 1,048,580 bytes. Use a lower limit if resources demand it. The Node request timeout and worker execution timeout are each one hour. Research output is limited to 256 MiB of uncompressed pixel data. Large file transfer was not load-tested.
- Restrict the service with OS-level CPU, memory, disk and time quotas. A worker thread is not an OS sandbox. Keep the temporary volume private, encrypted and out of backups. The server attempts cleanup after each request. An administrator should inspect theos6-* temporary directories after a crash, while the worker is stopped. Use rate limits and restrict access to trusted files.
- Uploading sends the entire TIFF, filename, selected options and any applicable CNN parameters after confirmation. Each request uses one transient input. No queue, resume, training service or permanent imagery store is provided. A failed batch may need to be run again. Test real network and workstation constraints before service.

## Endpoints and diagnostics

| Route | Use |
|---|---|
| GET /health | Check service availability and busy state |
| POST /v1/qc | Bundled NIQE and BRISQUE parameters with PIQE and image inventory |
| POST /v1/footprint | Grid estimate or valid pixel geometry, including selected crop |
| POST /v1/sr | Research inference or interpolation, returns TIFF |

The portal sends application/octet-stream with a four-byte unsigned big-endian JSON byte count, UTF-8 settings and file bytes. Responses use 401 for a rejected key, 403 for an origin mismatch, 413 for framing or size problems, 422 for an unsupported processing request and 429 for a busy worker. Check disk space and file integrity after a 400. Use the site through HTTP loopback or HTTPS. Never whitelist the null origin.

