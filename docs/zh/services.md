---
title: 基线与定制服务
description: Android GKI 参考基线、定向内核移植与可复现隔离审计环境搭建服务。
---

# 基线与定制服务

IsolView 开放源码供公开审计与研究复现。由于不同厂商机型在 SoC、工具链、KMI/ABI 约束与出厂 SELinux 策略上差异极大，项目**明确不承诺覆盖全机型的通用预编译支持**。

面向安全研究人员、应用行为分析团队与 Android 底层工程师，提供范围清晰的定向内核工程服务。

## 已验证参考基线

| 路线 | 内核版本与环境 | 状态 |
| --- | --- | --- |
| 主参考基线（`#190` · `v0.2.0-preview`） | Android 14 GKI Linux `6.1.172`（`android14-6.1-2026-06`，ARM64 / Pixel 8 Pro，`CONFIG_ISOLVIEW_DEBUG=n`） | 活跃维护 |
| 定向 GKI 分支 | 具备完整可编译源码树的厂商 / AOSP GKI `6.1+` 衍生内核 | 按需评估 |

## 可承接服务范围

- **定向 GKI 内核移植：** 将 `fs/isolview/`、`kernel/isolation*.c`、`kernel/pid.c` 及配套最小钩子干净适配至目标机型内核源码树，妥善处理 KMI/ABI 与文件系统兼容性。
- **可复现隔离审计环境搭建：** 为合法合规的安全审计、应用文件行为观测与 VFS 研究，配套搭建 EROFS 快照管线（`snapcopy` / `mkimg`）、`isolview-storage`（`fuse-bpf` Backing 与项目配额）及目标机最小 SELinux 规则。
- **底层 VFS 与 F2FS 排障咨询：** 针对 Android GKI 文件系统异常、F2FS `fscrypt`/`O_TMPFILE` 边界问题、挂载拓扑收敛与配对性能基准排查提供定向分析。

## 明确不承接范围

为确保项目长期健康与合规边界清晰，以下需求**一律不接**：

- 反作弊对抗、游戏修改或任何第三方风控/检测绕过方案。
- 黑灰产改机、批量养号或自动化刷量环境。
- 无明确范围边界的“全机型长期保编译”需求。

## 沟通与交付流程

1. **提供技术背景：** 说明目标机型/芯片平台、内核版本（`uname -a` 及源码获取情况）与具体研究或工程目标。
2. **可行性评估：** 启动前核对内核源码完整性、工具链/KMI 约束与交付验收标准。
3. **按里程碑交付：** 提供整洁的内核补丁集、可复现构建说明与实测验证记录。

**联系方式：** [isolview@proton.me](mailto:isolview@proton.me)，或通过 [GitHub](https://github.com/BaoMaoCat/isolview) 联系。
