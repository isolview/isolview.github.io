---
title: "F2FS 挂死排障实录：剥开四层挂载障碍，在无第三方 Recovery 下抢救加密 /data"
date: 2026-12-22
description: "在无第三方 Recovery、启用 dm-default-key 元数据加密的 Pixel 8 Pro 上，通过 UART 串口日志与 4 处一次性内核抢救补丁剥开四层 F2FS 挂载障碍，完整保住 52.4 GiB 用户数据。"
---

# F2FS 挂死排障实录：剥开四层挂载障碍，在无第三方 Recovery 下抢救加密 `/data`

**测试环境**：Pixel 8 Pro (`husky`) / Tensor G3 / Android 14 / F2FS `/data`（启用 `dm-default-key` 元数据加密）  
**内核版本**：GKI `6.1.172` (`android14-11`)  
**核心症状**：开机卡在 `post-fs-data`，反复触发 `reboot recovery` 死循环

> **标注约定**：`【证据】`= UART 串口日志、内核源码或运行时实测直接观察到；`【推测】`= 基于证据的合理推断（附推翻或鉴别条件）；`【未知】`= 当前缺乏直接证据，未作进一步验证。

---

## 一、现象与困境【证据】

设备在一次异常中断后彻底无法进入 Android。通过 UART 串口抓取早期启动日志，可以看到 `init` 每次走到 `post-fs-data` 阶段都会直接中止并重启：

```text
init: Exec service failed, status 25: Rebooting into recovery, reason: init_user0_failed
reboot: Restarting system with command 'recovery'
```

表层原因很直接：`/data` 挂载失败，导致后续的 `mkdir /data/*` 调用落回到只读根文件系统并返回 `EROFS`，最终触发 `init_user0_failed`，让设备陷入 `reboot recovery` 死循环。

在现代 Android 设备上，这种故障尤其棘手：`/data` 启用了 `dm-default-key` 元数据加密，同时没有可用的第三方 Recovery，原厂 Recovery 除了重试启动或恢复出厂设置外几乎没有其他选项。为了在不清空几十 GiB 用户数据的前提下搞清原因并把数据完整导出来，我通过 UART 串口与逐轮编核打点，一共剥开了四层叠加的挂载障碍。

---

## 二、第一层：`orphan` 恢复静默失败

### 观察与定位【证据】

首先排查明显的结构损坏：`fsck.f2fs` 扫描了 11.7M 个块后，报告**无结构性错误**；但内核执行 `mount()` 依然直接返回 `-EIO`，而且 UART 串口上**没有打印出该失败分支对应的 F2FS 错误日志**。

在 `f2fs_fill_super()` 中逐段插入步骤打点后，中止点被锁定在 `f2fs_recover_orphan_inodes()`。翻看源码立刻找到了串口无报错的原因：

```c
// fs/f2fs/super.c (原代码)
err = f2fs_recover_orphan_inodes(sbi);
if (err)
    goto free_meta;    // 该失败路径静默跳转，不输出错误日志
```

此时读取磁盘上的 checkpoint 元数据，状态显示为 `283`（十六进制 `0x283`：`allow_nocrc nat_bits orphan_inodes unmount`）。`orphan_inodes` 标志位仍处于置位状态，而 `recover_orphan_inode()` 在孤儿 inode 无法正常清理恢复时直接返回 `-EIO`（位于 `fs/f2fs/checkpoint.c:923-925`）。

### 抢救补丁与代价【证据】

```c
err = recover_orphan_inode(sbi, ino);
if (err) {
    f2fs_err(sbi, "orphan ino %u recover failed (%d), skipping", ino, err);
    err = 0;
    continue;
}
```

跳过无法恢复的孤儿条目可以让挂载继续向前推进，潜在代价是在后续清空或修复之前，对应的孤儿 inode / 块元数据可能会持续无法回收。

**小结**：直接跳往 `free_meta` 而不打印日志会造成明显的排障盲区。即便维持严格的挂载失败策略，F2FS 挂载路径的各个退出分支通常也应默认打印 `f2fs_err`。

---

## 三、第二层：`fsync` 恢复返回 `-EINVAL`

### 观察与定位

绕过异常的孤儿 inode 恢复后，挂载继续推进，随即撞上了第二道关卡【证据】：

```text
step: recover_fsync_data done (-22)    // -EINVAL
Cannot recover all fsync data errno=-22
```

最初的直觉是 fsync 前滚（roll-forward）node 链在异常中断时被打坏【推测】，导致 `f2fs_recover_fsync_data()` 返回 `-EINVAL` 并中止跳转到 `free_meta`【证据】。

进一步检查排除了这种最简单的猜测【证据】：使用 `dump.f2fs` 配合原始块读取，检查全部三个 node 段的尾部块并解析 node footer，结果显示**没有任何一个块带有 `FSYNC` 标记**——在这些位置并未找到活跃的 fsync 链。由于当时未对恢复路径逐行追踪 `-22` 的精确返回点【未知】，因此目前无法证实 `-EINVAL` 究竟来自恢复路径上的另一项校验、更早位置的元数据异常，还是 `f2fs_recover_fsync_data()` 内部的其他分支。

**最初究竟是什么打断了写入？【未知】**  
由于后续重启覆盖了 `ramoops`，现场没有留下最初崩溃瞬间的第一手日志，候选原因包括：

* 内核 panic（当时正在测试的 `isolview` 开发分支曾在另一次测试中实证存在递归栈溢出问题，但没有现场 panic 日志将其与本次故障直接关联）
* Watchdog reset 或供电异常
* 强行长按电源键重启（某份 UART 日志中确曾出现过对应的 `Reboot reason: 0xcccc`，但无法证实它就是最初引发元数据损坏的那一次事件）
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

* **修改语义【证据】**：记录错误、置位 `need_fsck = true`，并将返回值归零以允许挂载继续。
* **潜在代价【推测】**：放弃自上次 checkpoint 以来尚未落盘的 fsync 写入（在常规 checkpoint 周期下该窗口通常较短，但在 `checkpoint=fs` / `checkpoint=disable` 推迟 checkpoint 时窗口可能更长），checkpoint 之前已提交的数据保持完好（推翻条件：若恢复后核验发现上次 checkpoint 之前已提交的数据缺失，则该判断不成立）。

---

## 四、第三层：`f2fs_disable_checkpoint` 在 `f2fs_gc()` 内部挂死

### 观察与定位【证据】

放行 `fsync` 恢复后，设备既不报错也不重启，而是直接挂死在 `f2fs_disable_checkpoint()` 内部。

在函数内部加入 `dc:` 追踪打点后，清晰抓到了卡死现场：

```text
dc: get_unusable_blocks done (1738315)    // 累积约 6.6 GiB 不可用块 (unusable_blocks)
dc: gc_enter
dc: gc_exit (0)                           // 第 1 轮成功
dc: gc_enter
dc: gc_exit (0)                           // 第 2 轮成功
dc: gc_enter                              // 第 3 轮进入后不再返回
```

这并不是简单的外层死循环重试，而是卡死在了 `f2fs_gc()` 内部：即使给外层循环加上“最多执行 10 轮 GC”的上限也毫无作用——因为循环计数器只有在 `f2fs_gc()` 返回后才会递增。

**为什么 Android 开机会走到 `f2fs_disable_checkpoint()`？【证据】**  
`/data` 在 fstab 的 `fs_mgr_flags` 中配置了 `checkpoint=fs`。挂载时，Android `fs_mgr` 会将其翻译为 F2FS 挂载选项 `checkpoint=disable:0%`，用于暂时暂停内核 checkpoint，直到开机后由 `vdc checkpoint` 显式提交或回滚变更。在 `parse_options()` 中打点拿到了完整的挂载参数串：

```text
raw="...,checkpoint_merge,compress_cache,nodiscard,checkpoint=disable:0%"
```

**`f2fs_gc()` 第 3 轮具体卡在了哪里？【未知】**  
现有日志只证明第 3 轮没有返回，当时未捕获任务栈回溯（`sysrq-w` 或 hung-task 栈转储）来锁定具体的锁或循环位置。候选原因包括：

* 遇到损坏的 node 或 SIT 元数据导致死循环
* 锁争用或死锁（如 `gc_lock` / `cp_global_sem`）
* 底层 I/O 永久等待（不过块设备层未打印任何错误）

### 抢救补丁【证据】

```c
goto skip_gc;    // 跳过紧急 GC，越过卡死阶段继续执行
```

在剩余可用空间充足的一次性抢救场景下，跳过卡死的 GC 是一步可接受的逃生手段——不过未回收的约 173 万个 `unusable_blocks` 也直接引出了紧随其后的第四道关卡。

---

## 五、第四层：checkpoint 暂停路径返回 `-EAGAIN`（`-11`）

### 观察与优雅降级【证据】

跳过 GC 后，前面累积的约 173 万个 `unusable_blocks` 仍未被回收。紧接着，checkpoint 暂停路径遇到了 `-11`（`-EAGAIN`），按原逻辑会再次中断挂载并退回 `free_meta`，让前三层的推进前功尽弃。

将其改为优雅降级——打印错误日志并保留原有 checkpoint 模式——后，挂载终于得以完成：

```text
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
```

---

## 六、完整故障链与抢救补丁汇总

四道障碍像洋葱一样层层嵌套——不先绕过上一层，根本看不到下一层：

```text
【未知】最初的异常中断（panic / watchdog / 供电异常 / 强行重启等）
   ↓
【证据】F2FS 磁盘状态进入不一致态（orphan 标志残留 + fsync 恢复报错 + 大量 unusable_blocks）
   ↓
【证据】初期 checkpoint 快照显示状态为 0x283（allow_nocrc、nat_bits、orphan_inodes、unmount）
   ↓
【证据】挂载流程连续撞上四道关卡：
  ① recover_orphan_inodes  → 返回 -EIO（静默 goto free_meta）
  ② recover_fsync_data     → 返回 -EINVAL（中止挂载）
  ③ disable_checkpoint     → checkpoint=disable:0% 触发 f2fs_gc()，第 3 轮挂死
  ④ checkpoint 暂停路径     → 跳过 GC 后返回 -EAGAIN（-11）
   ↓
【证据】任意一环中止挂载 → /data 未挂载，mkdir /data/* 触发 EROFS → init_user0_failed → reboot recovery 死循环
```

最终用于恢复启动的 **4 处非致命化抢救补丁**汇总如下：

| 目标文件 | 修改点 | 抢救语义 |
| :--- | :--- | :--- |
| `fs/f2fs/checkpoint.c` | `recover_orphan_inode` 失败 → 打日志并 `continue` | 跳过无法恢复的孤儿 inode 条目 |
| `fs/f2fs/super.c` | `recover_fsync_data` 失败 → 打日志、置 `need_fsck = true` 并置 `err = 0` | 以放弃崩溃窗口内未落盘的 fsync 写入换取保住整卷 |
| `fs/f2fs/super.c` | `f2fs_disable_checkpoint` 跳过 GC (`goto skip_gc`) | 绕过 `f2fs_gc` 第 3 轮挂死 |
| `fs/f2fs/super.c` | checkpoint 暂停遇到 `-EAGAIN` (`-11`) 时优雅降级 | 保留原有 checkpoint 模式，让挂载得以完成 |

---

## 七、实机观测与长期隐患：严格只作“逃生梯”【证据】

优雅降级生效后，设备顺利通过 `init_user0` 并完成 Android 开机。救援启动的 UART 日志记录了完整过程（注意此处读到的 checkpoint 状态为 `0x46`，与更早快照中的 `0x283` 不同，且 `unusable_blocks` 进一步增长）：

```text
[    5.440503] fsck.f2fs: Info: checkpoint state = 46 :  crc compacted_summary orphan_inodes sudden-power-off
[    5.492196] F2FS-fs (dm-64): diag: ckpt_flags=0x46 orphan_num=0 unusable=2129545
[    5.516177] F2FS-fs (dm-64): checkpoint pause failed (-11), retaining previous mode
[    6.885063] init: starting service 'exec 7 (/system/bin/vdc --wait cryptfs init_user0)'...
[    6.950299] init: Service 'exec 7 ... init_user0)' (pid 968) exited with status 0
[   15.466006] init: processing action (sys.boot_completed=1)
```

交叉核对 `dump.f2fs -d 1 /dev/block/mapper/userdata` 与 `/sys/fs/f2fs/dm-64/` 运行时指标，可以看到卷当前的真实状态：

| 观测指标 | 实测数值 | 换算与含义 |
| :--- | :--- | :--- |
| `valid_block_count` | `13,740,078` | 约 **52.4 GiB** 有效数据（`df` 显示 `53G / 110G`，`49%`），用户文件得以保住 |
| `free_segment_count` | `23,869`（sysfs `23,868`） | 约 **46.6 GiB** 可用空间，短期余量充裕 |
| `dirty_segments` / `gc_urgent` | `6,908` / `0` | 存在大量脏段且紧急 GC 未激活 |
| `ckpt_flags` / `orphan_num` | `0x46` / `0` | 报告的孤儿条目数为 0，但 `orphan_inodes` 与 `sudden-power-off` 标志仍残留 |
| `unusable_blocks` 变化趋势 | `1,738,315` → `2,129,545` | 未回收不可用块从约 `6.6 GiB` 涨至约 `8.1 GiB`（**净增 `+1.5 GiB`**） |

这组实测数据表明，仅靠开机很难指望文件系统自行恢复健康：

1. **`checkpoint=disable` 持续以 `-11`（`-EAGAIN`）失败**：能顺利开机依赖的是内核侧的抢救降级，卷本身并没有稳定回到干净的 checkpoint 状态，刷回原厂内核就会立刻重回 Recovery 重启循环。
2. **不可用块仍在持续增长**：从早期追踪到后续复测，`unusable_blocks` 又增加了约 `1.5 GiB`。虽然约 `46.6 GiB` 的剩余空间足够留出充裕的备份时间，但长期背着抢救补丁日用只会不断累积隐性风险。
3. **原厂 Android 工具链下的现实僵局**：`dm-default-key` 元数据加密叠加“无第三方 Recovery”，使原厂工具既无法离线解密导出，也无法在线修复这条挂载路径。现实里只剩两条路：临时靠抢救内核过渡，或者趁现在把 `52.4 GiB` 数据完整备份出来，再执行恢复出厂设置并刷回干净内核。

因此，请严格把这套改动当作**一次性数据抢救逃生梯（One-Shot Rescue Patch）**——它的核心价值是在原厂链路只给双清选项时，帮你争回把数据体面拷出来的窗口期。

---

## 八、复盘与延伸观察

1. **静默中止与无声挂死会极大拖慢排障【证据】**：第一层无错误日志直接跳往 `free_meta`，第三层则在 `f2fs_gc()` 内无声挂死；如果没有 UART 串口与逐段源码打点，很难把四层链路完整剥离出来。
2. **`fsck.f2fs` 通过 ≠ 内核挂载通过【证据】**：开机或离线运行的 `fsck.f2fs` 侧重校验元数据表的静态结构一致性，而内核挂载阶段还会执行孤儿清理、fsync 重放、`checkpoint=disable` 触发的紧急 GC 与 checkpoint 写入，这些路径并未被常规 `fsck.f2fs` 完整覆盖。
3. **`checkpoint=disable` 可能放大影响面【推测】**：推迟 checkpoint 会拉长未提交窗口并加重紧急 GC 压力（推翻条件：若未开启 `checkpoint=disable` 的 F2FS 分区以相近频率复现同类 GC 挂死，则该关联会被削弱）。
4. **`f2fs_gc()` 面对异常元数据可能缺乏干净的异常退出路径【推测】**：第 3 轮直接挂死而非返回错误码，目前尚未确认根因是锁死锁还是元数据死循环（鉴别手段：通过 UART 抓取 hung-task 或 `sysrq-w` 任务栈转储，即可直接区分 CPU 空转的 `R` 态死循环与卡在 mutex / rwsem / I/O 上的 `D` 态等待）。
5. **排查叠加型文件系统故障需要“剥洋葱”策略【证据】**：深层挂载故障往往是复合问题而非单点错误，绕过一层后暴露出下一层是常态，受控的逐轮编核打点远比盲猜高效。

---

## 九、调试工具链与未解之谜

### 本次排障使用的工具链

| 工具 / 手段 | 作用 |
| :--- | :--- |
| UART 串口日志 | 全程捕获早期启动信息（内核挂死时唯一可靠的输出通道） |
| `f2fs_fill_super` 步骤打点 | 逐阶段锁定挂载中止位置 |
| `dc:` 内部打点 | 定位 `f2fs_disable_checkpoint` 内 `f2fs_gc` 第 3 轮挂死 |
| `dump.f2fs -d 1` / `-b <blkaddr>` | 查看 superblock、checkpoint、curseg 与单个 node block |
| 原始块解析 node footer | 手动核对 `next_blkaddr`、`flag` 与 `cp_ver` |
| `fsck.f2fs` | 用户态离线静态结构一致性检查 |

### 留待后续验证的未解之谜

1. **最初触发元数据损坏的真凶是什么？**【未知】因 `ramoops` 被覆盖，缺少崩溃瞬间的第一手日志。
2. **`f2fs_gc()` 第 3 轮挂死的底层机制是什么？**【未知】因未抓取任务栈转储，锁死锁与元数据死循环尚未定论。
3. **为何 `ckpt_flags` 从 `0x283` 变为 `0x46`，且 `orphan_num=0` 时 `orphan_inodes` 标志仍保持置位？**【未知】可能对应不同采集时点的 checkpoint 包或写入状态，尚待核对原始日志。
4. **约 173 万个 `unusable_blocks` 是如何累积出来的？**【推测】可能源于长期文件删改与异常关机叠加，但缺乏定量归因。
5. **`checkpoint=disable:0%` 与此类故障频率是否存在因果关联？**【推测】尚未通过对照实验验证。

---

*后记：本次排障共耗时约 8 小时，累计抓取 5 份 UART 日志、完成 4 轮内核编译刷写，并在内核中埋设了 20 余处调试打点。如果你恰好也遇到了无第三方 Recovery 的加密 F2FS 启动循环，希望这篇记录能成为你抢救数据的最后一条逃生梯。*