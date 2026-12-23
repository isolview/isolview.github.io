---
title: Architecture
description: IsolView three-layer VFS model, mount namespace switching, lightweight PID visibility boundary, and Rust storage stack.
---

# Architecture

IsolView implements an allowlist-driven filesystem view and write-layer isolation stack directly inside Android 14 GKI Linux `6.1.172` without patching AOSP Framework components.

> For a deep dive into the design trade-offs and real GKI integration fixes, read [Why Not OverlayFS?](/engineering/why-not-overlayfs).

## System Stack

| Layer | Implementation | Responsibility |
| --- | --- | --- |
| Kernel VFS | `fs/isolview/` | Unified root view & logical regions, `iso_node`/`iso_object` separation (dedicated `isolview_node` 64 B / `isolview_obj` 344 B slab caches), optional `CONFIG_ISOLVIEW_DEBUG` lock-order/sleep guards, Base / Delta / Forward resolution |
| Entry & Control Plane | `kernel/isolation*.c`, `kernel/sys.c` | `/proc/isolation/*` (7 interfaces) and `setresuid()` mount-namespace switching for Zygote children |
| Process View Gate | `kernel/nsproxy.c`, `kernel/pid.c` | Lightweight view-scoped PID visibility gating (`find_vpid` / `find_task_by_vpid`) without breaking host PID space |
| External Storage Daemon | Rust `isolview-storage` | Per-view `/storage/emulated` FUSE mount with modified `fuser` (`fuse-bpf` Backing, F2FS Casefold, project quotas) |
| Control Surface | Kotlin / Jetpack Compose | Named view planning, baseline editing, assembly execution, and kernel diagnostics (`com.isolview.manager`, `v0.2.0-preview`, multi-language, 101 unit tests) |

## Three-Layer Storage Model (No Copy-Up)

1. **Base Layer (`NODE_BASE`):** Driven by a captured node table (`nodes=`) and read-only EROFS image (via exported `erofs_iget`). T0 content files (`t0_content_ro`) and names (`t0_name_immutable`) return `-EROFS` on modification—there is **no copy-up**.
2. **Delta Layer (`NODE_DELTA` / `NODE_BASE_DELTA`):** Newly created files, directories, symlinks, and mutable directory metadata are written directly into a physically separated per-view `delta` directory with synthetic 64-bit inodes (`>= 1ULL << 32`). Unlinked objects with active file descriptors transition to `NODE_GONE` without falling back to `NODE_BASE`.
3. **Forward & Identity Replay Layer (`fwd_state`):** Orthogonal to storage state, nodes can be marked `FWD_LIVE` (host passthrough for `/proc/<pid>` or `/sys`), `FWD_PERM` (host permission check with frozen T0 content), `FWD_ALIAS` (casefold canonicalization back into the view tree), or `FWD_DEAD`. `I`-type servelist rules intercept `mountinfo`/`mounts`/`mountstats` for view readers via `isolation_view_reader()`.

## Process Visibility Boundary (Without `PID_NS`)

Instead of isolating apps inside a separate Linux `PID_NS`—which conflicts with Zygote, `system_server`, and Binder PID assumptions—IsolView records the active view pointer (`p->isol_view_ns`) on namespace switch in `kernel/nsproxy.c`. `kernel/pid.c` enforces view-scoped lookup filtering inside `find_vpid()` and `find_task_by_vpid()` while preserving parent visibility (`isolview_is_real_parent()`) and keeping a zero-overhead fast path (`likely(!cv)`) for host tasks.

## Kernel Control Interfaces (`/proc/isolation/`)

| Interface | Mode | Purpose |
| --- | --- | --- |
| `views` | `0600` | Define, bind, unbind, drop, and query named views |
| `config` | `0600` | Legacy target UID and baseline configuration |
| `ns` | `0200` | Register / unregister assembled view mount namespaces |
| `proj` | `0200` | Register external container quota project IDs for `statfs` accounting |
| `uts` | `0200` | Supply frozen `uname(2)` release string for view readers |
| `status` | `0400` | Inspect active views, mounted `isolview` instances, and options |
| `events` | `0400` | Read trigger and namespace-switch event log |

Live slab allocation counters are also exposed via `/sys/module/isolview/parameters/live_objects` and `/sys/module/isolview/parameters/live_nodes` for leak and transient-reclaim verification.

## Explicit Security & Operational Boundaries

- **Not a Hardware/Hypervisor Sandbox:** Isolated processes share the same Linux kernel as the host; physical path separation of `delta` files does not defend against kernel exploits.
- **Framework Proxy Boundary:** Direct filesystem paths resolve inside the view backend, whereas Android Framework APIs (such as `getExternalCacheDir()` after removing an external cache directory) may still trigger host `vold` directory creation and modify host Project IDs or default ACLs.
- **Verified Scope:** Currently validated on Google Pixel 8 Pro running Android 14 GKI `6.1.172`. Always evaluate on dedicated test hardware with recoverable test data.
