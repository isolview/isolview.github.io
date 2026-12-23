---
title: 工程实录
description: IsolView 开发过程中的内核 VFS 架构深挖、真机排障复盘与实测数据记录。
---

# 工程实录

基于真实源码、内核补丁、串口日志与 Pixel 8 Pro 真机配对测速整理的底层工程记录：

- **[为什么不用 OverlayFS？在 Android GKI 内核构建无 Copy-Up 的三层 VFS 视图](/zh/engineering/why-not-overlayfs)** *（2026-12-23）* — 路径边与身份体分离、不破坏 Android 生态的轻量进程可见性边界、五个真机 GKI 6.1 集成深坑与坦诚的 `#176` / `#190` 实测及并发压测数据。
- **[F2FS 挂死排障实录：剥开四层洋葱，在无第三方 Recovery 下抢救加密 `/data`](/zh/engineering/f2fs-debugging)** *（2026-12-22）* — Pixel 8 Pro UART 串口诊断、底层块结构分析与 4 处非致命化内核抢救补丁，完整保住 52.4 GB 加密用户数据。
