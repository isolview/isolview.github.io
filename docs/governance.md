---
title: Governance & Licensing
description: Open-source audit model, contribution policy, and license breakdown for IsolView.
---

# Governance & Licensing

IsolView follows an open-source governance model inspired by **SQLite**: **Open Source, Not Open Contribution**.

## Contribution Policy

- **Public Source for Audit:** Complete kernel modules, 6.1.172 integration patches, Rust storage daemon, Kotlin manager, and benchmark harnesses are published openly so researchers and clients can audit every line.
- **No External Pull Requests:** External pull requests are declined by default. Keeping architectural and implementation decisions under a single maintainer preserves coherence across sensitive VFS, namespace, and SELinux code paths.
- **Bug Reports & Reproducers:** Reproducible kernel logs, edge-case findings, and benchmark methodology feedback are welcome via GitHub Issues.

## License Breakdown

| Component | License |
| --- | --- |
| Kernel subsystems (`fs/isolview/`, `kernel/isolation*.c`), integration patches, and tools | `GPL-2.0-only` |
| Android Manager (`com.isolview.manager`), Rust storage daemon (`isolview-storage`), and IsolView's Android Backing reply method & test added in `fuser` | `AGPL-3.0-only` |
| Upstream `fuser` (`0.22.0`) code in `android-app/storage/vendor/fuser` | `MIT` |
| Adapted Liquid Glass UI components (`AndroidLiquidGlass` / `Shapes`) | `Apache-2.0` |

## Disclaimer

IsolView is provided **"AS IS"** without warranty of any kind. Kernel modifications and filesystem experiments carry inherent risks of data loss or boot failure; evaluate only on dedicated test hardware with full backups. Users remain solely responsible for compliance with applicable laws and platform policies.
