---
title: 架构设计
description: IsolView 三层无 Copy-Up VFS 模型、命名空间切入、轻量进程可见性边界与独立 Rust 存储栈。
---

# 架构设计

IsolView 在 **零 AOSP Framework 修改** 的前提下，直接在 Android 14 GKI Linux `6.1.172` 内核中构建白名单驱动的文件系统视图与写层隔离架构。

> 关于核心设计取舍与真机 GKI 集成深坑，请参阅长文 [为什么不用 OverlayFS？](/zh/engineering/why-not-overlayfs)。

## 系统分层

| 层级 | 实现位置 | 核心职责 |
| --- | --- | --- |
| 内核 VFS 层 | `fs/isolview/` | 统一根实例与逻辑区域、`iso_node`/`iso_object` 分离（独立 `isolview_node` 64 B / `isolview_obj` 344 B slab 缓存）、可选 `CONFIG_ISOLVIEW_DEBUG` 锁序/睡眠守卫、Base / Delta / Forward 路径解析 |
| 接入与控制面 | `kernel/isolation*.c`、`kernel/sys.c` | `/proc/isolation/*` 七个控制接口，以及 Zygote 子进程 `setresuid()` 命名空间切入 |
| 轻量进程视图门控 | `kernel/nsproxy.c`、`kernel/pid.c` | 在不破坏宿主 PID 空间的前提下，通过 `find_vpid` / `find_task_by_vpid` 实施视图级 PID 可见性过滤 |
| 外部存储守护进程 | Rust `isolview-storage` | 基于修改版 `fuser` 提供每视图独立 `/storage/emulated` 挂载（支持 `fuse-bpf` Backing、F2FS Casefold 与项目配额） |
| 控制管理端 | Kotlin / Jetpack Compose | 命名视图方案规划、基线编辑、装配执行与内核状态诊断（`com.isolview.manager`，`v0.2.0-preview`，多语言支持，101 项单元测试） |

## 三层存储模型（无 Copy-Up）

1. **只读快照层（`NODE_BASE`）：** 由采集节点表（`nodes=`）与只读 EROFS 镜像（经导出的 `erofs_iget`）提供既有元数据与内容。T0 内容文件（`t0_content_ro`）与既有名称（`t0_name_immutable`）在修改或改名时直接返回 `-EROFS`，**不存在 Copy-Up 行为**。
2. **独立增量层（`NODE_DELTA` / `NODE_BASE_DELTA`）：** 视图内新建文件、目录、符号链接与允许变更的目录元数据直接落入物理分路径的 `delta` 目录，使用 `1ULL << 32` 以上的合成 `ino`。删除后仍有已打开 fd 的对象进入 `NODE_GONE` 状态，不回落到 `NODE_BASE`。
3. **委托与身份回放层（`fwd_state`）：** 与本地存储状态正交，支持 `FWD_LIVE`（活体透传 `/proc/<pid>` 或选定 `/sys`）、`FWD_PERM`（仅委托宿主权限检查、内容保持 T0 冻结）、`FWD_ALIAS`（Casefold 变体路径归一防逃逸）与 `FWD_DEAD`。`I` 类规则经 `isolation_view_reader()` 对视图读者按名拦截回放 `mountinfo` / `mounts` / `mountstats`。

## 不破坏 Android 生态的轻量进程视图边界

直接启用标准 Linux `PID_NS` 会破坏 Android 中 Zygote、`system_server` 与 Binder 对统一宿主 PID 空间的依赖。IsolView 在 `kernel/nsproxy.c` 切换命名空间时记录 `p->isol_view_ns`，并在 `kernel/pid.c` 的 `find_vpid()` 与 `find_task_by_vpid()` 中执行轻量视图归属过滤：宿主任务走 `likely(!cv)` 快路径几乎零损耗，视图内进程无法枚举跨视图宿主 PID，同时保留对 `isolview_is_real_parent()` 的父进程可见性。

## 内核控制与观测接口（`/proc/isolation/`）

| 接口 | 权限 | 用途 |
| --- | --- | --- |
| `views` | `0600` | 命名视图的 define、bind、unbind、drop 与状态查询 |
| `config` | `0600` | 历史全局目标 UID 与基准策略配置 |
| `ns` | `0200` | 注册 / 注销已装配的视图挂载命名空间 |
| `proj` | `0200` | 登记外部容器配额项目编号，用于 `statfs` 容量统计 |
| `uts` | `0200` | 写入视图内 `uname(2)` 回放用的冻结内核版本串 |
| `status` | `0400` | 只读查看已注册视图、活跃 `isolview` 实例与挂载选项 |
| `events` | `0400` | 只读输出触发与命名空间切入事件日志 |

同时通过 `/sys/module/isolview/parameters/live_objects` 与 `/sys/module/isolview/parameters/live_nodes` 暴露实时对象与节点计数，便于瞬态回收与泄漏验证。

## 明确的使用与安全边界

- **非硬件/虚拟化强安全沙箱：** 视图进程与宿主共享同一 Linux 内核，物理分路径存放增量数据不能抵御内核漏洞逃逸。
- **系统服务代办边界：** 直接文件路径读写落入视图后端，但调用 `getExternalCacheDir()` 等 Framework API 时，系统服务仍可能请求宿主 `vold` 在宿主侧创建目录并修改 Project ID 与默认 ACL。
- **当前验证范围：** 仅在 Google Pixel 8 Pro（Android 14 GKI `6.1.172`）完成有限功能与性能测试，请在专用测试机与可恢复数据上评估。
