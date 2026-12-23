---
title: "Why Not OverlayFS? Designing a Zero-Copy-Up Kernel VFS View for Android GKI"
date: 2026-12-23
description: "How IsolView builds a three-layer Android GKI 6.1 filesystem view without AOSP Framework patches, overlayfs copy-up, or breaking Zygote/Binder semantics."
---

# Why Not OverlayFS? Designing a Zero-Copy-Up Kernel VFS View for Android GKI

Most Android sandboxing and storage-isolation approaches live in one of two worlds: heavy AOSP Framework forks that break across every quarterly security patch, or user-space / per-package bind-mount stacks that struggle with SELinux domains, mount-table leakage, and inconsistent VFS semantics.

**IsolView** takes a third path: a dedicated Linux VFS filesystem (`fs/isolview/`) and minimal mount-namespace hooks (`kernel/isolation*.c`) built directly on top of **Android 14 GKI Linux 6.1.172**—with **zero AOSP Framework modifications**.

This post walks through why standard OverlayFS and standard `PID_NS` were the wrong primitives for this design, how IsolView separates path edges from identity objects inside the kernel, and the real Android GKI quirks (EROFS, F2FS `O_TMPFILE`, SELinux `fs_use`, quota KABI, and `fuse-bpf`) we had to solve along the way.

---

## 1. Why Not Standard OverlayFS?

At first glance, OverlayFS looks like the natural way to give an Android app a private writable layer on top of a read-only system tree. In practice, three properties of OverlayFS clash directly with a deterministic, table-driven Android view:

1. **Copy-Up Semantic Drift:** Writing to an existing lower file in OverlayFS triggers a full copy-up into the upper directory, mutating inode identity, xattrs, and backing storage footprints. In IsolView, T0 snapshot files are explicitly immutable by contract (`t0_content_ro` and `t0_name_immutable`): attempts to overwrite, unlink, or rename frozen T0 entries return `-EROFS` immediately. There is **no copy-up**. Mutable application state is created and modified directly inside the writable `delta` layer.
2. **Allowlist Visibility vs. Blacklist Whiteouts:** OverlayFS exposes everything in lowerdir unless explicitly hidden with whiteout nodes. IsolView constructs an **allowlist VFS tree driven by a captured node table (`nodes=`)** backed by a read-only EROFS image. Any path absent from the node table, the delta layer, or live forwarding rules simply resolves to `ENOENT`.
3. **Android-Specific Metadata Surfaces:** Android relies heavily on F2FS `fscrypt` contexts, project quotas, casefolded `/storage/emulated` views, and SELinux labels that must remain coherent across view boundaries without leaking the host mount topology.

---

## 2. Separating Path Edges (`iso_node`) from Identity (`iso_object`)

Inside `fs/isolview/isolview.h`, the directory tree is split into two distinct structures:

- **`struct iso_node` (Path Edge):** A red-black tree entry under a parent directory representing a name binding. It holds no file content or lifecycle state. Renaming a directory only relinks tree edges—no recursive path-string rewrites.
- **`struct iso_object` (Identity Entity):** Owns the metadata (`ino`, EROFS `nid`, `mode`, `uid`/`gid`, timestamps, `dev`, SELinux label source), child red-black tree, lifecycle `state`, `delta_d` backing dentry, and forwarding reference (`fwd`).

Binding `inode->i_private` to `iso_object` rather than `iso_node` keeps hardlinks and aliases safe across unlinks without dangling pointers.

### Five-State Lifecycle Machine (`enum node_state`)

Each `iso_object` transitions through a single-valued local lifecycle state:

| State | Meaning |
| --- | --- |
| `NODE_ABSENT` | Placeholder before valid object creation |
| `NODE_BASE` | Captured from the T0 snapshot table; metadata and content frozen |
| `NODE_DELTA` | Created or recreated inside the isolated view's writable `delta` directory (synthetic `ino >= 1ULL << 32`) |
| `NODE_BASE_DELTA` | Originates from T0, materialized in `delta` (e.g., a T0 directory hosting newly created children or attribute updates) |
| `NODE_GONE` | Previously backed by `delta` and unlinked; keeps `delta_d` alive for open zombie file descriptors without falling back to `NODE_BASE` |

When a private regular file (`iso_private_leaf()`) loses its last link, its directory edge is removed from the parent red-black tree immediately so a same-name recreation gets a fresh `iso_object`, while the old object is reclaimed via RCU once its last VFS inode drops. `isolview_iget()` hashes on both the object pointer and the synthetic inode generation to prevent stale inode collisions.

Read-only snapshot content is served directly from EROFS without duplicating page caches: a single-line export (`EXPORT_SYMBOL_GPL(erofs_iget)` in `fs/erofs/inode.c`) lets `fs/isolview` bind directly to the EROFS inode by `nid`.

---

## 3. Orthogonal Forwarding (`fwd_state`) and Identity Replay

Local storage state is completely orthogonal to host delegation (`fwd_state`):

- **`FWD_NONE`:** Pure view node backed by the snapshot table / EROFS or `delta`.
- **`FWD_LIVE`:** Full live delegation to the underlying host object (e.g., `/proc/<pid>`, selected `/sys` entries).
- **`FWD_PERM`:** Permission checks delegated to the host object, while returned metadata and content stay frozen at T0.
- **`FWD_ALIAS`:** Canonicalizes casefold or zero-width variant lookups (`casefold=1`) after host permission validation, routing `stat`, `open`, and directory enumeration back to the canonical view node (`iso_alias_canon`) so variant paths cannot escape into the host tree.
- **`FWD_DEAD`:** Negative cache avoiding repeated host probes for non-existent live entries.

A unified `servelist` policy (`L` live prefixes, `F` frozen paths, `I` identity-face basename intercepts) controls what is live versus replayed. Inside live trees such as `/proc/<pid>`, `I` rules intercept `mountinfo`, `mounts`, and `mountstats` by basename (keyed by `(name, tgid, start_time)` to survive PID reuse) so host mount internals are not exposed to view readers.

All identity replay is gated by a lockless predicate, `isolation_view_reader()`:
- **View readers** receive captured `st_dev` / `mnt_id` via `devmap`, view-scoped `statfs` accounting, and optional frozen `uname(2)` strings via `/proc/isolation/uts`.
- **Host readers** continue seeing real host values for inspection and maintenance.

---

## 4. Entering the View Without Touching AOSP Framework

How does a target Android app land inside its named view without patching `ActivityManagerService` or `Zygote`?

1. The management daemon pre-assembles the private mount namespace (root `isolview` instance, logical regions, and per-view `/storage/emulated` FUSE mount) and registers the named view and UID binding through `/proc/isolation/views`.
2. In `kernel/sys.c`, immediately after `__sys_setresuid()` commits the new credentials of a forked Zygote child, the kernel invokes `isolation_handle_setid()`.
3. On a UID hit, `isolation_switch_mntns()` switches the task's `mnt_ns` and updates `fs->root` / `fs->pwd` directly inside the kernel—never invoking `mount(2)` from an untrusted app SELinux domain.

---

## 5. Lightweight Process Visibility Without Breaking Android With `PID_NS`

Running an Android app inside a standard Linux `PID_NS` sounds appealing until it collides with Zygote, `system_server`, and Binder transaction expectations that assume a shared host PID space.

Instead of spinning up a separate PID namespace, IsolView attaches a lightweight view tag directly inside `kernel/nsproxy.c` (`WRITE_ONCE(p->isol_view_ns, vns)` during `switch_task_namespaces()`). Then, in `kernel/pid.c`, `find_vpid()` and `find_task_by_vpid()` apply a fast-path check:

- For host tasks, `likely(!cv)` returns immediately with near-zero overhead.
- For tasks inside an isolated view, `isol_pid_hidden()` inspects `PID`/`TGID`/`PGID`/`SID` and hides tasks belonging to a different `isol_view_ns` (while preserving visibility of `isolview_is_real_parent(t)`).

Host PID numbering stays intact for Android IPC, while cross-view PID enumeration is restricted at the kernel lookup boundary.

---

## 6. Five Real-World Android GKI 6.1 Integration Hurdles

Building a VFS prototype on desktop Linux is straightforward; shipping it cleanly as a 42-file patch against Android 14 GKI `6.1.172` (`android14-6.1-2026-06`) surfaced five very Android-specific edge cases:

1. **SELinux `fs_use` Without Patching Shipped Policy:** Stock vendor SELinux policies do not declare a `fs_use_xattr` rule for `isolview`. In `security/selinux/ss/services.c`, `selinux_fsuse_builtin()` borrows the existing `ext4`/`f2fs` XATTR donor via `ocontext_to_sid()`, keeping SIDs self-consistent with the live policy without editing vendor `sepolicy`. In `security/selinux/hooks.c`, no-op `setxattr` calls where `isec->sid == newsid` return `0` directly.
2. **F2FS `O_TMPFILE` First-Link Encryption Contexts:** Linking an `O_TMPFILE` (`i_nlink == 0`) on an encrypted F2FS delta directory skips `FI_NEW_INODE` metadata initialization, causing subsequent `open()` calls to fail with `fscrypt: Inconsistent encryption context (-EPERM)`. Our patch in `fs/f2fs/dir.c` runs `f2fs_init_acl()`, `f2fs_init_security()`, and repairs the stale encryption xattr on first link.
3. **KABI-Safe Quota Forwarding:** Android's `quotactl_fd` expects the underlying backing superblock. Using a KABI-compatible `resolve_quota_target` hook in `fs/quota/quota.c`, `isolview` forwards quota queries and write-freeze protection to the real backing mount cleanly.
4. **Unix Domain Sockets Across Views:** `net/unix/af_unix.c` resolves the backing socket inode via `isolview_real_sock_inode()` inside `unix_find_bsd()` so pathname Unix sockets continue working across forwarded view entries.
5. **External Storage (`/storage/emulated`) & Framework Boundaries:** Android's shared storage requires F2FS Casefold, project quotas (`[0x70000000, 0x71000000)`), and `fuse-bpf` Backing support—handled by a dedicated Rust daemon (`isolview-storage`) built on a modified `fuser` crate. Just as importantly, real-device testing revealed a clear architectural boundary: while direct file paths hit the view backend, Android Framework calls such as `getExternalCacheDir()` can still instruct host `vold` to recreate missing directories and alter host Project IDs and default ACLs.

---

## 7. Honest Benchmarks (Pixel 8 Pro, GKI 6.1.172)

We publish paired host-vs-view microbenchmarks rather than cherry-picked numbers (1,534,000 non-empty timings per path, pinned to CPU 4, warm cache, root single-process):

- **What improved dramatically (`run-101`, Dec 14, 2026):** Eliminating stale path accumulation cut same-name `data_create4K` p50 by **90.3%** (576.396 µs → 56.153 µs, paired ratio 12.549× → 1.479×) and `data_mkdir` by **83.0%** (213.095 µs → 36.235 µs, 8.898× → 1.725×). Open-file 4 KiB `pread` sits at **1.00×–1.07×** host latency, with <1% drift across same-name create/delete batches.
- **What regressed in `#176` (Dec 22, 2026) and is actively tracked:**
  - `/data/local/tmp` `open+close` regressed from 3.988 µs (1.849×) to **17.863 µs (8.000×)**.
  - `Download` (via `isolview-storage` FUSE path) showed **268.171×** on repeated `stat` (421.021 µs) and **51.431×** on 4 KiB positional writes (59.876 µs), even as `open+close` and `create4K` ran faster than host (0.416× and 0.389×).
- **`#190` production build & stress verification (Dec 23, 2026 · `v0.2.0-preview`, `CONFIG_ISOLVIEW_DEBUG=n`):**
  - On `/data/local/tmp`, `data_dir64` improved from 19.185 µs to **13.957 µs (0.529×)**, open-file `data_pread4K` matched host at **0.570 µs (1.000×)**, `data_open` measured **18.473 µs (8.648×)**, and same-name batch drift was **0.35%**.
  - Dedicated `isolview_obj` (344 B) and `isolview_node` (64 B) slab caches passed 6 multi-threaded concurrency, VFS protocol, and transient-reclaim stress suites back-to-back (`TOTAL FAILS: 0`), with **exact `+0` delta** on `live_objects`/`live_nodes` in Round 2 (shared `wdir`, after double `drop_caches`) and zero `isolview`, `SLUB`, `BUG`, or `lockdep` warnings in `dmesg`. See the [full `#190` benchmark & stress report](https://github.com/BaoMaoCat/isolview/blob/0a4869664d7de9a33dbd9a0ad8e154eb7456a36f/docs/benchmarks/2026-12-23/README.md).

Full raw CSVs, measurement tools, and kernel patch series are open for inspection in the [IsolView repository](https://github.com/BaoMaoCat/isolview).

---

## Explicit Boundaries

IsolView shares the Linux kernel with the host OS; physical path separation of `delta` data is **not** a hardware- or hypervisor-grade security boundary against kernel exploits. The project targets deterministic Android GKI filesystem research and reproducible audit environments—and does not support anti-cheat evasion or risk-control bypass.

If your research or engineering team needs a clean GKI `6.1+` port or a reproducible isolated analysis baseline on a specific device tree, see [Baselines & Services](/services).
