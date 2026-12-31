// 官方预设的默认停用名单与 preset id 匹配规则。
//
// chat / minimal 用 complete persona 取代了系统提示，且自身不装配 annals 的
// 工具语义；默认停用它们，避免只剩 root 注册的工具/提醒漏进会话。
// 其它官方预设（standard / cordis / ptc）默认启用。

export const DEFAULT_DISABLED_PRESETS = Object.freeze(['chat', 'minimal']);

/**
 * preset id 是否命中停用名单：不含 `*` 按前缀匹配，含 `*` 按 glob 匹配。
 *
 * @param {unknown} preset - 当前会话的 preset id。
 * @param {readonly string[]} patterns - 停用名单。
 * @returns {boolean}
 */
export function matchesPresetPatterns(preset, patterns) {
  if (typeof preset !== 'string' || preset.length === 0 || !Array.isArray(patterns)) return false;
  return patterns.some((pattern) => {
    if (typeof pattern !== 'string' || pattern.length === 0) return false;
    if (pattern.includes('*')) {
      const re = new RegExp(
        '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
      );
      return re.test(preset);
    }
    return preset.startsWith(pattern);
  });
}
