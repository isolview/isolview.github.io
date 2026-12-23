---
title: "为什么不用 OverlayFS？在 Android GKI 内核构建无 Copy-Up 的三层 VFS 视图"
date: 2026-12-23
description: "拆解 IsolView 如何在零 AOSP Framework 修改的前提下，基于 Android 14 GKI 6.1.172 实现无 Copy-Up 文件视图、轻量进程可见性边界与真实内核集成。"
---

# 为什么不用 OverlayFS？在 Android GKI 内核构建无 Copy-Up 的三层 VFS 视图

在 Android 上做存储与应用视图隔离，传统做法通常落进两条难啃的路线：要么深度魔改 AOSP Framework，每个季度安全补丁一到就合代码合到怀疑人生；要么在用户态靠大量按包 `bind mount` 硬拼，结果在 SELinux 域权限、挂载表泄露和 VFS 多出口语义不一致上处处漏风。

**IsolView** 走了第三条路：在 **零 AOSP Framework 修改** 的前提下，直接基于 **Android 14 GKI Linux 6.1.172** 实现自定义内核文件系统 `fs/isolview/` 与极简挂载命名空间接入层 `kernel/isolation*.c`。

这篇文章结合公开源码与 42 文件集成补丁，完整拆解三个问题：为什么不直接用 OverlayFS 和标准 `PID_NS`？`isolview` 如何在内核里把路径边与身份体解耦？以及在 Pixel 8 Pro 真机上踩平 EROFS、F2FS `O_TMPFILE`、SELinux `fs_use`、配额 KABI 与 `fuse-bpf` 的真实工程细节。

---

## 1. 为什么不直接套标准 OverlayFS？

直觉上，给应用在只读层上面叠一个可写层，OverlayFS 似乎是最现成的答案。但在需要精确可控视图的 Android 场景下，OverlayFS 有三个根本冲突：

1. **Copy-Up 带来的语义漂移与写放大：** 在 OverlayFS 中写入只读下层文件会触发写时向上复制（Copy-Up），连带改变 inode 身份、扩展属性和底层存储占用。IsolView 对 T0 快照施加了明确的不变约束（`t0_content_ro`、`t0_name_immutable`）：应用对只读快照内容文件没有覆写或改名权限，直接返回 `-EROFS`，**完全没有 Copy-Up 行为**；视图内新建与可变数据直接落在可写 `delta` 树中。
2. **白名单视图 vs. 黑名单 Whiteout：** OverlayFS 默认暴露下层全部目录，只能靠 whiteout 逐个遮盖。IsolView 则是**由采集节点表（`nodes=`）驱动的白名单 VFS 视图**，只读内容直接委托给 EROFS 镜像；既不在采集表、也不在增量层或活体委托规则里的路径，默认直接返回 `ENOENT`。
3. **Android 专属的元数据地狱：** Android 深度依赖 F2FS `fscrypt` 加密上下文、项目配额（Project Quota）、大小写折叠（Casefold）的 `/storage/emulated` 以及严苛的 SELinux 标签语义，通用叠加层很难在不泄露宿主挂载拓扑的前提下保持一致。

---

## 2. 路径边（`iso_node`）与身份体（`iso_object`）分离

在 `fs/isolview/isolview.h` 中，目录树被明确拆成两层结构：

- **`struct iso_node`（路径边）：** 父目录红黑树里的一个名字条目，不保存文件内容与生命周期状态。执行 `rename` 时只需调整树边，无需递归重写子树路径字符串。
- **`struct iso_object`（身份体）：** 承接元数据（`ino`、EROFS `nid`、`mode`、`uid`/`gid`、时间戳、`dev`、SELinux 标签来源）、子节点红黑树、生命周期 `state`、`delta_d` 绑定与委托引用 `fwd`。

`inode->i_private` 绑定的是 `iso_object` 而非 `iso_node`，硬链接或别名边共享同一个身份体，删除规范名时不会留下悬垂指针。

### 五态生命周期机（`enum node_state`）

每个 `iso_object` 通过单值状态机管理本地状态：

| 状态 | 语义 |
| --- | --- |
| `NODE_ABSENT` | 新建前的无效占位状态 |
| `NODE_BASE` | 仅来自 T0 采集表，元数据与内容均冻结 |
| `NODE_DELTA` | 仅存在于视图增量层（分配 `1ULL << 32` 以上的合成 `ino`，与 32 位采集 `ino` 隔离） |
| `NODE_BASE_DELTA` | 来自 T0 采集表且已在 `delta` 层物化（如 T0 目录承接新建子项或属性变更） |
| `NODE_GONE` | 曾有 `delta` 实体并被删除；保留 `delta_d` 绑定继续服务已打开的僵尸 fd，不再回落到 `NODE_BASE` |

对于满足 `iso_private_leaf()` 条件的私有普通文件，删除最后一个名字时会立即从父目录红黑树摘除目录项，让同名新建文件拿到全新的独立 `iso_object`，旧对象则在最后一个关联 inode 释放后交由 RCU 延迟回收；`isolview_iget()` 同时对对象指针与合成 inode 代际做哈希匹配，彻底避免同名重建串号。

只读快照内容直接走 EROFS 读取，补丁仅在 `fs/erofs/inode.c` 增加一行 `EXPORT_SYMBOL_GPL(erofs_iget)`，让 `isolview` 按 `nid` 直接委托 EROFS inode，避免重复缓存数据页。

---

## 3. 正交委托状态（`fwd_state`）与身份面回放

与本地生命周期正交，每个 `iso_object` 维护宿主委托状态 `fwd_state`：

- **`FWD_NONE`：** 纯视图节点，数据来自采集表 / EROFS 或 `delta`。
- **`FWD_LIVE`：** 完全活体透传（如 `/proc/<pid>`、选定 `/sys` 节点），读写与元数据直通宿主真实对象。
- **`FWD_PERM`：** 仅借宿主对象做权限判定，对外仍返回 T0 冻结内容与属性。
- **`FWD_ALIAS`：** 视图内归一别名。在开启 `casefold=1` 时，允许大小写或零宽字符变体路径先经宿主完成权限检查，随后的 `stat`、打开、枚举全部归位到视图规范节点（`iso_alias_canon`），防止借变体路径逃逸读取宿主目录。
- **`FWD_DEAD`：** 负缓存，避免对宿主不存在的对象重复穿透查找。

装配期通过 `servelist` 传入 `L`（活体前缀）、`F`（冻结清单）、`I`（身份面按名拦截）三类规则。其中 `I` 行在 `/proc/<pid>` 等活体树下按 basename 拦截 `mountinfo`、`mounts`、`mountstats`（按 `(name, tgid, start_time)` 区分变体 inode 防止 PID 复用串号），对视图内读者回放规范身份面，而宿主读者通过无锁谓词 `isolation_view_reader()` 继续看到真实宿主状态，方便排障对照。

---

## 4. 不改 AOSP Framework 如何让目标应用进入视图？

1. 管理端提前在私有挂载命名空间中装配好根 `isolview` 实例、逻辑区域以及视图独立的 `/storage/emulated` FUSE 挂载，再通过 `/proc/isolation/views` 注册命名视图与 UID 绑定（内核在 `/proc/isolation/` 下共暴露 `config`、`ns`、`views`、`proj`、`uts`、`status`、`events` 七个控制与观测接口）。
2. 当 Zygote fork 出应用子进程并执行 `setresuid()` 时，`kernel/sys.c` 在 `__sys_setresuid()` 提交新凭证后调用 `isolation_handle_setid()`。
3. 命中目标 UID 后，内核直接通过 `isolation_switch_mntns()` 切换任务的 `mnt_ns` 并更新 `fs->root` / `fs->pwd`——全程不在应用域里发起 `mount` 系统调用，天然绕开应用 SELinux 域的 mount 能力限制。

---

## 5. 不破坏 Android 生态的轻量进程可见性边界

在 Android 上直接给应用套标准 Linux `PID_NS`，很容易与 Zygote、`system_server` 和 Binder 通信里依赖宿主统一 PID 空间的假设打架。

IsolView 选择了一条更克制的折中路径：
- 在 `kernel/nsproxy.c` 的 `switch_task_namespaces()` 中，顺手通过 `WRITE_ONCE(p->isol_view_ns, vns)` 给进入隔离命名空间的任务打上视图归属标记。
- 在 `kernel/pid.c` 的 `find_vpid()` 与 `find_task_by_vpid()` 中接入轻量门控：宿主进程走 `likely(!cv)` 快路径几乎零额外开销；处于隔离视图内的进程在查询时，经 `isol_pid_hidden()` 依次核对 `PID`/`TGID`/`PGID`/`SID`，若目标不属于同一 `isol_view_ns` 且非 `isolview_is_real_parent(t)`，直接返回 `NULL`。

既保住了 Android 宿主 PID 空间的完整兼容性，又在内核查找入口处收紧了跨视图进程枚举面。

---

## 6. 落地 Android 14 GKI 6.1.172 踩过的 5 个真机深坑

在 42 个文件的 `isolview-6.1.172.patch` 中，真正耗掉大量调试时间的往往不是核心树算法，而是 Android 内核子系统的边角契约：

1. **免改出厂策略的 SELinux `fs_use` 注入：** 出厂策略里并没有 `isolview` 的 `fs_use_xattr` 声明。在 `security/selinux/ss/services.c` 新增 `selinux_fsuse_builtin()`，直接借用现成 `ext4`/`f2fs` donor 并通过 `ocontext_to_sid()` 生成与当前策略自洽的 SID；同时在 `security/selinux/hooks.c` 放行新旧 SID 相同的 no-op `setxattr`。
2. **F2FS `O_TMPFILE` 首次链接加密上下文修复：** 在加密 F2FS 的 `delta` 目录上对 `O_TMPFILE`（`i_nlink == 0`）执行首次硬链接时，未走新 inode 元数据初始化路径，后续 `open()` 会报 `fscrypt: Inconsistent encryption context (-EPERM)`。补丁在 `fs/f2fs/dir.c` 补齐了 `f2fs_init_acl()`、`f2fs_init_security()` 与陈旧加密 xattr 清理重写。
3. **兼容 KABI 的配额归属转发：** 在 `fs/quota/quota.c` 利用 KABI 保留槽引入 `resolve_quota_target`，将 `quotactl_fd` 查询与写保护正确转发到底层真实文件系统。
4. **跨视图 Unix 域套接字映射：** 在 `net/unix/af_unix.c` 的 `unix_find_bsd()` 中通过 `isolview_real_sock_inode()` 解析真实底层 socket inode，保证透传路径上的 Unix 套接字正常连通。
5. **外部存储（`/storage/emulated`）与系统服务边界：** 独立 Rust 守护进程 `isolview-storage` 基于修改版 `fuser` 支持 Android `fuse-bpf` Backing、F2FS Casefold 与 `[0x70000000, 0x71000000)` 项目配额分配。实测同样暴露出一条必须正视的边界：直接路径读写能稳稳落入视图后端，但应用调用 `getExternalCacheDir()` 等 Framework API 时，系统服务仍可能让宿主 `vold` 在宿主侧创建缺失目录并改动 Project ID 与默认 ACL。

---

## 7. 坦诚的真机性能数据（Pixel 8 Pro · GKI 6.1.172）

项目公开了完整的宿主/视图配对基准数据（每条路径 1,534,000 次非空计时，绑定 CPU 4，热缓存，root 单进程）：

- **显著优化项（2026-12-14 `run-101`）：** 同名建写删 `data_create4K` p50 从 576.396 µs 降至 **56.153 µs（-90.3%，配对倍数从 12.549× 降至 1.479×）**，同名 `data_mkdir` 从 213.095 µs 降至 **36.235 µs（-83.0%，8.898× → 1.725×）**；已打开文件的 4 KiB 定位读 `pread` 稳定在宿主的 **1.00×–1.07×**，同名批测前后漂移小于 1%。
- **`#176` 已记录的性能回退与待定位项（2026-12-22）：**
  - `/data/local/tmp` 预热后的打开再关闭从 3.988 µs（1.849×）回退至 **17.863 µs（8.000×）**。
  - `Download`（经由 `isolview-storage` FUSE 路径）重复 `stat` 与 4 KiB 定位写分别达到宿主的 **268.171×（421.021 µs）** 与 **51.431×（59.876 µs）**，而同路径打开关闭和建写删反而快于宿主（0.416× / 0.389×）。
- **`#190` 生产态构建与并发压测验证（2026-12-23 · `v0.2.0-preview`，`CONFIG_ISOLVIEW_DEBUG=n`）：**
  - `/data/local/tmp` 中 `data_dir64` 从 19.185 µs 降至 **13.957 µs（0.529×）**，已打开文件 `data_pread4K` 与宿主持平（**0.570 µs，1.000×**），`data_open` 为 **18.473 µs（8.648×）**，同名批测漂移 **0.35%**。
  - 独立 `isolview_obj`（344 B）与 `isolview_node`（64 B）slab 缓存连续两轮通过 6 套多线程并发、VFS 协议与瞬态回收压测（`TOTAL FAILS: 0`），共享 `wdir` 第 2 轮双次 `drop_caches` 后 `live_objects`/`live_nodes` 增量**精确为 `+0`**，`dmesg` 零 `isolview`/`SLUB`/`BUG`/`lockdep` 警告。详见 [`#190` 完整报告](https://github.com/BaoMaoCat/isolview/blob/0a4869664d7de9a33dbd9a0ad8e154eb7456a36f/docs/benchmarks/2026-12-23/README.zh-CN.md)。

所有原始 CSV、测速工具源码与完整补丁均已在 [IsolView 仓库](https://github.com/BaoMaoCat/isolview) 中公开，欢迎复现与审阅。

---

## 边界声明

IsolView 中的视图进程与宿主共用同一个 Linux 内核，增量数据的物理分路径存放**不是**硬件或虚拟化级别的强安全边界。项目专注 Android GKI 文件系统视图与写层隔离机制本身，不提供任何风控或反作弊绕过支持。

如果您的研究或工程团队需要在指定 Android GKI `6.1+` 内核树上进行定向移植或搭建可复现的隔离审计环境，请参阅 [基线与定制服务](/zh/services)。
