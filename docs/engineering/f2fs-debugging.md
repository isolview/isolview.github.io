---
title: "F2FS Hang Postmortem: Peeling Back Four Layers to Rescue Encrypted /data Without Custom Recovery"
date: 2026-12-22
description: "On a Pixel 8 Pro with dm-default-key metadata encryption and no third-party recovery, peeling back four F2FS mount failures via UART serial logs and four non-fatal kernel rescue patches to preserve 52.4 GB of user data."
---

# F2FS Hang Postmortem: Peeling Back Four Layers to Rescue Encrypted `/data` Without Custom Recovery

**Test Environment:** Pixel 8 Pro (`husky`) / Tensor G3 / Android 14 / F2FS `/data` (with `dm-default-key` metadata encryption)  
**Kernel Baseline:** GKI `6.1.172` (`android14-11`)  
**Primary Symptom:** Boot stalls at `post-fs-data`, looping endlessly into `reboot recovery`

> **Annotation Convention:** `[Evidence]` = directly supported by UART serial logs, kernel source, or runtime measurements; `[Hypothesis]` = reasoned inference grounded in evidence (with explicit falsification criteria); `[Unknown]` = lacking direct evidence and pending further verification.

---

## 1. Symptoms & Dilemma `[Evidence]`

After an unexpected interruption, the device could no longer boot into Android. Capturing early boot output over UART serial showed the system aborting at `post-fs-data` on every attempt:

```text
init: Exec service failed, status 25: Rebooting into recovery, reason: init_user0_failed
reboot: Restarting system with command 'recovery'
```

The immediate surface cause was straightforward: mounting `/data` failed, causing every subsequent `mkdir /data/*` call to return `EROFS`, which triggered `init_user0_failed` and trapped the device in a `reboot recovery` loop.

On modern Android devices, this failure mode is particularly unforgiving: `/data` is protected by `dm-default-key` metadata encryption, no third-party recovery is available, and stock recovery leaves virtually no option besides retrying boot or performing a factory reset. To diagnose the root cause and recover tens of gigabytes of data intact, I instrumented the kernel over iterative builds with UART logging and peeled back four stacked mount failures.

---

## 2. Layer 1: Silent Failure in `orphan` Recovery

### Observation & Diagnosis `[Evidence]`

First, I ruled out obvious static filesystem corruption: `fsck.f2fs` scanned all 11.7M blocks and reported **no structural errors**. Yet the kernel's `mount()` still returned `-EIO`—with **not a single F2FS error line** printed over UART.

Inserting step markers across `f2fs_fill_super()` isolated the failure to `f2fs_recover_orphan_inodes()`. Inspecting the source revealed the exact reason for the silent failure:

```c
// fs/f2fs/super.c (original code)
err = f2fs_recover_orphan_inodes(sbi);
if (err)
    goto free_meta;    // Silent jump; no error message logged
```

Reading the on-disk metadata showed the checkpoint state as `283 : allow_nocrc nat_bits orphan_inodes unmount`—the orphan inode flag remained set, and `recover_orphan_inode()` returns `-EIO` directly when an orphan inode's node block was not cleanly cleared (`fs/f2fs/checkpoint.c:923-925`).

### Rescue Patch `[Evidence]`

```c
err = recover_orphan_inode(sbi, ino);
if (err) {
    f2fs_err(sbi, "orphan ino %u recover failed (%d), skipping", ino, err);
    err = 0;
    continue;
}
```

**Takeaway:** Jumping to `free_meta` without logging creates a major debugging blind spot. Kernel F2FS mount failure paths should log an error by default rather than exiting silently.

---

## 3. Layer 2: `fsync` Recovery Returning `-EINVAL`

### Observation & Diagnosis

Once the broken orphan inode recovery was skipped, mount progressed further and immediately hit a second blocker `[Evidence]`:

```text
step: recover_fsync_data done (-22)    // -EINVAL
Cannot recover all fsync data errno=-22
```

My initial intuition was that the fsync node chain (roll-forward log) had been corrupted during the abrupt interruption `[Hypothesis]`, causing `f2fs_recover_fsync_data()` replay to fail with `-EINVAL` and again trigger `goto free_meta` `[Evidence]`.

Closer inspection uncovered a **critical finding** `[Evidence]`: using `dump.f2fs` alongside raw block reads to inspect the tail blocks of all three node segments and parse their node footers showed **zero blocks carrying the `FSYNC` flag**—the fsync chain itself was empty. Thus `-22` did not come from a corrupted chain link, but from another validation check along the recovery path failing (such as the `cp_ver` check inside `is_recoverable_dnode()`).

**What originally interrupted the write? `[Unknown]`**  
Because subsequent reboots overwrote `ramoops`, no first-hand log from the original crash survived. Candidate triggers include:

* Kernel panic (the `isolview` development source being tested at the time had a documented risk of recursive stack overflow causing an empirically observed panic, though no panic log from this specific incident exists)
* Watchdog reset or power anomaly
* `fastboot` reset / long-press power button (`Reboot reason: 0xcccc`, corresponding to a forced power-button reset, appeared in one UART log, though it cannot be confirmed as the initial event that triggered corruption)
* A bug in F2FS's own write path

### Rescue Patch & Trade-Off

```c
err = f2fs_recover_fsync_data(sbi, false);
if (err < 0) {
    need_fsck = true;
    f2fs_err(sbi, "Cannot recover all fsync data errno=%d, continuing mount", err);
    err = 0;
}
```

* **Modified semantics `[Evidence]`:** Log the failure, mark `need_fsck = true`, and zero the return code so mount can proceed.
* **Potential cost `[Hypothesis]`:** At most drops fsync writes issued between the last checkpoint and the crash (typically a window of seconds), leaving pre-checkpoint committed data intact *(falsification criterion: invalidated if post-recovery inspection reveals data loss outside that window)*.

---

## 4. Layer 3: `f2fs_disable_checkpoint` Triggering an Infinite GC Hang

### Observation & Diagnosis `[Evidence]`

After letting `fsync` recovery pass, the device neither logged an error nor rebooted—it **hung indefinitely** inside `f2fs_disable_checkpoint()`.

Adding `dc:` tracepoints inside the function captured the exact stall:

```text
dc: get_unusable_blocks done (1738315)    // ~1.73M accumulated unusable_blocks
dc: gc_enter
dc: gc_exit (0)                           // Round 1 succeeded
dc: gc_enter
dc: gc_exit (0)                           // Round 2 succeeded
dc: gc_enter                              // Round 3 entered and never returned
```

Measurements proved the stall was an **indefinite hang inside `f2fs_gc()`**, not a slow loop: capping the outer loop to at most 10 GC rounds had zero effect, because the loop counter only increments after `f2fs_gc()` returns.

**Why does Android boot enter `f2fs_disable_checkpoint()` at all? `[Evidence]`**  
`/data` carries `checkpoint=fs` in fstab `fs_mgr_flags`. At mount time, Android's `fs_mgr` dynamically translates this into the F2FS mount option `checkpoint=disable:0%` (disabling automatic kernel checkpointing so `vdc checkpoint` can manage it explicitly). Tracing `parse_options()` captured the exact mount option string:

```text
raw="...,checkpoint_merge,compress_cache,nodiscard,checkpoint=disable:0%"
```

**Where exactly inside `f2fs_gc()` did it hang? `[Unknown]`**  
So far, we only confirmed that round 3 never returns, without pinpointing the exact lock or instruction. Candidate causes include:

* Entering an infinite loop on a corrupted node or SIT metadata block
* Lock deadlock (e.g., `gc_lock` / `cp_global_sem`)
* Permanent underlying I/O wait (though the block layer logged zero errors)

### Rescue Patch `[Evidence]`

```c
goto skip_gc;    // Skip emergency GC and proceed directly to write_checkpoint
```

In a data-rescue context, GC is a space-reclamation and performance mechanism rather than a correctness prerequisite for mounting; when ample free space remains, bypassing a wedged GC pass is an acceptable escape move.

---

## 5. Layer 4: `f2fs_write_checkpoint` Returning `-EAGAIN` (`-11`)

### Observation & Graceful Degradation `[Evidence]`

With GC skipped, the ~1.73M accumulated `unusable_blocks` remained uncollected. Immediately afterward, `f2fs_write_checkpoint()` saw too many unusable blocks and returned `-11` (`-EAGAIN`), nearly triggering `goto free_meta` once again and undoing the previous three layers of progress.

Converting this failure into graceful degradation—logging the error while retaining the previous checkpoint mode—kept boot moving forward:

```text
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
```

---

## 6. Full Root-Cause Chain & Rescue Patch Summary

All four obstacles nested like onion layers—none of the deeper failures became visible until the layer above it was bypassed:

```text
[Unknown] Initial abrupt interruption (panic / watchdog / power anomaly / forced reset, etc.)
   ↓
[Evidence] F2FS metadata enters an inconsistent state (stale orphan flag + fsync recovery error + SIT type mismatch)
   ↓
[Evidence] Contradictory checkpoint flags: allow_nocrc + orphan_inodes + unmount
   ↓
[Evidence] Mount path hits four consecutive gates:
  1. recover_orphan_inodes  → returns -EIO (silent goto free_meta)
  2. recover_fsync_data     → returns -EINVAL (goto free_meta)
  3. disable_checkpoint     → checkpoint=disable:0% triggers f2fs_gc hang on round 3
  4. write_checkpoint       → returns -EAGAIN (-11) after GC is skipped
   ↓
[Evidence] Any single blocker aborts mount → /data unusable (EROFS) → init_user0_failed → reboot recovery loop
```

Summary of the **four non-fatal rescue patches** that restored boot:

| Target File | Modification | Rescue Semantics |
| :--- | :--- | :--- |
| `fs/f2fs/checkpoint.c` | Log and `continue` when `recover_orphan_inode` fails | Skip unrecoverable orphan inode entries |
| `fs/f2fs/super.c` | Log and set `err = 0` when `recover_fsync_data` fails | Forfeit minimal crash-window fsync data to preserve the volume |
| `fs/f2fs/super.c` | Skip GC in `f2fs_disable_checkpoint` (`goto skip_gc`) | Bypass the indefinite round-3 hang inside `f2fs_gc` |
| `fs/f2fs/super.c` | Gracefully degrade when checkpoint pause returns `-EAGAIN` (`-11`) | Retain previous checkpoint mode so mount completes |

---

## 7. On-Device Observations & Long-Term Risk: Why This Is Strictly an "Escape Hatch" `[Evidence]`

With graceful degradation in place, the device cleared `init_user0` and completed Android boot. UART diagnostics captured the full sequence:

```text
[    5.440503] fsck.f2fs: Info: checkpoint state = 46 :  crc compacted_summary orphan_inodes sudden-power-off
[    5.492196] F2FS-fs (dm-64): diag: ckpt_flags=0x46 orphan_num=0 unusable=2129545
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
[    6.885063] init: starting service 'exec 7 (/system/bin/vdc --wait cryptfs init_user0)'...
[    6.950299] init: Service 'exec 7 ... init_user0)' (pid 968) exited with status 0
[   15.466006] init: processing action (sys.boot_completed=1)
```

Cross-checking `dump.f2fs -d 1 /dev/block/mapper/userdata` with runtime metrics under `/sys/fs/f2fs/dm-64/` revealed the real health of the volume:

| Metric | Observed Value | Interpretation |
| :--- | :--- | :--- |
| `valid_block_count` | `13,740,078` | ~**52.4 GB** of valid data (`df` reports `53G / 110G`, `49%`); user files preserved intact |
| `free_segment_count` | `23,869` (sysfs `23,868`) | ~**46.6 GB** free space; ample headroom in the short term |
| `dirty_segments` / `gc_urgent` | `6,908` / `0` | Large pool of dirty segments with urgent GC inactive |
| `ckpt_flags` / `orphan_num` | `0x46` / `0` | No orphan inodes left, yet `orphan_inodes` and `sudden-power-off` flags persist |
| `unusable_blocks` trend | `1,738,315` → `2,129,545` | Unreclaimed blocks grew from `6.6 GB` to `8.1 GB` (**net `+1.5 GB`**) |

These numbers eliminate any illusion that the filesystem will "self-heal" after booting:

1. **`checkpoint=disable` continues failing with `-11` (`-EAGAIN`):** Booting succeeds solely because of kernel-side graceful degradation. The filesystem never commits a clean checkpoint state; flashing back the stock kernel immediately restores the recovery bootloop.
2. **Unusable blocks keep accumulating:** Between initial diagnosis and follow-up verification, `unusable_blocks` grew by another `1.5 GB`. While `46.6 GB` of free space provides a comfortable backup window, running daily on rescue patches indefinitely only compounds latent risk.
3. **A modern Android design dead-end:** Combining `dm-default-key` metadata encryption with the absence of custom recovery leaves stock tooling unable to either decrypt offline or repair online. In practice, the only two options are **temporarily riding the rescue kernel** or **backing up all 52.4 GB right now, performing a factory reset, and flashing back a clean kernel**.

Treat these patches strictly as a **One-Shot Rescue Patch (escape hatch)**—their true value is buying back the window to cleanly extract tens of gigabytes of data when the stock boot chain offers nothing but a blind wipe.

---

## 8. Postmortem Lessons & Extended Observations

1. **Silent failures are the worst debugging enemy `[Evidence]`:** Three of the four gates jumped straight to `free_meta` with no explicit log line; without UART serial and manual source instrumentation, root-causing would have been nearly impossible. Even without relaxing mount strictness, F2FS mount failure paths should log `f2fs_err` by default.
2. **Passing `fsck` does not guarantee a successful kernel mount `[Evidence]`:** `fsck.f2fs` focuses on static structural consistency across SIT/NAT/SSA tables, whereas kernel mount additionally runs orphan cleanup, fsync replay, `checkpoint=disable`-triggered emergency GC, and checkpoint writes—none of which standard `fsck` exercises in full.
3. **`checkpoint=disable` may widen the blast radius `[Hypothesis]`:** Disabling automatic checkpointing extends uncommitted windows and increases emergency GC pressure *(falsification criterion: invalidated if identical GC hangs reproduce at comparable frequency on F2FS volumes without `checkpoint=disable`)*.
4. **GC may lack a fault-tolerant bailout on anomalous metadata `[Hypothesis]`:** `f2fs_gc` hung permanently on round 3 instead of returning an error code; whether this was a lock deadlock or a bad-block spin remains unconfirmed *(falsification criterion: adding an internal timeout inside `f2fs_gc` that exits cleanly would point toward lock contention/deadlock over a pure metadata infinite loop)*.
5. **Debug complex filesystems like peeling an onion `[Evidence]`:** Deep filesystem failures are rarely single-point faults. Fixing one layer routinely uncovers a second and third; structured per-build instrumentation beats guesswork every time.

---

## 9. Debugging Toolchain & Open Questions

### Toolchain Used

| Tool / Method | Purpose |
| :--- | :--- |
| UART serial logging | Continuous boot log capture (the only reliable channel during a kernel hang) |
| `f2fs_fill_super` step tracepoints | Pinpointing exact mount abort stages |
| `dc:` internal tracepoints | Isolating the round-3 `f2fs_gc` hang inside `f2fs_disable_checkpoint` |
| `dump.f2fs -d 1` / `-b <blkaddr>` | Inspecting superblock, checkpoint, curseg, and individual node blocks |
| Raw block node-footer parsing | Manually verifying `next_blkaddr`, `flag`, and `cp_ver` |
| `fsck.f2fs` | Offline user-space static consistency verification |

### Open Questions Left for Future Verification

1. **What originally triggered the metadata corruption?** `[Unknown]` `ramoops` was overwritten, leaving no first-hand crash log.
2. **What is the exact low-level mechanism behind the round-3 `f2fs_gc` hang?** `[Unknown]` Still unverified whether it is a lock deadlock or a metadata-induced infinite loop.
3. **How did 1.73M `unusable_blocks` accumulate?** `[Hypothesis]` Likely compounded by long-term churn and abnormal shutdowns, but lacks quantitative attribution.
4. **Is there a causal link between `checkpoint=disable:0%` and this corruption rate?** `[Hypothesis]` Not yet validated via controlled experiments.

---

*Epilogue: This investigation took roughly 8 hours across 5 UART captures, 4 kernel build-and-flash cycles, and over 20 kernel tracepoints. If you ever find yourself trapped in an encrypted F2FS bootloop without custom recovery, I hope this writeup serves as a last-resort escape hatch for your data.*
