---
layout: home

hero:
  name: IsolView
  text: Kernel-Level Filesystem View & Write-Layer Isolation for Android GKI
  tagline: Zero AOSP Framework modifications. An allowlist three-layer VFS (Base / Delta / Forward) with no Copy-Up, paired with a dedicated Rust storage daemon.
  image:
    light: /logo-light.svg
    dark: /logo-dark.svg
    alt: IsolView Logo
  actions:
    - theme: brand
      text: Architecture
      link: /architecture
    - theme: alt
      text: Baselines & Services
      link: /services
    - theme: alt
      text: Releases (v0.2.0-preview)
      link: https://github.com/BaoMaoCat/isolview/releases/tag/v0.2.0-preview
    - theme: alt
      text: Source Code
      link: https://github.com/BaoMaoCat/isolview

features:
  - title: Three-Layer VFS, Zero Copy-Up
    details: Implemented in fs/isolview with EROFS-backed read-only Base, physically separated writable Delta, and policy-driven live forwarding. T0 entries stay immutable (-EROFS) with no copy-up drift.
  - title: Zero AOSP Framework Patches
    details: Target Zygote children switch mount namespaces directly in kernel/sys.c on setresuid(), avoiding untrusted-app mount capabilities and surviving AOSP framework churn.
  - title: Dedicated Rust Storage Backend
    details: isolview-storage mounts per-view /storage/emulated instances using a modified fuser crate supporting Android fuse-bpf Backing, F2FS Casefold, and isolated project quotas.
  - title: Open for Audit, Honest Boundaries
    details: Published under GPL-2.0-only (kernel/tools) and AGPL-3.0-only (manager/storage) with raw Pixel 8 Pro benchmarks, explicit non-goals, and SQLite-inspired governance.
---

<div class="vp-doc" style="max-width: 1152px; margin: 2.5rem auto 0; padding: 0 24px;">

## Reference Baseline (`#190` · `v0.2.0-preview`)

| Component | Current Verified Specification |
| --- | --- |
| Kernel Base | Android 14 GKI Linux `6.1.172` (`android14-6.1-2026-06`, commit `492b7ab4e839`, `CONFIG_ISOLVIEW_DEBUG=n`) |
| Patch Footprint | 42 files (`fs/isolview/`, `kernel/isolation*.c`, `kernel/pid.c`, EROFS / F2FS / SELinux / Quota hooks) |
| External Storage Daemon | Rust `isolview-storage` (modified `fuser` with Android `fuse-bpf` Backing) |
| Manager Application | Kotlin / Jetpack Compose (`com.isolview.manager`, `v0.2.0-preview`, multi-language, 101 unit tests) |
| Reference Device | Google Pixel 8 Pro (experimental research preview) |

## Engineering Notes & Support

- **[Why Not OverlayFS? Designing a Zero-Copy-Up Kernel VFS View for Android GKI →](/engineering/why-not-overlayfs)**
- **[F2FS Debugging Postmortem: Recovering 52.4 GB of Encrypted Userdata →](/engineering/f2fs-debugging)**
- **[#190 File View, FUSE & Concurrency Stress Benchmarks →](https://github.com/BaoMaoCat/isolview/blob/0a4869664d7de9a33dbd9a0ad8e154eb7456a36f/docs/benchmarks/2026-12-23/README.md)**
- **[Custom GKI Porting & Isolated Audit Environment Services →](/services)**

</div>
