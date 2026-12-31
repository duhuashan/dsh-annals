// 提示与注入文本 —— core/prompts.js（纯字符串，无依赖）

// ============================================================================
// 提示与注入文本
// ============================================================================

/** 未决定时注入给模型的引导。模型据此问用户一次并调用 annals_init。 */
export const BOOTSTRAP_TEXT = [
  '本工作区还没有启用日志系统。',
  '',
  '请先向用户确认一次，用 ask_user_question：',
  '「要不要在本工作区启用日志系统？它会建 日志\\ 目录、索引生成器和一个独立的 git 仓库，我每次干完活会把事情记进去。」',
  '',
  '用户同意 → 调用 annals_init 工具，参数 enabled=true，它会一次建好全部文件。',
  '用户拒绝 → 调用 annals_init 工具，参数 enabled=false，之后本工作区不再提这件事。',
  '',
  '这条提示由 dsh-annals 插件发出。',
].join('\n');

export const BOOTSTRAP_SUMMARY = '本工作区未启用日志系统，请询问用户一次';

/**
 * 常驻系统提示里的日志规矩：总判据、四类事件、每轮收尾判断与处理结果。
 * 「该不该写」的判据从技能正文挪到这里（每轮都注入，形成持续压力）；技能正文不再重复。
 */
const SECTION_JUDGE_HEAD = [
  '## 日志系统',
  '',
  '本工作区可能启用了日志系统（判据：存在 `日志\\_生成器\\build-index.mjs`）。若已启用：',
  '',
  '**每轮结束前先判断该不该写日志**（不要等提醒）：',
  '- **总判据**：三个月后，只读工作区现状和文档，能恢复出这件事吗？恢复不出来、且它会影响下一个决定，才写。',
  '- **能恢复的不记**：细节已在某份文档里、或工作区现状本身就能看出来的；行数/份数/字节数这类会变的数字不写成结论。**与决定无关的不记**：单次命令的中间产物（`npm install` 进度、临时文件路径）、纯查询的一问一答都不记。',
  '- **四类事件**（默认记「当时」；命中一类才写，不硬套标签）：',
  '  - **发现**：观察到的现象、问题、需求、点子，尚未形成结论（没有「怎么办」、也没有「原以为 X 实际 Y」）；一旦有结论，归避坑或决策，并由后者 `ref` 指向这条发现。',
  '  - **决策**：做了什么决定、选了哪条路/哪个计划、为什么这么做；否掉了什么（含用户改了既定口径：之前怎么定、现在改成什么）。',
  '  - **避坑**：原以为 X、实际是 Y；别这么做；下次还会撞上。',
  '  - **交付**：落盘了什么（成品/文件/目录）、或结构变了（新建/删除/移动目录、顶层文档）；写清落在哪、验收状态（没做/没验证写正文否定面）。',
  '- **默认不记**：四类都不像就不写，不要为了凑类型硬套标签。拿不准就问用户一句；日常小事不问也不写。',
  '- **验收并条**：纯「验证通过 / 实测完成」不单独成条，写进对应交付条的验收状态，并用 `ref` 指向原条。',
  '',
  '**判断结果怎么处理**：',
].join('\n');

const SECTION_WRITE_TOOL = '- 该写 → 调 `annals_write`（`type` 必填，可多选）；没加载过 `annals` 技能就先加载。写法与判据见 `annals` 技能。';
const SECTION_WRITE_HAND = '- 该写 → 手写当天日志文件（v3 条目、`type` 必填），再跑生成器 + `git commit`；写之前先加载 `annals` 技能。';

/**
 * 拼常驻规矩。`writeTool:false` 时把「该写」的路径换成手写，不教模型调不存在的工具。
 * `skipTool:false`（reminder 关闭）时不提 `annals_skip`；`reminder:false` 时也不承诺收尾兜底。
 * @param {{ writeTool?: boolean, skipTool?: boolean, reminder?: boolean }} [options]
 * @returns {string}
 */
export function buildSectionText({ writeTool = true, skipTool = true, reminder = true } = {}) {
  const judgeTail = [
    skipTool
      ? '- 不该写 → 调 `annals_skip` 并给一句理由，本轮收尾不再提醒。'
      : '- 不该写 → 直接不写，用一句话说明「不记：原因是…」。',
    reminder
      ? (skipTool
        ? '- 两样都没做，收尾提醒会兜底；手写时才自己跑生成器 + `git commit`，平常别数编号。'
        : '- 没写日志时，收尾提醒会兜底；手写时才自己跑生成器 + `git commit`，平常别数编号。')
      : '- 手写时才自己跑生成器 + `git commit`，平常别数编号。',
  ].join('\n');
  return [SECTION_JUDGE_HEAD, writeTool ? SECTION_WRITE_TOOL : SECTION_WRITE_HAND, judgeTail].join('\n');
}

export const SECTION_TEXT = buildSectionText();

/**
 * 轮次收尾提醒的固定部分。
 *
 * 动态的变更路径、present 文件和工具次数由 core/reminder-prompt.js 拼入。
 * 公共尾部：先凭已有上下文判断；决定要写时才加载 annals 技能，不要为判断再调查。
 * 注意措辞不能把共享环境的变动说成「本会话改的」。
 */
export const REMINDER_INTRO_TEXT = {
  files: [
    '本轮检测到工作区有文件变化，但还没有写今天的日志。',
    '',
    '线索（只是变化记录，不证明是哪个会话、哪个工具改的）：',
  ].join('\n'),
  present: [
    '本轮你通过 present 交付了文件，但还没有写今天的日志。',
    '',
    '线索：',
  ].join('\n'),
  env: [
    '本轮当前 DSH 实例的运行环境文件有变化，但还没有写今天的日志。',
    '',
    '线索（这些环境文件由当前实例的多个会话共享，不一定是本会话改的）：',
  ].join('\n'),
};

export const REMINDER_TAIL_TEXT = [
  '不要再调用其他工具查证，直接根据你已有的本轮上下文判断该不该写日志：',
  '- 该写：如果没有加载过 `annals` 技能，请加载，然后只调用一次 `annals_write` 写日志（`type` 必填：发现/决策/避坑/交付，可多选）。',
  '- 不该写：不要写日志，用一句话说明「不记：原因是…」。四类都不像、纯查询/中间产物、用户说不用记，都不该记。',
  '',
  '这条提醒由 `dsh-annals` 插件发出，每个轮次最多一次。',
].join('\n');

/**
 * `annals_ignore` 的工具描述。
 *
 * 忽略清单只过滤官方文件变化清单，不是沙箱；描述里不要承诺「以后完全不提醒」。
 * scan 是给模型在不确定目录名字时用的 —— 不要让它凭记忆猜目录名。
 */
export const IGNORE_TOOL_DESCRIPTION = [
  '管理工作区的日志忽略清单（`日志\\annals.json`）：`scan` 列出一级目录统计，`list` 查看清单，`add`/`remove` 增删忽略目录。',
  '忽略只作用于 DSH 官方文件变更清单，清单完整且变化全部落在忽略目录时抵消催写；不是沙箱。',
].join('\n');

/**
 * `annals_write` 的工具描述。
 *
 * 这个工具把写日志的**机械部分**接过去：拼六行骨架、算 [tier=] 档位、追加、
 * 跑 build-index 校验、失败回滚。内容的判断（该不该记、记什么、多细）仍归模型。
 * 默认提交日志目录里的改动：独立日志仓提交仓内全部脏改动（含生成器自修与索引），
 * 挂在主仓里则只提交当天日志与条号水位文件。写入成功即提交，没有关闭开关。
 */
export const WRITE_TOOL_DESCRIPTION = [
  '向当日日志（`日志\\YYYY-MM\\YYYY-MM-DD.md`）追加一条 v3 条目：按水位取号、分配 16 位随机 id、按正文字数定档、运行生成器校验（失败回滚），并提交日志变更。',
].join('\n');

export const DECLINE_ACK_TEXT = [
  '✓ 已记录：本工作区不启用日志系统。',
  '',
  '之后不会再主动提这件事。如果用户以后想启用，调用 annals_init(enabled=true) 即可。',
].join('\n');

/** 工具描述。模型据此决定何时调用。 */
export const INIT_TOOL_DESCRIPTION = [
  '初始化或拒绝本工作区的日志系统：`enabled=true` 建好日志目录、生成器、状态文件与首条日志并提交日志仓；`enabled=false` 只记录拒绝。',
  '仅在用户明确答复后调用。已有日志、词表与状态文件不覆盖；系统资产（生成器、解析器、.gitattributes）按插件版本刷新，旧版先备份到 `日志\\annals-asset-backups\\` 再替换（重复调用幂等）。',
].join('\n');

/**
 * 检索工具的描述。
 *
 * 只写工具做什么、返回什么与硬限制；「何时用、和 grep 的分工、不该用它做什么」
 * 属于跨工具使用策略，放在常驻 systemPrompt section 里，不塞进工具描述。
 */
export const QUERY_TOOL_DESCRIPTION = [
  '在本工作区的 `日志\\` 中检索历史条目，按相关度返回匹配：日期、id、标题、命中片段，以及引用/被引用/取代/被取代关系。',
  '全库打分，标题命中权重最高；全库没有任何查询词命中时才返回空，弱结果会列出并附提示。',
].join('\n');

export const READ_TOOL_DESCRIPTION = [
  '按条目 id 批量读取本工作区 `日志\\` 中的完整条目，返回元数据、标题、正文、子项、代码块，以及引用/被引用/取代/被取代关系；',
  '不存在的 id 会显式标注「不存在（可能已删）」。',
].join('\n');

/** `annals_skip` 的工具描述：本轮判断不写日志时，抑制收尾提醒。 */
export const SKIP_TOOL_DESCRIPTION = [
  '标记本轮已判断不需要写日志，抑制本轮收尾的文件变化、环境变化与自查提醒。',
].join('\n');

/** 各工具的使用策略：注册成 systemPrompt 的 `tool:annals_*` 段，按工具是否启用来渲染。 */
export const ANNALS_TOOL_SECTION_ORDERS = Object.freeze({
  query: 2600,
  read: 2610,
  write: 2620,
  ignore: 2630,
  skip: 2640,
});

export const QUERY_TOOL_SECTION = [
  '动手做以前做过/踩过坑的事、要重新推导一个「应该有结论」的判断、或用户问「以前怎么弄的」时，先用 `annals_query` 按项目名或关键词查。',
  '纯问答、闲聊、一次性小事不查，别每轮都查。日志不是文档库——配置项怎么写、API 什么签名去读文档和源码。',
  '命中后需要完整正文、子项、代码块或关系时，用 `annals_read` 按 id 读。',
].join('\n');

export const READ_TOOL_SECTION = '`annals_query` 命中后（拿到 id），需要看完整正文、子项、代码块，或它引用了谁 / 谁引用了它 / 被谁取代时，用 `annals_read` 读。';

export const WRITE_TOOL_SECTION = [
  '决定本轮要写日志时，调一次 `annals_write`；`type` 必填（四类事件，可多选），四类都不像就不写。',
  '用户说「简单记」按 A 写短、「详细记」按 C 写长；没说就交给工具按字数自动定档，显式传 `tier` 与实测不符会被拒。',
  '它成功后自动提交（独立日志仓提交仓内全部脏改动；主仓只提交当天日志与条号水位文件）。',
].join('\n');

export const IGNORE_TOOL_SECTION = '用户说「忽略某个目录」「以后别再为某个目录催日志」、要恢复某个目录或查看清单时，用 `annals_ignore`；不确定目录名先 `scan`。';

export const SKIP_TOOL_SECTION = '本轮按总判据判断不需要写日志时，调用 `annals_skip` 并给一句理由，本轮收尾不再提醒。';
