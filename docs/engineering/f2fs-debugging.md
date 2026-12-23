---
title: "Peeling Back Four F2FS Mount Failures to Rescue Encrypted /data"
date: 2026-12-22
description: "On a Pixel 8 Pro with dm-default-key metadata encryption and no custom recovery, peeling back four stacked F2FS mount failures via UART serial logs and four one-shot kernel rescue patches to preserve 52.4 GiB of user data."
---

# Peeling Back Four F2FS Mount Failures to Rescue Encrypted `/data`

**Test Environment:** Pixel 8 Pro (`husky`) / Tensor G3 / Android 14 / F2FS `/data` (with `dm-default-key` metadata encryption)  
**Kernel Baseline:** GKI `6.1.172` (`android14-11`)  
**Primary Symptom:** Boot stalls at `post-fs-data`, looping into `reboot recovery`

> **Annotation Convention:** `[Evidence]` = directly observed in UART serial logs, kernel source, or runtime measurements; `[Hypothesis]` = reasoned inference grounded in evidence (with explicit falsification or discrimination criteria); `[Unknown]` = lacking direct evidence and left unverified.

---

## 1. Symptoms & Dilemma `[Evidence]`

After an unexpected interruption, the device could no longer boot into Android. Capturing early boot output over UART serial showed `init` aborting at `post-fs-data` on every attempt:

```text
init: Exec service failed, status 25: Rebooting into recovery, reason: init_user0_failed
reboot: Restarting system with command 'recovery'
```

The immediate trigger was straightforward: mounting `/data` failed, so subsequent `mkdir /data/*` calls fell through to the read-only root filesystem and returned `EROFS`. That triggered `init_user0_failed` and trapped the device in a `reboot recovery` loop.

On modern Android devices, this failure mode is unforgiving: `/data` is protected by `dm-default-key` metadata encryption, no custom recovery is available, and stock recovery offers little beyond retrying boot or performing a factory reset. To diagnose what happened and pull tens of gigabytes of user data off the phone intact, I instrumented the kernel across iterative builds with UART logging and peeled back four stacked mount failures.

---

## 2. Layer 1: Silent Failure in `orphan` Recovery

### Observation & Diagnosis `[Evidence]`

First, I checked for obvious static filesystem corruption: `fsck.f2fs` scanned 11.7M blocks and reported **no structural errors**. Yet the kernel's `mount()` still returned `-EIO`—with **no F2FS error line** printed over UART for the failing branch.

Adding step markers across `f2fs_fill_super()` isolated the abort to `f2fs_recover_orphan_inodes()`. Reading the source showed why the failure left no trace in the serial log:

```c
// fs/f2fs/super.c (original code)
err = f2fs_recover_orphan_inodes(sbi);
if (err)
    goto free_meta;    // Silent jump on this failure path
```

Inspecting the on-disk checkpoint metadata at this stage showed state `283` (hex `0x283`: `allow_nocrc nat_bits orphan_inodes unmount`). The `orphan_inodes` flag remained set, and `recover_orphan_inode()` returned `-EIO` when an orphan inode could not be cleanly recovered (`fs/f2fs/checkpoint.c:923-925`).

### Rescue Patch & Trade-Off `[Evidence]`

```c
err = recover_orphan_inode(sbi, ino);
if (err) {
    f2fs_err(sbi, "orphan ino %u recover failed (%d), skipping", ino, err);
    err = 0;
    continue;
}
```

Skipping an unrecoverable orphan entry lets mount proceed, at the potential cost of leaving orphaned inode/block metadata unreclaimed until a later wipe or repair.

**Takeaway:** Returning to `free_meta` without logging creates an immediate debugging blind spot. Even when mount stays strict, F2FS mount failure paths should generally emit an `f2fs_err` line on every abort branch.

---

## 3. Layer 2: `fsync` Recovery Returning `-EINVAL`

### Observation & Diagnosis

Once the failing orphan recovery was bypassed, mount progressed further and immediately hit a second gate `[Evidence]`:

```text
step: recover_fsync_data done (-22)    // -EINVAL
Cannot recover all fsync data errno=-22
```

My first guess was that the fsync roll-forward node chain had been corrupted during the abrupt interruption `[Hypothesis]`, causing `f2fs_recover_fsync_data()` to fail with `-EINVAL` and abort to `free_meta` `[Evidence]`.

Closer inspection ruled out the simplest version of that guess `[Evidence]`: using `dump.f2fs` alongside raw block reads to examine the tail blocks of all three node segments and parse their node footers showed **zero blocks carrying the `FSYNC` flag**—no active fsync chain was found there. The exact return site producing `-22` along the recovery path was not traced line-by-line `[Unknown]`, so it remains unverified whether `-EINVAL` came from another validation check, a metadata error earlier in the chain, or a separate branch inside `f2fs_recover_fsync_data()`.

**What originally interrupted the write? `[Unknown]`**  
Because subsequent reboots overwrote `ramoops`, no first-hand log from the original crash survived. Candidate triggers include:

* Kernel panic (the `isolview` development branch under test at the time had a known recursive stack-overflow bug observed in a separate run, though no panic log links it to this incident)
* Watchdog reset or power anomaly
* Forced power-button reset (`Reboot reason: 0xcccc` appeared in one UART log on this device, though it cannot be confirmed as the initial event that started the corruption)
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

* **Modified semantics `[Evidence]`:** Log the failure, set `need_fsck = true`, and zero the return code so mount can continue.
* **Potential cost `[Hypothesis]`:** Drops uncheckpointed fsync writes issued since the last checkpoint (brief under ordinary checkpointing, though potentially longer when `checkpoint=fs` / `checkpoint=disable` defers checkpoints), leaving pre-checkpoint committed data intact *(falsification criterion: invalidated if post-recovery verification shows missing data committed prior to the last checkpoint)*.

---

## 4. Layer 3: `f2fs_disable_checkpoint` Hanging Inside `f2fs_gc()`

### Observation & Diagnosis `[Evidence]`

After letting `fsync` recovery pass, the device neither logged an error nor rebooted—it hung inside `f2fs_disable_checkpoint()`.

Adding `dc:` tracepoints inside the function isolated the stall:

```text
dc: get_unusable_blocks done (1738315)    // ~6.6 GiB of accumulated unusable blocks
dc: gc_enter
dc: gc_exit (0)                           // Round 1 succeeded
dc: gc_enter
dc: gc_exit (0)                           // Round 2 succeeded
dc: gc_enter                              // Round 3 entered and did not return
```

The stall was a hang inside `f2fs_gc()`, not simply a runaway retry loop: capping the outer loop to at most 10 GC rounds had no effect, because the loop counter only increments after `f2fs_gc()` returns.

**Why does Android boot enter `f2fs_disable_checkpoint()` at all? `[Evidence]`**  
`/data` carries `checkpoint=fs` in fstab `fs_mgr_flags`. At mount time, Android's `fs_mgr` translates this into the F2FS mount option `checkpoint=disable:0%` so checkpointing is temporarily paused until `vdc checkpoint` commits or rolls back changes after boot. Tracing `parse_options()` captured the exact option string:

```text
raw="...,checkpoint_merge,compress_cache,nodiscard,checkpoint=disable:0%"
```

**Where inside `f2fs_gc()` did round 3 stall? `[Unknown]`**  
The trace only shows that round 3 did not return; no task stack dump (`sysrq-w` / hung-task trace) was captured to pinpoint the exact lock or loop. Candidate causes include:

* An infinite loop over corrupted node or SIT metadata
* Lock contention or deadlock (e.g., `gc_lock` / `cp_global_sem`)
* A stalled underlying I/O wait (though the block layer logged no errors)

### Rescue Patch `[Evidence]`

```c
goto skip_gc;    // Skip emergency GC and continue past the wedged pass
```

In a one-shot rescue context with ample free space remaining, bypassing a wedged GC pass is an acceptable escape move—though leaving those ~1.73M `unusable_blocks` uncollected directly sets up the fourth gate below.

---

## 5. Layer 4: Checkpoint Pause Returning `-EAGAIN` (`-11`)

### Observation & Graceful Degradation `[Evidence]`

With GC skipped, the ~1.73M accumulated `unusable_blocks` remained uncollected. Immediately afterward, the checkpoint-pause path saw `-11` (`-EAGAIN`), which would otherwise abort mount back to `free_meta` and undo the previous three layers of progress.

Degrading gracefully—logging the error while retaining the previous checkpoint mode—allowed mount to finish:

```text
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
```

---

## 6. Full Failure Chain & Rescue Patch Summary

All four blockers nested like onion layers—none of the deeper gates became visible until the one above it was bypassed:

```text
[Unknown] Initial abrupt interruption (panic / watchdog / power anomaly / forced reset, etc.)
   ↓
[Evidence] F2FS enters an inconsistent on-disk state (stale orphan flag + fsync recovery error + large unusable_blocks count)
   ↓
[Evidence] Initial checkpoint snapshot shows state 0x283 (allow_nocrc, nat_bits, orphan_inodes, unmount)
   ↓
[Evidence] Mount hits four consecutive gates:
  1. recover_orphan_inodes  → returns -EIO (silent goto free_meta)
  2. recover_fsync_data     → returns -EINVAL (aborts mount)
  3. disable_checkpoint     → checkpoint=disable:0% invokes f2fs_gc(), which stalls on round 3
  4. checkpoint pause path  → returns -EAGAIN (-11) after GC is skipped
   ↓
[Evidence] Any single abort leaves /data unmounted → mkdir /data/* hits EROFS → init_user0_failed → reboot recovery loop
```

Summary of the **four non-fatal rescue patches** that restored boot:

| Target File | Modification | Rescue Semantics |
| :--- | :--- | :--- |
| `fs/f2fs/checkpoint.c` | Log and `continue` when `recover_orphan_inode` fails | Skip unrecoverable orphan inode entries |
| `fs/f2fs/super.c` | Log and set `err = 0` (with `need_fsck = true`) when `recover_fsync_data` fails | Trade uncheckpointed crash-window writes to preserve the volume |
| `fs/f2fs/super.c` | Skip GC in `f2fs_disable_checkpoint` (`goto skip_gc`) | Bypass the round-3 stall inside `f2fs_gc` |
| `fs/f2fs/super.c` | Gracefully degrade when checkpoint pause returns `-EAGAIN` (`-11`) | Retain previous checkpoint mode so mount completes |

---

## 7. On-Device Observations & Long-Term Risk: Strictly an "Escape Hatch" `[Evidence]`

With graceful degradation in place, the device cleared `init_user0` and completed Android boot. UART logs from the rescue boot captured the sequence (note that the checkpoint state captured here is `0x46` rather than the earlier `0x283` snapshot, and `unusable_blocks` had grown further):

```text
[    5.440503] fsck.f2fs: Info: checkpoint state = 46 :  crc compacted_summary orphan_inodes sudden-power-off
[    5.492196] F2FS-fs (dm-64): diag: ckpt_flags=0x46 orphan_num=0 unusable=2129545
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
[    6.885063] init: starting service 'exec 7 (/system/bin/vdc --wait cryptfs init_user0)'...
[    6.950299] init: Service 'exec 7 ... init_user0)' (pid 968) exited with status 0
[   15.466006] init: processing action (sys.boot_completed=1)
```

Cross-checking `dump.f2fs -d 1 /dev/block/mapper/userdata` with runtime metrics under `/sys/fs/f2fs/dm-64/` showed the volume's actual state:

| Metric | Observed Value | Interpretation |
| :--- | :--- | :--- |
| `valid_block_count` | `13,740,078` | ~**52.4 GiB** of valid data (`df` reports `53G / 110G`, `49%`); user files preserved |
| `free_segment_count` | `23,869` (sysfs `23,868`) | ~**46.6 GiB** free space; comfortable short-term headroom |
| `dirty_segments` / `gc_urgent` | `6,908` / `0` | Large pool of dirty segments with urgent GC inactive |
| `ckpt_flags` / `orphan_num` | `0x46` / `0` | Zero orphan entries reported, though `orphan_inodes` and `sudden-power-off` flags persisted |
| `unusable_blocks` trend | `1,738,315` → `2,129,545` | Unreclaimed blocks grew from ~`6.6 GiB` to ~`8.1 GiB` (**net `+1.5 GiB`**) |

These measurements make it unlikely that the volume will self-heal simply by booting:

1. **`checkpoint=disable` continues failing with `-11` (`-EAGAIN`):** Boot succeeds only because of the rescue degradation. The volume is not settling into a clean checkpoint state, and flashing back the stock kernel brings the recovery loop back.
2. **Unusable blocks keep climbing:** Between the earlier trace and the later verification boot, `unusable_blocks` grew by another ~1.5 GiB. While ~46.6 GiB of free space buys ample time to back up, running daily on rescue patches indefinitely compounds latent risk.
3. **A practical dead-end on stock Android tooling:** Pairing `dm-default-key` metadata encryption with no custom recovery leaves stock tooling unable to decrypt offline or repair this mount path online. The practical options are temporarily booting on the rescue kernel, or backing up the 52.4 GiB of data, performing a factory reset, and flashing back a clean kernel.

Treat these patches strictly as a **one-shot rescue escape hatch**—their value is buying a window to copy data off cleanly when the stock boot chain only offers a wipe.

---

## 8. Postmortem Lessons & Extended Observations

1. **Silent aborts and hangs slow diagnosis drastically `[Evidence]`:** Layer 1 exited to `free_meta` with no error line, and Layer 3 hung inside `f2fs_gc()` with no output. Without UART serial logging and step-by-step instrumentation, the full four-layer chain would have been very hard to isolate.
2. **Passing `fsck.f2fs` does not guarantee a kernel mount `[Evidence]`:** Boot-time/offline `fsck.f2fs` focuses on static structural consistency across metadata tables, whereas kernel mount also runs orphan recovery, fsync replay, `checkpoint=disable`-triggered emergency GC, and checkpoint writes—paths that standard `fsck.f2fs` checks do not exercise in full.
3. **`checkpoint=disable` may widen the blast radius `[Hypothesis]`:** Deferring checkpoints extends uncommitted windows and increases emergency GC pressure *(falsification criterion: weakened if comparable GC hangs occur at similar rates on F2FS volumes without `checkpoint=disable`)*.
4. **`f2fs_gc()` may lack a clean bailout on anomalous metadata `[Hypothesis]`:** Round 3 stalled instead of returning an error code, though lock deadlock vs. metadata-driven loop remains unresolved *(discrimination test: capturing a hung-task or `sysrq-w` stack dump over UART distinguishes a CPU-bound runnable loop from a `D`-state wait on a mutex, rwsem, or I/O)*.
5. **Debug stacked filesystem failures like peeling an onion `[Evidence]`:** Deep filesystem mount failures are often compound rather than single-point faults. Bypassing one layer exposes the next, and controlled per-build instrumentation beats guesswork.

---

## 9. Debugging Toolchain & Open Questions

### Toolchain Used

| Tool / Method | Purpose |
| :--- | :--- |
| UART serial logging | Continuous early-boot log capture (the only reliable channel during a hang) |
| `f2fs_fill_super` step tracepoints | Pinpointing exact mount abort stages |
| `dc:` internal tracepoints | Isolating the round-3 `f2fs_gc` stall inside `f2fs_disable_checkpoint` |
| `dump.f2fs -d 1` / `-b <blkaddr>` | Inspecting superblock, checkpoint, curseg, and individual node blocks |
| Raw block node-footer parsing | Manually checking `next_blkaddr`, `flag`, and `cp_ver` |
| `fsck.f2fs` | Offline user-space static consistency check |

### Open Questions Left for Future Verification

1. **What originally triggered the metadata corruption?** `[Unknown]` `ramoops` was overwritten, leaving no first-hand crash log.
2. **What caused round 3 of `f2fs_gc()` to stall?** `[Unknown]` Still unresolved between a lock deadlock and a metadata-induced loop without a task stack dump.
3. **Why did `ckpt_flags` shift from `0x283` to `0x46` with `orphan_num=0` while `orphan_inodes` stayed set?** `[Unknown]` Likely reflects different checkpoint packs or writes between capture points, pending raw-log comparison.
4. **How did ~1.73M `unusable_blocks` accumulate?** `[Hypothesis]` Likely compounded by long-term churn and abnormal shutdowns, without quantitative attribution.
5. **Is there a causal link between `checkpoint=disable:0%` and this failure mode?** `[Hypothesis]` Not yet tested with controlled experiments.

---

*Epilogue: This investigation took roughly 8 hours across 5 UART captures, 4 kernel build-and-flash cycles, and over 20 kernel tracepoints. If you ever find yourself stuck in an encrypted F2FS bootloop without custom recovery, I hope this writeup serves as a last-resort escape hatch for your data.*