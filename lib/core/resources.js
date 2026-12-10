// 包内资源读取 —— core/resources.js
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PKG_ROOT, LOG_DIR, GENERATOR_DIR, INDEX_SCRIPT, generatorRelF } from './paths.js';

// ============================================================================
// 包内资源（读不到就让插件加载失败，而不是带着空技能静默跑）
// ============================================================================

/**
 * @param {string} name - `assets/` 下的文件名。
 * @returns {string} 文件全文。
 */
export function readAsset(name) {
  const file = join(PKG_ROOT, 'assets', name);
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`dsh-annals: 读不到资源 ${file}（${String(error)}）`);
  }
}

// trimStart：assets/annals.md 是「SKILL.md 去掉 frontmatter」的产物，首行会留一个空行 ——
// 技能正文不该以空行开头（前身那个旧技能的正文同样处理过这个细节）。
export const ANNALS_BODY = readAsset('annals.md').trimStart();
/** 小鲸鱼人设（标准版 / 精简版）。默认关闭，开启后作为独立 systemPrompt section 注入。 */
export const PERSONA_TEXT = readAsset('persona.md').trim();
export const PERSONA_SIMPLE_TEXT = readAsset('persona-simple.md').trim();
export const BUILD_INDEX_SOURCE = readAsset('build-index.mjs');
// 生成器 import 了同目录的 log-parse.mjs（词法定义单一份），两个必须一起落地 ——
// 只写 build-index.mjs 会 ERR_MODULE_NOT_FOUND，而且是在用户第一次跑的时候才炸。
export const LOG_PARSE_SOURCE = readAsset('log-parse.mjs');
export const GITATTRIBUTES_SOURCE = readAsset('gitattributes');

// ============================================================================
// 复制进工作区的系统资产清单（单一真源）：init 与 ensureAssetsFresh 都遍历它。
// 只含系统文件；用户数据（_项目词表.md、日志正文）与运行时资源（annals.md、persona*.md，不落地）不在内。
// ============================================================================
export const SYSTEM_ASSETS = [
  { name: 'build-index.mjs', source: BUILD_INDEX_SOURCE, dest: (cwd) => generatorRelF(cwd) },
  { name: 'log-parse.mjs', source: LOG_PARSE_SOURCE, dest: (cwd) => { const g = generatorRelF(cwd); return g.slice(0, g.length - INDEX_SCRIPT.length) + 'log-parse.mjs'; } },
  { name: 'gitattributes', source: GITATTRIBUTES_SOURCE, dest: () => `${LOG_DIR}/.gitattributes` },
];
