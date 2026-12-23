---
title: 开源治理与许可
description: IsolView 的公开审计模式、贡献说明与组件许可证清单。
---

# 开源治理与许可

IsolView 采用受 **SQLite** 启发的开源治理原则：**开放源码供公开审计，但不开放外部代码合并（Open Source, Not Open Contribution）**。

## 维护原则

- **源码公开可审计：** 内核模块、6.1.172 完整集成补丁、Rust 存储守护进程、Kotlin 管理端及真机性能测速套件均公开释出，便于研究者与客户逐行审查。
- **暂不接收外部 PR：** 为保证核心 VFS、命名空间与 SELinux 相关代码在架构理念、内存生命周期和实现风格上的高度一致，默认不合并外部 Pull Request。
- **欢迎问题复现反馈：** 如发现可复现的 Bug、内核异常日志或边界语义问题，欢迎通过 GitHub Issues 提交。

## 许可证清单

| 范围 | 许可证 |
| --- | --- |
| 内核子系统（`fs/isolview/`、`kernel/isolation*.c`）、集成补丁与配套工具自有代码 | `GPL-2.0-only` |
| Android 管理端（`com.isolview.manager`）、Rust 存储守护进程（`isolview-storage`）及 `fuser` 中 IsolView 新增的 Android Backing 回复方法与测试 | `AGPL-3.0-only` |
| 上游 `fuser`（`0.22.0`，位于 `android-app/storage/vendor/fuser`）原有代码 | `MIT` |
| 改编的液态玻璃前端组件（`AndroidLiquidGlass` / `Shapes`） | `Apache-2.0` |

## 免责声明

本项目按「现状（AS IS）」提供，不附带任何明示或默示担保。内核修改与文件系统实验存在数据丢失或无法启动的风险，请仅在专用测试设备上使用并做好完整备份；使用者须自行确保其使用与分发行为符合适用法律法规及相关平台规则。
