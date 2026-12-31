## 0.12.1

这一版是 DSH 版本兼容修复：新增对 DSH 0.4.0-rc.2 与 0.4.1-alpha.1 的支持，其余功能与日志格式与 0.12.0 相同。

**兼容范围**：DSH `>=0.3.0-alpha.1 <=0.4.0-rc.2 || 0.4.1-alpha.1`（0.2 不再支持；0.4.0 正式版、0.4.1 其他版本及 0.5 尚未验证、不放行）。

### 主要变更

- **适配 DSH 0.4.1-alpha.1 文件写入接口**：新增 `lib/core/fs-compat.js` 兼容层，按宿主 `profileContext.runtimeVersion` 判定；0.4.1-alpha.1 及以上用 `ctx.fs.writeText(target, content, { createMode: 0o644, expected? }, signal, policy)`，0.3–0.4.0-rc.2 保持旧式 `expected` 参数，避免 0.4.1-alpha.1 报 `FS_INVALID_ARGUMENT`。
- **兼容 DSH 0.4.0-rc.2**：其升级指南只有内置写文件工具的 POSIX 权限变化，不涉及 annals 使用的插件接口。
- **依赖范围**：`engines.dsh` 纳入 0.4.0-rc.2 与 0.4.1-alpha.1；`@deepseek-ai/schemastery` peer 范围补上 `^3.21.1-alpha.1`。

### 升级（从 0.12.0）

- 不需要手工迁移，日志格式与 v3 布局不变。
- 已核对 DSH 0.4.1-alpha.1 升级指南中其余破坏项，未发现 annals 使用的接口受影响。
- 当前发布验证环境仍为 DSH 0.4.0-rc.1：新旧两套 `writeText` 参数校验与守卫已由离线测试覆盖，真实 DSH 0.4.1-alpha.1 运行时待本地升级后验证。

### 安装

```powershell
dsh plugin --profile web add dsh-annals
```

已有安装直接重新执行同一条命令升级即可。
