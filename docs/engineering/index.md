---
title: Engineering Notes
description: Kernel VFS architecture deep dives, debugging postmortems, and real-device benchmark writeups.
---

# Engineering Notes

Technical writeups backed by source code, kernel patches, UART logs, and paired Pixel 8 Pro measurements.

- **[Why Not OverlayFS? Designing a Zero-Copy-Up Kernel VFS View for Android GKI](/engineering/why-not-overlayfs)** *(2026-12-23)* — Separating path edges from identity objects, avoiding `PID_NS` breakage, surviving five Android GKI 6.1 integration pitfalls, and honest `#176` / `#190` latency and concurrency stress results.
- **[F2FS Hang Postmortem: Peeling Back Four Layers to Rescue Encrypted `/data` Without Custom Recovery](/engineering/f2fs-debugging)** *(2026-12-22)* — UART serial diagnostics, raw block inspection, and four non-fatal kernel rescue patches preserving 52.4 GB of encrypted userdata on Pixel 8 Pro.
