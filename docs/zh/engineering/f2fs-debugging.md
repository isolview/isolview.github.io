---
title: "F2FS 挂死排障实录：剥开四层洋葱，在无第三方 Recovery 下抢救加密 /data"
date: 2026-12-22
description: "在无第三方 Recovery、启用 dm-default-key 元数据加密的 Pixel 8 Pro 上，通过 UART 串口与 4 处非致命化抢救补丁剥开四层 F2FS 挂载障碍，完整保住 52.4 GB 用户数据。"
---

# F2FS 挂死排障实录：剥开四层洋葱，在无第三方 Recovery 下抢救加密 `/data`

**测试环境**：Pixel 8 Pro (`husky`) / Tensor G3 / Android 14 / F2FS `/data`（启用 `dm-default-key` 元数据加密）  
**内核版本**：GKI `6.1.172` (`android14-11`)  
**核心症状**：开机卡在 `post-fs-data`，反复触发 `reboot recovery` 死循环

> **标注约定**：`【证据】`= UART 串口日志、源码或运行时实测直接支撑；`【推测】`= 基于证据的合理推断（附推翻条件）；`【未知】`= 当前缺乏直接证据，仍待核实。

---

## 一、现象与困境【证据】

设备在一次异常中断后彻底无法进入系统。通过 UART 串口抓取启动日志，可以看到系统每次走到 `post-fs-data` 阶段都会直接崩溃重启：

```text
init: Exec service failed, status 25: Rebooting into recovery, reason: init_user0_failed
reboot: Restarting system with command 'recovery'
```

根因表象很直接：`/data` 分区挂载失败，导致后续所有 `mkdir /data/*` 调用全部返回 `EROFS`，最终触发 `init_user0_failed` 并陷入无限重启进 Recovery 的循环。

在现代 Android 设备上，这种故障尤其棘手：`/data` 启用了 `dm-default-key` 元数据加密，同时设备缺乏可用的第三方 Recovery，原厂 Recovery 除了重试几乎只剩“恢复出厂设置”这一个选项。为了在不清空几十 GB 数据的前提下搞清真相并把系统拉起来，我通过 UART 串口和逐轮编核打点，一共剥开了四层隐藏的挂载障碍。

---

## 二、第一层：`orphan` 恢复静默失败

### 观察与定位【证据】

首先排除明显的结构损坏：`fsck.f2fs` 全量扫描全部 11.7M 个块后，报告**无结构性错误**；但内核执行 `mount()` 时依然直接返回 `-EIO`，而且 UART 串口上**看不到任何一行 F2FS 错误日志**。

在 `f2fs_fill_super()` 中逐段插入步骤打点后，故障点被锁定在 `f2fs_recover_orphan_inodes()`。翻看源码立刻找到了“静默失败”的源头：

```c
// fs/f2fs/super.c (原代码)
err = f2fs_recover_orphan_inodes(sbi);
if (err)
    goto free_meta;    // 静默跳转，不输出任何错误日志
```

进一步读取元数据确认，当前 checkpoint 状态为 `283 : allow_nocrc nat_bits orphan_inodes unmount`——孤儿节点标志位仍处于激活状态，而 `recover_orphan_inode()` 在孤儿 inode 对应的 node 块未清理干净时会直接返回 `-EIO`（位于 `fs/f2fs/checkpoint.c:923-925`）。

### 抢救补丁【证据】

```c
err = recover_orphan_inode(sbi, ino);
if (err) {
    f2fs_err(sbi, "orphan ino %u recover failed (%d), skipping", ino, err);
    err = 0;
    continue;
}
```

**小结**：`goto free_meta` 不打日志是极大的排障盲区。内核 F2FS 的挂载失败路径理应默认输出错误日志，而不是无声退出。

---

## 三、第二层：`fsync` 恢复返回 `-EINVAL`

### 观察与定位

跳过异常的孤儿 inode 恢复后，挂载流程向前推进，随即撞上了第二处阻断点【证据】：

```text
step: recover_fsync_data done (-22)    // -EINVAL
Cannot recover all fsync data errno=-22
```

最初的直觉是 fsync node 链（roll-forward log）在异常中断时被打坏【推测】，导致 `f2fs_recover_fsync_data()` 重放失败并返回 `-EINVAL`，再次触发 `goto free_meta`【证据】。

但进一步验证带来了一个**关键发现**【证据】：使用 `dump.f2fs` 配合 raw block 直接读取三个 node 段的尾部块并解析 node footer，发现**没有任何一个块带有 `FSYNC` 标记**——fsync 链本身其实是空的。因此 `-22` 并非来自链表结构损坏，而是恢复路径中其他校验逻辑（如 `is_recoverable_dnode()` 中的 `cp_ver` 校验）未通过所致。

**最初究竟是什么打断了写入？【未知】**  
由于 `ramoops` 已被后续重启覆盖，现场并未留存最初崩溃瞬间的日志，仅能列出候选原因：

* 内核 panic（当时正在测试的 `isolview` 源码中曾记录过“递归炸栈，实证 panic”的风险，但无现场 panic 日志佐证）
* Watchdog reset 或供电异常
* `fastboot` 重置 / 长按电源键（某次 UART 日志确曾出现长按电源键对应的 `Reboot reason: 0xcccc`，但无法证实它就是最初造成损坏的那一次）
* F2FS 写路径自身的缺陷

### 抢救补丁与代价

```c
err = f2fs_recover_fsync_data(sbi, false);
if (err < 0) {
    need_fsck = true;
    f2fs_err(sbi, "Cannot recover all fsync data errno=%d, continuing mount", err);
    err = 0;
}
```

* **修改语义【证据】**：打印错误并标记 `need_fsck = true`，将返回值归零以继续挂载。
* **潜在代价【推测】**：仅丢失上次 checkpoint 到崩溃瞬间之间的 fsync 写入（通常为秒级窗口），checkpoint 之前已落盘的数据保持完好（推翻条件：若恢复后出现超出该时间窗口的数据丢失，则该评估不成立）。

---

## 四、第三层：`f2fs_disable_checkpoint` 触发 GC 挂死

### 观察与定位【证据】

放行 `fsync` 恢复后，系统既不报错也不重启，而是直接在 `f2fs_disable_checkpoint()` 内部**无限期挂死**。

在函数内部加入 `dc:` 追踪打点后，抓到了非常清晰的心跳中断现场：

```text
dc: get_unusable_blocks done (1738315)    // 累积约 173 万个不可用块 (unusable_blocks)
dc: gc_enter
dc: gc_exit (0)                           // 第 1 轮成功
dc: gc_enter
dc: gc_exit (0)                           // 第 2 轮成功
dc: gc_enter                              // 第 3 轮进入后永不返回
```

实测表明，问题出在 **`f2fs_gc()` 内部永久挂死**，而非简单超时；曾尝试给外层循环加上“最多执行 10 轮 GC”的上限，但完全无效——因为循环计数器只在 `f2fs_gc()` 返回后才递增，函数本身不返回时计数器根本不会动。

**为什么 Android 启动会走到 `f2fs_disable_checkpoint()`？【证据】**  
`/data` 在 fstab 的 `fs_mgr_flags` 中配置了 `checkpoint=fs`，Android `fs_mgr` 会在挂载时将其动态翻译为 F2FS 挂载选项 `checkpoint=disable:0%`（禁用内核自动 checkpoint，改由 `vdc checkpoint` 显式托管）。在 `parse_options()` 中打点拿到了真实的挂载参数串：

```text
raw="...,checkpoint_merge,compress_cache,nodiscard,checkpoint=disable:0%"
```

**`f2fs_gc()` 具体卡在了哪里？【未知】**  
目前只确认它在第 3 轮永不返回，尚未进一步定位到具体锁或指令，候选原因包括：

* 撞到损坏的 node / SIT 元数据块进入死循环
* 锁死锁（如 `gc_lock` / `cp_global_sem` 等）
* 底层 I/O 永久等待（但块设备层无任何报错日志）

### 抢救补丁【证据】

```c
goto skip_gc;    // 跳过紧急 GC，直接进入后续 write_checkpoint
```

在抢救场景下，GC 属于空间回收与性能优化而非挂载正确性的硬前提，当存储空间本身仍有余量时，应当允许跳过卡死的 GC 流程。

---

## 五、第四层：`f2fs_write_checkpoint` 返回 `-EAGAIN`（`-11`）

### 观察与优雅降级【证据】

跳过卡死的 GC 后，前面累积的约 173 万个 `unusable_blocks` 并未被回收。紧接着执行的 `f2fs_write_checkpoint()` 因不可用块过多直接返回 `-11`（`-EAGAIN`），险些再次触发 `goto free_meta` 导致整个挂载前功尽弃。

最终将此处的失败调整为优雅降级：打印错误并保留原有 checkpoint 模式，避免阻断开机：

```text
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
```

---

## 六、完整根因链与抢救补丁汇总

四层问题就像剥洋葱一样环环相扣——不修掉前面一层，根本看不到后面那一层：

```text
【未知】最初的异常中断（panic / watchdog / 供电异常 / 强行重启等）
   ↓
【证据】F2FS 元数据进入异常态（orphan 标志残留 + fsync 恢复异常 + SIT types 不一致）
   ↓
【证据】Checkpoint 状态矛盾：allow_nocrc + orphan_inodes + unmount
   ↓
【证据】挂载流程遭遇四道连续关卡：
  ① recover_orphan_inodes  → 返回 -EIO（静默 goto free_meta）
  ② recover_fsync_data     → 返回 -EINVAL（goto free_meta）
  ③ disable_checkpoint     → checkpoint=disable:0% 触发 f2fs_gc 第 3 轮挂死
  ④ write_checkpoint       → 跳过 GC 后返回 -EAGAIN（-11）
   ↓
【证据】任意一环阻断 mount → /data 不可用 (EROFS) → init_user0_failed → reboot recovery 死循环
```

最终用于打通挂载的 **4 处非致命化补丁**如下：

| 目标文件 | 修改点 | 抢救语义 |
| :--- | :--- | :--- |
| `fs/f2fs/checkpoint.c` | `recover_orphan_inode` 失败 → 打日志并 `continue` | 跳过无法清理的坏孤儿 inode |
| `fs/f2fs/super.c` | `recover_fsync_data` 失败 → 打日志并置 `err = 0` | 放弃崩溃窗口内少量 fsync，保住主体数据 |
| `fs/f2fs/super.c` | `f2fs_disable_checkpoint` 跳过 GC (`goto skip_gc`) | 避开 `f2fs_gc` 第 3 轮永久挂死 |
| `fs/f2fs/super.c` | checkpoint 暂停遇到 `-EAGAIN` (`-11`) 时优雅降级 | 保留原有模式继续引导，避免阻断挂载 |

---

## 七、实机观测与长期隐患：为什么它只能是“逃生梯”【证据】

补丁调整为优雅降级后，设备顺利通过 `init_user0` 并完成开机。从开机时刻抓取的 UART 诊断日志可以清楚看到完整链路：

```text
[    5.440503] fsck.f2fs: Info: checkpoint state = 46 :  crc compacted_summary orphan_inodes sudden-power-off
[    5.492196] F2FS-fs (dm-64): diag: ckpt_flags=0x46 orphan_num=0 unusable=2129545
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
[    6.885063] init: starting service 'exec 7 (/system/bin/vdc --wait cryptfs init_user0)'...
[    6.950299] init: Service 'exec 7 ... init_user0)' (pid 968) exited with status 0
[   15.466006] init: processing action (sys.boot_completed=1)
```

结合 `dump.f2fs -d 1 /dev/block/mapper/userdata` 与 `/sys/fs/f2fs/dm-64/` 运行时指标，可以看到三个非常关键的现实状态：

| 观测指标 | 实测数值 | 换算与含义 |
| :--- | :--- | :--- |
| `valid_block_count` | `13,740,078` | 约 **52.4 GB** 有效数据（`df` 显示已用 `53G / 110G`，`49%`），用户资料完整保住 |
| `free_segment_count` | `23,869`（sysfs `23,868`） | 约 **46.6 GB** 可用空间，短期内空间充裕 |
| `dirty_segments` / `gc_urgent` | `6,908` / `0` | 存在大量脏段且紧急回收未激活 |
| `ckpt_flags` / `orphan_num` | `0x46` / `0` | 实际已无孤儿节点，但 `orphan_inodes` 与 `sudden-power-off` 标志仍残留 |
| `unusable_blocks` 变化趋势 | `1,738,315` → `2,129,545` | 待回收垃圾块从 `6.6 GB` 涨至 `8.1 GB`（**净增 `+1.5 GB`**） |

这组数据彻底打破了“开机后靠系统自己慢慢养好”的幻想：

1. **`checkpoint=disable` 持续以 `-11`（`-EAGAIN`）失败**：设备能正常开机完全依赖内核侧的优雅降级，底层始终无法落出一份干净的 checkpoint 状态，一旦刷回原厂内核就会立刻重回重启死循环。
2. **垃圾块在持续缓慢累积**：从首次诊断到本次复测，`unusable_blocks` 已经又多出了 `1.5 GB`。短期看剩余空间还有 `46.6 GB` 足够从容操作，但长期背着补丁日用终究是在积累隐性风险。
3. **现代 Android 设备的无解僵局**：在 `dm-default-key` 元数据加密叠加“无第三方 Recovery”的前提下，原厂链路既不提供离线解密导出，也无法在线彻底修复，最后实际上只剩**“继续背着补丁过渡”**或**“趁现在把 52.4 GB 数据完整备份出来，然后恢复出厂设置、刷回原厂内核”**两条路。

因此，请严格把这套补丁当作**一次性数据抢救逃生梯（One-Shot Rescue Patch）**——它的最大价值，是在原厂系统逼你盲点双清时，替你争回把几十 GB 数据体面救出来的窗口期。

---

## 八、复盘与延伸观察

1. **静默失败是排障最大杀手【证据】**：四层障碍里有三层直接 `goto free_meta` 且缺少明确报错，没有 UART 串口和手动源码打点几乎无从下手。即便不放宽错误容忍度，F2FS 挂载失败路径也应当默认打印 `f2fs_err`。
2. **`fsck` 通过 ≠ 内核挂载通过【证据】**：`fsck.f2fs` 重点校验 SIT/NAT/SSA 等静态元数据结构一致性；而内核挂载阶段还要跑 orphan 清理、fsync 重放、`checkpoint=disable` 触发的紧急 GC 与 checkpoint 写入，这些路径并不在常规 `fsck` 的覆盖范围内。
3. **`checkpoint=disable` 可能放大损坏面【推测】**：禁用自动 checkpoint 会拉长未落盘状态周期、增加紧急 GC 的负担（推翻条件：若在未开启 `checkpoint=disable` 的 F2FS 分区上同样高频复现该类 GC 挂死，则此关联不成立）。
4. **GC 对异常元数据可能缺乏容错退出机制【推测】**：`f2fs_gc` 在第 3 轮直接挂死而非返回错误码，目前尚未确认是死锁还是撞坏块死循环（推翻条件：若在 `f2fs_gc` 内部加入超时机制后能够安全跳过，则更偏向锁争用/死锁而非坏块死循环）。
5. **排障需要“剥洋葱”心态【证据】**：复杂文件系统故障很少是单点问题，修完第一处暴露出第二、第三处是常态，保持每轮编译都有清晰的日志打点比盲猜快得多。

---

## 九、调试工具链与未解之谜

### 本次排障使用的工具链

| 工具 / 手段 | 作用 |
| :--- | :--- |
| UART 串口日志 | 全程捕获启动信息（内核挂死时唯一可靠的输出通道） |
| `f2fs_fill_super` 步骤打点 | 逐阶段锁定挂载中断点 |
| `dc:` 内部打点 | 定位 `f2fs_disable_checkpoint` 内 `f2fs_gc` 第 3 轮挂死 |
| `dump.f2fs -d 1` / `-b <blkaddr>` | 查看 superblock、checkpoint、curseg 与单个 node block |
| Raw block 解析 node footer | 手动核对 `next_blkaddr`、`flag` 与 `cp_ver` |
| `fsck.f2fs` | 用户态静态结构一致性检查（需未挂载态） |

### 留待后续验证的未解之谜

1. **最初触发元数据损坏的真凶是什么？**【未知】因 `ramoops` 被覆盖，缺少崩溃瞬间的第一手日志。
2. **`f2fs_gc` 第 3 轮永久挂死的底层机制是什么？**【未知】尚未进一步定位究竟是锁死锁还是损坏元数据导致的死循环。
3. **173 万个 `unusable_blocks` 是如何累积的？**【推测】可能源于长期文件删改与异常关机叠加，但无精确量化归因。
4. **`checkpoint=disable:0%` 与此类损坏频率是否存在因果关联？**【推测】尚未做对照实验验证。

---

*后记：本次排障共耗时约 8 小时，累计抓取 5 份 UART 日志、完成 4 轮内核编译刷写，并在内核中埋设了 20 余处调试打点。如果你恰好也遇到了无第三方 Recovery 的加密 F2FS 启动循环，希望这篇记录能成为你抢救数据的最后一条逃生梯。*
