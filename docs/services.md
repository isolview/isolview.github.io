---
title: Baselines & Services
description: Verified Android GKI baselines, bespoke kernel porting, and isolated audit environment engineering.
---

# Baselines & Services

IsolView is published openly for technical inspection and research reproduction. Because Android vendor kernels diverge heavily across SoCs, toolchains, KMI/ABI rules, and SELinux policies, **universal all-device prebuilt support is explicitly not promised**.

Instead, fixed-scope engineering support is available for security researchers, reverse-engineering labs, and Android systems teams that need a clean, reproducible GKI kernel isolation baseline on a specific target device.

## Verified Reference Baselines

| Track | Kernel Line | Status |
| --- | --- | --- |
| Primary Reference (`#190` · `v0.2.0-preview`) | Android 14 GKI Linux `6.1.172` (`android14-6.1-2026-06`, ARM64 / Pixel 8 Pro, `CONFIG_ISOLVIEW_DEBUG=n`) | Active |
| Custom GKI Branches | Vendor / AOSP GKI `6.1+` trees with complete buildable kernel source | On Request |

## Engineering Services

- **Bespoke GKI Kernel Porting:** Adapting the `fs/isolview/`, `kernel/isolation*.c`, `kernel/pid.c`, and minimal VFS/F2FS/SELinux/Quota patch series to a specific target kernel tree while respecting KMI/ABI constraints.
- **Reproducible Isolated Audit Environments:** Assembling named views, EROFS snapshot pipelines (`snapcopy` / `mkimg`), `isolview-storage` (`fuse-bpf` Backing + project quotas), and device-specific SELinux rules for legitimate security research and app behavior inspection.
- **Low-Level VFS & F2FS Consulting:** Root-cause analysis for Android GKI filesystem regressions, F2FS `fscrypt`/`O_TMPFILE` edge cases, mount topology consolidation, and paired latency benchmarking.

## Explicit Non-Goals

To keep the project sustainable, clean, and legally clear, the following requests are **strictly declined**:

- Anti-cheat evasion, game modification, or third-party risk-control / detection bypass engineering.
- Device spoofing, multi-account farming, or gray/black-market automation setups.
- Unbounded "guarantee builds for every consumer phone model" contracts.

## Engagement Process

1. **Technical Brief:** Share target device / SoC, kernel version (`uname -a` and source tree availability), and your research or engineering objective.
2. **Feasibility Assessment:** Verify kernel source completeness, toolchain/KMI constraints, and exact deliverables before starting.
3. **Fixed-Scope Delivery:** Clean `git apply`-ready patch series, reproducible build instructions, and paired verification notes.

**Contact:** [isolview@proton.me](mailto:isolview@proton.me) or reach out via [GitHub](https://github.com/BaoMaoCat/isolview).
