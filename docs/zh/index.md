---
layout: home

hero:
  name: IsolView
  text: 基于 Android GKI 的内核级文件系统视图与写层隔离
  tagline: 零 AOSP Framework 修改。无 Copy-Up 的三层白名单 VFS 文件视图（只读基线 / 独立增量 / 策略委托），配合独立 Rust 存储守护进程。
  image:
    light: /logo-light.svg
    dark: /logo-dark.svg
    alt: IsolView 标志
  actions:
    - theme: brand
      text: 架构设计
      link: /zh/architecture
    - theme: alt
      text: 基线与定制服务
      link: /zh/services
    - theme: alt
      text: 下载发布 (v0.2.0-preview)
      link: https://github.com/BaoMaoCat/isolview/releases/tag/v0.2.0-preview
    - theme: alt
      text: 查看源码
      link: https://github.com/BaoMaoCat/isolview

features:
  - title: 三层 VFS 模型，无 Copy-Up
    details: 在 fs/isolview 中构建 EROFS 只读快照（Base）、物理分路径可写增量层（Delta）与实时委托层（Forward）。T0 快照项默认不可覆写改名（-EROFS），无写时拷贝语义漂移。
  - title: 零 AOSP Framework 侵入
    details: 在 kernel/sys.c 的 setresuid() 路径自动切入预装配挂载命名空间，不在应用域执行 mount 系统调用，无需维护庞大的框架层魔改补丁。
  - title: 独立 Rust 存储守护进程
    details: isolview-storage 基于修改版 fuser 为每个命名视图提供独立的 /storage/emulated 挂载，原生适配 Android fuse-bpf Backing、F2FS Casefold 与独立项目配额。
  - title: 公开审计，坦诚标注边界
    details: 内核/工具采用 GPL-2.0-only，管理端与存储进程采用 AGPL-3.0-only；公开 Pixel 8 Pro 真机配对实测数据与已知限制，遵循类 SQLite 开源治理。
---

<div class="vp-doc" style="max-width: 1152px; margin: 2.5rem auto 0; padding: 0 24px;">

## 参考基线（`#190` · `v0.2.0-preview`）

| 组件 | 当前已验证规格 |
| --- | --- |
| 内核基线 | Android 14 GKI Linux `6.1.172`（`android14-6.1-2026-06`，基线提交 `492b7ab4e839`，`CONFIG_ISOLVIEW_DEBUG=n`） |
| 集成补丁范围 | 42 个文件（`fs/isolview/`、`kernel/isolation*.c`、`kernel/pid.c` 及 EROFS / F2FS / SELinux / Quota 最小钩子） |
| 外部存储进程 | Rust `isolview-storage`（支持 Android `fuse-bpf` Backing 扩展回复） |
| 管理前端 | Kotlin / Jetpack Compose（`com.isolview.manager`，`v0.2.0-preview`，多语言支持，101 项单元测试） |
| 参考验证设备 | Google Pixel 8 Pro（实验性源码预览） |

## 工程实录与技术支持

- **[为什么不用 OverlayFS？在 Android GKI 内核构建无 Copy-Up 的三层 VFS 视图 →](/zh/engineering/why-not-overlayfs)**
- **[F2FS 排障实录：抢救 52.4 GB 加密用户数据复盘 →](/zh/engineering/f2fs-debugging)**
- **[#190 文件视图、FUSE 与并发回收压力测试报告 →](https://github.com/BaoMaoCat/isolview/blob/0a4869664d7de9a33dbd9a0ad8e154eb7456a36f/docs/benchmarks/2026-12-23/README.zh-CN.md)**
- **[了解定向 GKI 移植与隔离审计环境服务 →](/zh/services)**

</div>
