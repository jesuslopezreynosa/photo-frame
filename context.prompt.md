* **Deployment & Runtime**
  * Self-contained photo frame application deployed on TrueNAS SCALE via Docker (Custom App / YAML)
  * Minimal resource usage
  * Local development support on macOS using git-ignored `.dev-data` directories
  * Dual-port HTTP listeners (8080 for kiosk, 8081 for admin) to separate public and private access surfaces
  * Persistent host-path bind mounts for photos, cache, and app data, driven by environment variables (`FRAME_KIOSK_TOKEN`, `PHOTOS_DIR`, etc.)
* **Access Control & Reverse Proxy**
  * Caddy reverse proxy / auth edge
  * Public internet access for the kiosk gated by a static `?authentication=...` query token
  * Admin interface restricted to Tailscale IPs (`100.64.0.0/10`)
* **Features & Behavior**
  * Web-based kiosk viewer with real-time disk synchronization via Server-Sent Events (SSE)
  * Admin interface for listing, uploading (including large multi-file batches such as 90–400+ images), rescanning, and deleting photos
  * Content-based duplicate detection (SHA-256 hashing) with duplicate reporting/badges in the admin UI
  * Clean error handling without leaking Express `sendFile` / `NotFoundError` stack traces, plus verbose diagnostics when troubleshooting
* **Output & Collaboration Preferences**
  * Direct, working solutions (complete files when requested; clean syntax without escaped pipe artifacts)
  * Rigorous technical validation, edge-case awareness, simple logic, and adherence to prior context without unnecessary over-complication
* **Deployment environment**
  * TrueNAS Scale via Docker
  * Admin interface will be exposed on Tailscale
  * Publically exposed Kiosk endpoint via Caddy reverse proxy