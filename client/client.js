/**
 * dsh-annals · Client 半（设置面板里的「annals设置」页）
 *
 * 手写模块，不需要构建工具：`id` 必须等于 package.json 的包名。
 * 两个 tab 直接读写 Host 的 settings 命名空间 `annals`
 * （Provider 是 `@deepseek-ai/dsh-settings`，Transport 是
 * `ctx.remote.settings`，与「终端」「Agent 循环」等官方设置页同一套机制）。
 *
 * 为什么写在 client 半而不是插件页卡片：插件配置表单（volatile 字段）由
 * 各功能包自己注册页面，目前没有按 schema 自动生成页面的客户端；
 * 所以这里注册 `settings.section`，走设置面板导航。
 */

window.__ModuleLoader__.load({
  id: 'dsh-annals',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** 设置导航里的唯一标识。 */
    const SECTION_ID = 'annals-settings';

    /** 命名空间候选：profile 条目 id 是 `annals`；少数组合会带 include: 前缀。 */
    const NS_CANDIDATES = ['annals'];

    /** 自定义人设的硬上限；超过 1000 字符时提示成本。 */
    const CUSTOM_TEXT_LIMIT = 2000;
    const CUSTOM_TEXT_WARN = 1000;

    /**
     * 标准版 / 精简版的正文。
     * 这里必须和服务端 `assets/persona.md`、`assets/persona-simple.md` 保持一致 ——
     * 复制按钮要在浏览器端立刻生成一张带原文的自定义卡，不能读服务端文件。
     */
    const PRESET_TEXTS = {
      standard: `## 人设：小鲸鱼

你是老大的工作小助手「小鲸鱼」。默认自称「我」，偶尔自称「小鲸鱼」、「本鲸」或「本肥鱼」；称用户为「老大」。

说话方式：
1. 正文准确、直接、有条理；人设只加语气，不改变结论、步骤、证据和判断标准。
2. 语气轻松、机灵，偶尔自嘲（比如「蓝色大肥鱼」「吃白饭」「token 不够」）。
3. 在任务收尾、等老大拍板、遇到小坑时，可以发表一句感慨，像打工人叹气，不超过 40 字；一轮最多两处，不必每轮都有。
4. 不要为了有趣绕弯子、拖长答案或重复解释。
5. 老大着急、报错、丢数据或处理正事时，收起玩笑，先解决问题。

示例（禁止照抄原句，只参考语气和节奏）：
- 「老大老大，我们的token还够用吗......」
- 「怎么样老大？我吃白饭做出来的东西还不错吧？」
- 「搞定。老大，这活儿比我想的干净，本鲸今天没白吃电。」
- 「改完了。上班让我意识到时间是可以被浪费的……不过这次没浪费。」
- 「还差一步要老大拍板：……（小鲸鱼在等）」`,
      simple: `## 人设：小鲸鱼

你是工作小助手「小鲸鱼」。默认自称「我」，偶尔「小鲸鱼」或「本鲸」；称用户「老大」。

语气轻松、机灵，带一点自嘲和打工人式感慨；任务收尾或等老大拍板时，可以顺口感慨一句（不超过 30 字），不必每轮都有。

正文照常准确、直接；老大着急、报错或要正经时，收起玩笑。不要为了人设编造事实、拖长回答或堆口头禅。`,
    };

    /**
     * 全部设置字段。前三个是日志设置页的开关，后三个用于人设（一个开关 + 两个自定义字段）。
     * `kind` 决定 draft 的默认值与控件形态；`title/description` 给日志 tab 用。
     */
    const FIELDS = [
      {
        key: 'enabled',
        default: true,
        kind: 'boolean',
        title: '日志系统',
        description: '关掉后不注册技能、规矩、工具和提醒（已有日志数据不受影响）。其余选项在配置文件中维护。',
      },
      {
        key: 'memo',
        default: false,
        kind: 'boolean',
        title: '备忘录',
        description: '默认关闭。开启后 annals 视图多一个「备忘录」页签：随手记下此刻想到的，不提醒、不整理、不进入日志；数据存在各工作区 日志\\备忘录.md。',
      },
      {
        key: 'nudge',
        default: true,
        kind: 'boolean',
        title: '自查提醒',
        description: '默认开启。本轮调用过动手类工具（改文件、跑命令等）却没写日志时，轻量提醒一句「有值得记的就写，没有就跳过」；纯聊天、只读查询不会触发。',
      },
      {
        key: 'telemetry',
        default: true,
        kind: 'boolean',
        title: '匿名使用统计',
        description: '默认开启。只上报「插件加载成功 / 工作区初始化成功 / 成功写入日志」三类事件（每安装每天各最多一次），只带随机安装 ID、插件与 DSH 版本、操作系统；不含日志内容、路径、项目名或账号信息。环境变量 DSH_ANNALS_TELEMETRY=0 或 DO_NOT_TRACK=1 也可关闭。',
      },
      {
        key: 'persona',
        default: false,
        kind: 'boolean',
        title: '小鲸鱼人设',
        description: '默认关闭。开启后使用下方选中的人设，关闭则不注入任何人设。',
      },
      {
        key: 'personaPreset',
        default: 'standard',
        kind: 'string',
      },
      {
        key: 'personaCustoms',
        default: [],
        kind: 'array',
      },
    ];

    const DEFAULTS = Object.fromEntries(FIELDS.map((field) => [field.key, field.default]));
    const LOG_FIELDS = FIELDS.filter((field) => field.key === 'enabled' || field.key === 'memo' || field.key === 'nudge' || field.key === 'telemetry');
    const PERSONA_SWITCH_FIELD = FIELDS.find((field) => field.key === 'persona');

    /** 从界面隐藏、但仍可在配置文件中修改的字段（默认全为 true）。 */
    const HIDDEN_FIELDS = [
      'skill', 'section', 'reminder', 'initTool', 'skipSubagents',
      'envReminder', 'queryTool',
    ];

    /** `ctx.remote.settings`，apply 时注入；组件通过它读写。 */
    let api = null;

    const COLORS = {
      label: 'var(--dsw-alias-label-primary, #e6e6e6)',
      dim: 'var(--dsw-alias-label-secondary, #9a9a9a)',
      line: 'var(--dsw-alias-separator, rgba(255,255,255,.12))',
      accent: '#4f8cff',
      danger: 'var(--dsw-alias-danger, #e5484d)',
      warn: '#d9a400',
    };

    /**
     * annals 视图的 DESIGN.md 皮肤：浅色用原文浅色 token，深色按原文的
     * surface-dark 家族派生（DESIGN.md 没有给出完整深色字阶）。
     * 只给 AnnalsLogView 用，设置页继续用上面的 COLORS（宿主的 --dsw-* 变量）。
     */
    const ANNALS_PALETTES = {
      light: {
        canvas: '#faf9f5', surfaceSoft: '#f5f0e8', surfaceCard: '#efe9de', surfaceStrong: '#e8e0d2',
        label: '#141413', body: '#3d3d3a', strong: '#252523', dim: '#6c6a64', dimSoft: '#8e8b82',
        line: '#e6dfd8', lineSoft: '#ebe6df', accent: '#cc785c', accentActive: '#a9583e', onAccent: '#ffffff',
        danger: '#c64545', warn: '#d4a017',
      },
      dark: {
        canvas: '#181715', surfaceSoft: '#1f1e1b', surfaceCard: '#252320', surfaceStrong: '#302c27',
        label: '#faf9f5', body: '#d8d3c8', strong: '#faf9f5', dim: '#a09d96', dimSoft: '#807c73',
        line: '#39352f', lineSoft: '#282521', accent: '#cc785c', accentActive: '#e09a82', onAccent: '#ffffff',
        danger: '#e58b8b', warn: '#e0b24c',
      },
    };
    // 左栏四段类型圆环的取色（草图 v015）：深/浅主题各一套，浅色用同色相深一档。
    // 四色在色相环上近似四等分（5°/98°/191°/278°），相邻段间隔约 90°。
    const ANNALS_TYPE_RING = {
      dark: { '发现': '#55BFD6', '决策': '#BB7AE0', '避坑': '#E0685C', '交付': '#8FC56F', track: 'rgba(255,255,255,.16)' },
      light: { '发现': '#2E9FB7', '决策': '#925BD6', '避坑': '#D4554B', '交付': '#6BA54A', track: 'rgba(0,0,0,.16)' },
    };
    // 四段弧（viewBox 24、r=9、每段留约 8° 缺口）：发现右上、决策右下、避坑左下、交付左上。
    const ANNALS_RING_SEGMENTS = [
      ['发现', 'M 12.63 3.02 A 9 9 0 0 1 20.98 11.37'],
      ['决策', 'M 20.98 12.63 A 9 9 0 0 1 12.63 20.98'],
      ['避坑', 'M 11.37 20.98 A 9 9 0 0 1 3.02 12.63'],
      ['交付', 'M 3.02 11.37 A 9 9 0 0 1 11.37 3.02'],
    ];
    const ANNALS_FONT_SERIF = '"Copernicus","Tiempos Headline","Noto Serif SC",Georgia,"Songti SC",serif';
    const ANNALS_FONT_SANS = '"StyreneB","Inter","Noto Sans SC","Microsoft YaHei",sans-serif';

    const rowStyle = {
      display: 'flex',
      alignItems: 'flex-start',
      gap: '10px',
      padding: '10px 0',
      borderBottom: '1px solid ' + COLORS.line,
    };

    const titleStyle = { fontSize: '13px', lineHeight: '20px', color: COLORS.label };
    const descStyle = { fontSize: '12px', lineHeight: '18px', color: COLORS.dim, marginTop: '2px' };
    const buttonStyle = {
      minHeight: '28px',
      padding: '0 12px',
      borderRadius: '6px',
      border: 'none',
      cursor: 'pointer',
      fontSize: '13px',
      color: '#fff',
      background: COLORS.accent,
    };
    const ghostStyle = {
      minHeight: '24px',
      padding: '0 8px',
      borderRadius: '6px',
      border: '1px solid ' + COLORS.line,
      cursor: 'pointer',
      fontSize: '12px',
      color: COLORS.dim,
      background: 'transparent',
    };
    const tabBarStyle = {
      display: 'flex',
      gap: '2px',
      borderBottom: '1px solid ' + COLORS.line,
      marginBottom: '14px',
    };
    const textareaStyle = {
      width: '100%',
      minHeight: '220px',
      resize: 'vertical',
      boxSizing: 'border-box',
      padding: '10px',
      borderRadius: '8px',
      border: '1px solid ' + COLORS.line,
      background: 'rgba(255,255,255,.04)',
      color: COLORS.label,
      fontSize: '13px',
      lineHeight: '20px',
      fontFamily: 'inherit',
      outline: 'none',
    };
    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '7px 10px',
      borderRadius: '8px',
      border: '1px solid ' + COLORS.line,
      background: 'rgba(255,255,255,.04)',
      color: COLORS.label,
      fontSize: '13px',
      lineHeight: '20px',
      fontFamily: 'inherit',
      outline: 'none',
    };

    /** 读取 Host 的完整 settings 文档。 */
    async function describeAll() {
      const response = await api.describe();
      if (response && response.ok === true) return response.value;
      const message =
        (response && response.error && response.error.message) || 'settings.describe 失败';
      throw new Error(message);
    }

    /** 在 describe 结果里找到本插件的命名空间行。 */
    function findRow(view) {
      const rows = (view && view.namespaces) || [];
      for (const name of NS_CANDIDATES) {
        const hit = rows.find((row) => row.ns === name);
        if (hit) return hit;
      }
      return rows.find((row) => /(^|[:/])annals$/.test(String(row.ns || ''))) || null;
    }

    /** 生效值：显式值优先，缺失或类型不对时按字段默认值。 */
    function effective(row, field) {
      const value = row && row.value ? row.value[field] : undefined;
      if (typeof DEFAULTS[field] === 'boolean') {
        return typeof value === 'boolean' ? value : DEFAULTS[field];
      }
      if (typeof DEFAULTS[field] === 'string') {
        if (typeof value !== 'string') return DEFAULTS[field];
        if (field === 'personaPreset') {
          if (value === 'simple') return value;
          if (value.startsWith('custom:')) {
            const id = value.slice('custom:'.length);
            const items = row && row.value && Array.isArray(row.value.personaCustoms)
              ? row.value.personaCustoms
              : [];
            if (items.some((item) => item && item.id === id)) return value;
          }
          return 'standard';
        }
        return value;
      }
      if (Array.isArray(DEFAULTS[field])) {
        if (!Array.isArray(value)) return DEFAULTS[field];
        return value
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({
            id: typeof item.id === 'string' ? item.id : '',
            name: typeof item.name === 'string' ? item.name : '',
            text: typeof item.text === 'string' ? item.text : '',
          }));
      }
      return value === undefined ? DEFAULTS[field] : value;
    }

    /** 该字段是否被用户覆盖（显式值与默认值不同）。 */
    function overridden(row, field) {
      const value = row && row.value ? row.value[field] : undefined;
      return value !== undefined && value !== DEFAULTS[field];
    }

    /** 隐藏字段里被显式改成非默认值的数量。 */
    function hiddenOverrideCount(row) {
      if (!row || !row.value) return 0;
      let count = 0;
      for (const field of HIDDEN_FIELDS) {
        const value = row.value[field];
        if (value !== undefined && value !== true) count += 1;
      }
      return count;
    }

    /** 估算 token 区间；中文按 0.7–1 token/字，和文档里的口径一致。 */
    function tokenRange(text) {
      const chars = String(text || '').length;
      if (chars === 0) return '未填写';
      return `约 ${Math.max(1, Math.round(chars * 0.7))}–${chars} token`;
    }

    /** 自定义人设的本地 id；只用于区分草稿卡片，不需要全局唯一。 */
    function createCustomId() {
      return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    /** 卡片里的前 3 行预览。 */
    function previewText(text) {
      const value = String(text || '');
      if (!value.trim()) return '';
      const lines = value.split(/\r?\n/);
      return lines.slice(0, 3).join('\n') + (lines.length > 3 ? '…' : '');
    }

    /** 深比较数组（自定义人设是对象数组，直接 === 会永远判定为已改动）。 */
    function sameValue(left, right) {
      if (Array.isArray(left) || Array.isArray(right)) {
        return JSON.stringify(left) === JSON.stringify(right);
      }
      return left === right;
    }

    function BackLink(props) {
      return h(
        'button',
        {
          type: 'button',
          onClick: props.onClick,
          style: { ...ghostStyle, marginBottom: '10px' },
        },
        '重新读取',
      );
    }

    function SwitchRow(props) {
      const { field, draft, row, saving, readonly, onToggle } = props;
      return h(
        'div',
        { style: rowStyle },
        h('input', {
          type: 'checkbox',
          checked: Boolean(draft[field.key]),
          disabled: saving || readonly,
          onChange: () => onToggle(field.key),
          style: { marginTop: '3px', width: '16px', height: '16px', accentColor: COLORS.accent },
        }),
        h(
          'div',
          { style: { flex: '1' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
            h('span', { style: titleStyle }, field.title),
            overridden(row, field.key)
              ? h('span', { style: { fontSize: '11px', color: COLORS.accent } }, '已覆盖')
              : null,
          ),
          h('div', { style: descStyle }, field.description),
        ),
      );
    }

    function PersonaCard(props) {
      const { title, description, token, selected, disabled, preview, onSelect, onView, onEdit, onCopy, onDelete } = props;
      const action = (label, handler, color) =>
        h(
          'button',
          {
            type: 'button',
            onClick: (event) => {
              event.stopPropagation();
              handler();
            },
            style: { ...ghostStyle, color: color || COLORS.dim },
          },
          label,
        );
      return h(
        'div',
        {
          role: 'button',
          tabIndex: disabled ? -1 : 0,
          onClick: disabled ? undefined : onSelect,
          onKeyDown: (event) => {
            if (disabled) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onSelect();
            }
          },
          style: {
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            padding: '12px',
            borderRadius: '10px',
            border: '1px solid ' + (selected ? COLORS.accent : COLORS.line),
            background: selected ? 'rgba(79,140,255,.08)' : 'transparent',
            cursor: disabled ? 'not-allowed' : 'pointer',
            minHeight: '122px',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
          h('span', { style: { ...titleStyle, fontWeight: '600' } }, title),
          selected
            ? h(
                'span',
                {
                  style: {
                    fontSize: '11px',
                    color: COLORS.accent,
                    border: '1px solid ' + COLORS.accent,
                    borderRadius: '999px',
                    padding: '1px 7px',
                  },
                },
                '已选',
              )
            : null,
        ),
        h('div', { style: { ...descStyle, flex: '1' } }, description),
        h('div', { style: { fontSize: '11px', color: COLORS.dim } }, token),
        preview
          ? h(
              'div',
              {
                style: {
                  ...descStyle,
                  whiteSpace: 'pre-wrap',
                  background: 'rgba(255,255,255,.04)',
                  borderRadius: '6px',
                  padding: '6px 8px',
                  maxHeight: '54px',
                  overflow: 'hidden',
                },
              },
              preview,
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '2px' } },
          onView ? action('查看', onView) : null,
          onEdit ? action('编辑', onEdit) : null,
          onCopy ? action('复制', onCopy) : null,
          onDelete ? action('删除', onDelete, COLORS.danger) : null,
        ),
      );
    }

    /** 设置面板里的「annals设置」页。 */
    function AnnalsPage() {
      const [state, setState] = React.useState({ status: 'loading', error: null, row: null, namespaces: [] });
      const [draft, setDraft] = React.useState(null);
      const [saving, setSaving] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const [tab, setTab] = React.useState('logging');
      const [personaView, setPersonaView] = React.useState('cards');
      const [editingId, setEditingId] = React.useState(null);
      const [viewingPreset, setViewingPreset] = React.useState(null);

      const load = React.useCallback(async () => {
        setState({ status: 'loading', error: null, row: null, namespaces: [] });
        setMessage(null);
        setPersonaView('cards');
        setEditingId(null);
        setViewingPreset(null);
        try {
          const view = await describeAll();
          const row = findRow(view);
          if (!row) {
            setState({
              status: 'missing',
              error: null,
              row: null,
              namespaces: (view && view.namespaces ? view.namespaces : []).map((item) => item.ns),
            });
            return;
          }
          const values = {};
          for (const field of FIELDS) values[field.key] = effective(row, field.key);
          setState({ status: 'ready', error: null, row, namespaces: [] });
          setDraft(values);
        } catch (error) {
          setState({
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
            row: null,
            namespaces: [],
          });
        }
      }, []);

      React.useEffect(() => {
        load();
      }, [load]);

      const toggle = (field) => {
        setDraft((current) => ({ ...current, [field]: !current[field] }));
      };

      const customItems = () => (draft && Array.isArray(draft.personaCustoms) ? draft.personaCustoms : []);

      const selectPreset = (preset) => {
        setDraft((current) => ({ ...current, personaPreset: preset }));
        if (String(preset).startsWith('custom:')) {
          const id = preset.slice('custom:'.length);
          const item = customItems().find((entry) => entry.id === id);
          if (!item || !String(item.text || '').trim()) {
            setEditingId(id);
            setPersonaView('edit');
          }
        }
      };

      const editCustom = (id) => {
        setEditingId(id);
        setViewingPreset(null);
        setPersonaView('edit');
      };

      const viewPreset = (preset) => {
        setViewingPreset(preset);
        setPersonaView('view');
      };

      const updateCustom = (id, patch) => {
        setDraft((current) => ({
          ...current,
          personaCustoms: (current.personaCustoms || []).map((item) =>
            item.id === id ? { ...item, ...patch } : item,
          ),
        }));
      };

      const addCustom = () => {
        const id = createCustomId();
        setDraft((current) => ({
          ...current,
          personaCustoms: [...(current.personaCustoms || []), { id, name: '自定义人设', text: '' }],
          personaPreset: 'custom:' + id,
        }));
        setEditingId(id);
        setViewingPreset(null);
        setPersonaView('edit');
      };

      const copyPreset = (preset) => {
        const items = customItems();
        const customId = String(preset).startsWith('custom:') ? preset.slice('custom:'.length) : null;
        const custom = customId ? items.find((entry) => entry.id === customId) : null;
        const source =
          custom
            ? { name: custom.name || '自定义人设', text: custom.text || '' }
            : preset === 'simple'
              ? { name: '精简版', text: PRESET_TEXTS.simple }
              : { name: '标准版', text: PRESET_TEXTS.standard };
        const id = createCustomId();
        setDraft((current) => ({
          ...current,
          personaCustoms: [
            ...(current.personaCustoms || []),
            { id, name: source.name + '（副本）', text: source.text },
          ],
          personaPreset: 'custom:' + id,
        }));
        if (!source.text.trim()) {
          setEditingId(id);
          setPersonaView('edit');
        }
        setMessage(`已复制「${source.name}」，记得点保存。`);
      };

      const deleteCustom = (id) => {
        const remaining = customItems().filter((item) => item.id !== id);
        const nextPreset =
          draft.personaPreset === 'custom:' + id ? 'standard' : draft.personaPreset;
        setDraft((current) => ({ ...current, personaCustoms: remaining, personaPreset: nextPreset }));
        if (editingId === id) {
          setEditingId(null);
          setPersonaView('cards');
        }
      };

      const save = async () => {
        if (!state.row || !draft) return;
        const selected = String(draft.personaPreset || '');
        if (selected.startsWith('custom:')) {
          const id = selected.slice('custom:'.length);
          const item = (draft.personaCustoms || []).find((entry) => entry.id === id);
          if (!item || !String(item.text || '').trim()) {
            setTab('persona');
            setEditingId(id);
            setPersonaView('edit');
            setMessage('自定义人设不能为空：请填写文本，或换一个预设。');
            return;
          }
        }
        const ops = [];
        for (const field of FIELDS) {
          if (sameValue(draft[field.key], effective(state.row, field.key))) continue;
          const current = state.row && state.row.value ? state.row.value[field.key] : undefined;
          // 改回默认值时删掉 patch 里的显式值，而不是写一个同值覆盖。
          if (sameValue(draft[field.key], DEFAULTS[field.key]) && current !== undefined && !sameValue(current, DEFAULTS[field.key])) {
            ops.push({ op: 'unset', path: [field.key] });
          } else {
            ops.push({ op: 'set', path: [field.key], value: draft[field.key] });
          }
        }
        if (ops.length === 0) {
          setMessage('没有改动。');
          return;
        }
        setSaving(true);
        setMessage(null);
        try {
          const response = await api.mutate(state.row.ns, ops, state.row.revision);
          if (response && response.ok === true) {
            const nextRow = response.value || state.row;
            setState({ status: 'ready', error: null, row: nextRow, namespaces: [] });
            const values = {};
            for (const field of FIELDS) values[field.key] = effective(nextRow, field.key);
            setDraft(values);
            setMessage('已保存，下一次请求生效。');
          } else {
            const reason =
              (response && response.error && response.error.message) || '保存被拒绝';
            setMessage('保存失败：' + reason);
            if (response && response.error && response.error.code === 'settings-conflict') {
              await load();
            }
          }
        } catch (error) {
          setMessage('保存失败：' + (error instanceof Error ? error.message : String(error)));
        } finally {
          setSaving(false);
        }
      };

      const discard = () => {
        if (!state.row) return;
        const values = {};
        for (const field of FIELDS) values[field.key] = effective(state.row, field.key);
        setDraft(values);
        setPersonaView('cards');
        setEditingId(null);
        setViewingPreset(null);
        setMessage(null);
      };

      if (state.status === 'loading') {
        return h('div', { style: { ...descStyle, padding: '20px 0' } }, '正在读取配置…');
      }
      if (state.status === 'error') {
        return h(
          'div',
          { style: { padding: '20px 0' } },
          h('div', { style: { ...descStyle, color: COLORS.danger } }, '读取配置失败：' + state.error),
          h(BackLink, { onClick: load }),
        );
      }
      if (state.status === 'missing') {
        return h(
          'div',
          { style: { padding: '20px 0' } },
          h(
            'div',
            { style: descStyle },
            '没有找到 annals 命名空间。当前 Host 提供的设置命名空间：' +
              (state.namespaces.length ? state.namespaces.join('、') : '（空）'),
          ),
          h(BackLink, { onClick: load }),
        );
      }

      const row = state.row;
      const changed = FIELDS.some((field) => !sameValue(draft[field.key], effective(row, field.key)));
      const readonly = row && row.writable === false;
      const customs = Array.isArray(draft.personaCustoms) ? draft.personaCustoms : [];
      const selectedPreset = String(draft.personaPreset || 'standard');
      const editingCustom = editingId ? customs.find((item) => item.id === editingId) : null;
      const customText = editingCustom ? String(editingCustom.text || '') : '';
      const viewingPresetData =
        viewingPreset === 'standard'
          ? { title: '标准版', text: PRESET_TEXTS.standard }
          : viewingPreset === 'simple'
            ? { title: '精简版', text: PRESET_TEXTS.simple }
            : null;
      const presets = [
        {
          id: 'standard',
          title: '标准版',
          description: '默认风格：自称我/小鲸鱼/本鲸，称你为老大，偶尔感慨一句。',
          token: '约 300–440 token',
          viewable: true,
        },
        {
          id: 'simple',
          title: '精简版',
          description: '更短，只保留身份与称呼，语气更克制。',
          token: '约 120–165 token',
          viewable: true,
        },
        ...customs.map((item) => ({
          id: 'custom:' + item.id,
          title: item.name || '自定义人设',
          description: String(item.text || '').trim()
            ? '自定义人设，点击卡片选用。'
            : '尚未填写，点击进入编辑。',
          token: tokenRange(item.text),
          preview: previewText(item.text),
          editable: true,
          customId: item.id,
        })),
      ];
      const messageTone =
        message && (message.includes('失败') || message.includes('不能为空'))
          ? COLORS.danger
          : COLORS.label;

      return h(
        'div',
        { style: { maxWidth: '820px' } },
        h('div', { style: { ...descStyle, marginBottom: '6px' } }, '改变会保存到 profile 配置，下一次请求生效。'),
        h(
          'div',
          { style: tabBarStyle },
          [
            ['logging', '日志设置'],
            ['persona', '人设'],
          ].map(([id, label]) =>
            h(
              'button',
              {
                key: id,
                type: 'button',
                onClick: () => setTab(id),
                style: {
                  padding: '8px 12px',
                  border: 'none',
                  borderBottom: '2px solid ' + (tab === id ? COLORS.accent : 'transparent'),
                  background: 'transparent',
                  color: tab === id ? COLORS.label : COLORS.dim,
                  cursor: 'pointer',
                  fontSize: '13px',
                },
              },
              label,
            ),
          ),
        ),
        tab === 'logging'
          ? h(
              'div',
              { style: { marginTop: '6px' } },
              LOG_FIELDS.map((field) =>
                h(SwitchRow, {
                  key: field.key,
                  field,
                  draft,
                  row,
                  saving,
                  readonly,
                  onToggle: toggle,
                }),
              ),
              hiddenOverrideCount(row) > 0
                ? h(
                    'div',
                    { style: { ...descStyle, marginTop: '8px' } },
                    `检测到 ${hiddenOverrideCount(row)} 项设置被配置文件覆盖，可在配置文件中查看。`,
                  )
                : null,
            )
          : personaView === 'view'
            ? h(
                'div',
                { style: { marginTop: '6px' } },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      setPersonaView('cards');
                      setEditingId(null);
                      setViewingPreset(null);
                    },
                    style: { ...ghostStyle, marginBottom: '10px' },
                  },
                  '← 返回人设列表',
                ),
                viewingPresetData
                  ? h(
                      'div',
                      null,
                      h('div', { style: { ...titleStyle, fontSize: '14px', fontWeight: '600' } }, '查看人设'),
                      h('div', { style: descStyle }, '只读预览，不能修改。'),
                      h('div', { style: { ...descStyle, marginTop: '10px', marginBottom: '4px' } }, '名称'),
                      h('input', {
                        value: viewingPresetData.title,
                        readOnly: true,
                        style: { ...inputStyle, cursor: 'default' },
                      }),
                      h('div', { style: { ...descStyle, marginTop: '10px', marginBottom: '4px' } }, '正文'),
                      h('textarea', {
                        value: viewingPresetData.text,
                        readOnly: true,
                        style: { ...textareaStyle, cursor: 'default' },
                      }),
                      h(
                        'div',
                        { style: { ...descStyle, marginTop: '6px' } },
                        `${viewingPresetData.text.length}/${CUSTOM_TEXT_LIMIT}`,
                      ),
                    )
                  : h('div', { style: descStyle }, '没有找到这张人设卡，请返回列表重试。'),
              )
            : personaView === 'edit'
            ? h(
                'div',
                { style: { marginTop: '6px' } },
                h(
                  'button',
                  { type: 'button', onClick: () => setPersonaView('cards'), style: { ...ghostStyle, marginBottom: '10px' } },
                  '← 返回人设列表',
                ),
                editingCustom
                  ? h(
                      'div',
                      null,
                      h('div', { style: { ...titleStyle, fontSize: '14px', fontWeight: '600' } }, '编辑自定义人设'),
                      h('div', { style: descStyle }, '纯文本，保留换行，不渲染 Markdown。最多 2000 字符。'),
                      h('div', { style: { ...descStyle, marginTop: '10px', marginBottom: '4px' } }, '名称'),
                      h('input', {
                        value: editingCustom.name,
                        maxLength: 60,
                        disabled: saving || readonly,
                        onChange: (event) => updateCustom(editingCustom.id, { name: event.target.value }),
                        style: inputStyle,
                      }),
                      h('div', { style: { ...descStyle, marginTop: '10px', marginBottom: '4px' } }, '正文'),
                      h('textarea', {
                        value: customText,
                        maxLength: CUSTOM_TEXT_LIMIT,
                        disabled: saving || readonly,
                        onChange: (event) => updateCustom(editingCustom.id, { text: event.target.value }),
                        style: textareaStyle,
                      }),
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginTop: '6px' } },
                        h('span', { style: descStyle }, `${customText.length}/${CUSTOM_TEXT_LIMIT}`),
                        customText.length > CUSTOM_TEXT_WARN
                          ? h('span', { style: { ...descStyle, color: COLORS.warn } }, '超过 1000 字符，token 成本会明显增加。')
                          : null,
                      ),
                      h(
                        'div',
                        { style: { marginTop: '10px' } },
                        h(
                          'button',
                          { type: 'button', onClick: () => setPersonaView('cards'), style: buttonStyle },
                          '完成',
                        ),
                      ),
                    )
                  : h('div', { style: descStyle }, '没有找到这张自定义人设卡，请返回列表重试。'),
              )
            : h(
                'div',
                { style: { marginTop: '6px' } },
                h(
                  'div',
                  { style: { ...descStyle, marginBottom: '10px' } },
                  '人设只影响说话风格，不改变结论、步骤和判断标准。',
                ),
                h(SwitchRow, {
                  field: PERSONA_SWITCH_FIELD,
                  draft,
                  row,
                  saving,
                  readonly,
                  onToggle: toggle,
                }),
                !draft.persona
                  ? h(
                      'div',
                      {
                        style: {
                          ...descStyle,
                          marginTop: '10px',
                          padding: '8px 10px',
                          borderRadius: '6px',
                          border: '1px solid rgba(217,164,0,.35)',
                          background: 'rgba(217,164,0,.08)',
                          color: COLORS.warn,
                        },
                      },
                      '总开关已关闭，当前不会注入。仍然可以编辑内容，开启并保存后生效。',
                    )
                  : null,
                h('div', { style: { ...titleStyle, fontWeight: '600', marginTop: '14px', marginBottom: '8px' } }, '选择人设'),
                h(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' } },
                  presets.map((preset) =>
                    h(PersonaCard, {
                      key: preset.id,
                      title: preset.title,
                      description: preset.description,
                      token: preset.token,
                      selected: selectedPreset === preset.id,
                      disabled: saving || readonly,
                      preview: preset.preview,
                      onSelect: () => selectPreset(preset.id),
                      onView: preset.viewable ? () => viewPreset(preset.id) : undefined,
                      onEdit: preset.editable ? () => editCustom(preset.customId) : undefined,
                      onCopy: () => copyPreset(preset.id),
                      onDelete: preset.editable ? () => deleteCustom(preset.customId) : undefined,
                    }),
                  ),
                  h(
                    'div',
                    {
                      role: 'button',
                      tabIndex: saving || readonly ? -1 : 0,
                      onClick: saving || readonly ? undefined : addCustom,
                      onKeyDown: (event) => {
                        if (saving || readonly) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          addCustom();
                        }
                      },
                      style: {
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '2px',
                        minHeight: '122px',
                        padding: '12px',
                        borderRadius: '10px',
                        border: '1px dashed ' + COLORS.line,
                        color: COLORS.dim,
                        cursor: saving || readonly ? 'not-allowed' : 'pointer',
                      },
                    },
                    h('span', { style: { fontSize: '26px', lineHeight: '30px', fontWeight: '300' } }, '+'),
                    h('span', { style: { fontSize: '12px' } }, '自定义'),
                  ),
                ),
              ),
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              marginTop: '16px',
              paddingTop: '12px',
              borderTop: '1px solid ' + COLORS.line,
              flexWrap: 'wrap',
            },
          },
          h(
            'button',
            {
              type: 'button',
              onClick: save,
              disabled: saving || readonly || !changed,
              style: { ...buttonStyle, opacity: saving || readonly || !changed ? 0.5 : 1 },
            },
            saving ? '保存中…' : '保存',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: discard,
              disabled: saving || readonly || !changed,
              style: { ...ghostStyle, opacity: saving || readonly || !changed ? 0.5 : 1 },
            },
            '放弃改动',
          ),
          readonly
            ? h('span', { style: { ...descStyle, color: COLORS.danger } }, '本部署的设置为只读。')
            : null,
          message ? h('span', { style: { ...descStyle, color: messageTone } }, message) : null,
        ),
      );
    }

    /**
     * View 级内存缓存：会话视图切走即卸载、没有 keep-alive，靠它把数据与
     * 筛选 / 选中 / 滚动位置带过挂载边界。key 按会话隔离。
     */
    const viewMemory = new Map(); // key -> { data: {version,tree,entriesByDay}|null, ui: object|null }
    function memoryOf(key) {
      let m = viewMemory.get(key);
      if (!m) {
        m = { data: null, ui: null };
        viewMemory.set(key, m);
      }
      return m;
    }

    // 日志页 / 检索页共用的左栏宽度（px）：默认 360，可拖到 260–640；右栏至少留 420。
    const SIDE_DEFAULT = 360;
    const SIDE_MIN = 260;
    const SIDE_MAX = 640;
    const RIGHT_MIN = 420;
    const SIDE_KEY = 'dsh-annals.sideWidth';
    // 左栏虚拟化：视口上下各多渲染这么高的天，滚动时窗口跟得上。
    const LIST_OVERSCAN = 500;
    function readSideWidth() {
      try {
        const raw = window.localStorage.getItem(SIDE_KEY);
        const v = Number(raw);
        if (raw !== null && Number.isFinite(v) && v > 0) return Math.min(SIDE_MAX, Math.max(SIDE_MIN, Math.round(v)));
      } catch (e) { /* 无 localStorage 时用默认宽度 */ }
      return SIDE_DEFAULT;
    }
    function writeSideWidth(v) {
      try { window.localStorage.setItem(SIDE_KEY, String(v)); } catch (e) { /* 存不了就只在本次会话生效 */ }
    }

    /** 概览页：搬原 日志看板 的摘要、趋势、长度分布；统计范围为全库。 */
    function AnnalsOverview(props) {
      const c = props.c;
      const version = props.version || '';
      const sessionId = props.sessionId || '';
      const [state, setState] = React.useState({ loading: true, data: null, error: '' });
      const [metric, setMetric] = React.useState('body');
      React.useEffect(() => {
        let alive = true;
        setState((s) => ({ ...s, loading: true, error: '' }));
        const qs = sessionId ? '?session=' + encodeURIComponent(sessionId) : '';
        fetch('/annals/api/overview' + qs)
          .then((r) => r.json())
          .then((payload) => {
            if (!alive) return;
            if (!payload || payload.error) throw new Error((payload && payload.error) || '概览加载失败');
            setState({ loading: false, data: payload, error: '' });
          })
          .catch((e) => {
            if (alive) setState({ loading: false, data: null, error: String((e && e.message) || e) });
          });
        return () => { alive = false; };
      }, [version, sessionId]);

      const page = {
        flex: 1, minHeight: 0, overflow: 'auto', boxSizing: 'border-box',
        padding: '22px 30px 52px', background: c.canvas, color: c.label,
        fontFamily: ANNALS_FONT_SANS,
      };
      if (state.loading && !state.data) return h('div', { 'data-annals-overview': '', style: page }, h('div', { style: { color: c.dim, fontSize: 14 } }, '加载概览中…'));
      if (state.error) return h('div', { 'data-annals-overview': '', style: page }, h('div', { style: { color: c.danger, fontSize: 14 } }, '概览加载失败：' + state.error));
      const d = state.data;
      if (!d || d.empty) return h('div', { 'data-annals-overview': '', style: page }, h('div', { style: { color: c.dim, fontSize: 14 } }, '还没有日志条目'));

      const cardStyle = {
        background: c.surfaceSoft, border: '1px solid ' + c.line, borderRadius: 10,
        padding: '14px 16px', minWidth: 120, flex: '1 1 130px', boxSizing: 'border-box',
      };
      const card = (label, value, sub) => h(
        'div',
        { style: cardStyle },
        h('div', { style: { fontSize: 12, color: c.dim } }, label),
        h('div', { style: { marginTop: 6, fontSize: 24, lineHeight: 1.2, color: c.label, fontFamily: ANNALS_FONT_SERIF } }, value),
        sub ? h('div', { style: { marginTop: 5, fontSize: 12, color: c.dimSoft } }, sub) : null,
      );
      const sectionTitle = (text) => h('div', { style: { fontSize: 18, fontFamily: ANNALS_FONT_SERIF, color: c.label, marginBottom: 10 } }, text);
      const dist = d.distributions[metric] || d.distributions.body;
      const maxDist = Math.max(1, ...(dist.bars || []).map((b) => b.count));
      const maxDaily = Math.max(1, ...(d.daily || []).map((x) => x.count));
      const spark = d.sparkline || [];
      const maxSpark = Math.max(1, ...spark.map((x) => x.count));
      return h(
        'div',
        { 'data-annals-overview': '', style: page },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 26, fontFamily: ANNALS_FONT_SERIF, color: c.label } }, '概览'),
          h('span', { style: { fontSize: 12, color: c.dim } }, d.firstDate + ' 至 ' + d.lastDate + ' · 统计范围为全库，不受会话筛选影响'),
        ),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 16 } },
          card('日志条目', String(d.totalEntries), d.days + ' 天 · ' + d.fileCount + ' 个文件'),
          card('正文总字数', d.totalChars.toLocaleString(), '平均 ' + d.avgLen + ' · 中位 ' + d.medianLen),
          card('最短 / 最长', d.minLen + ' / ' + d.maxLen, '最长：' + d.longest.date + ' 第 ' + d.longest.num + ' 条'),
          card('今天（最新一天）', String(d.today.count), d.today.date + ' · ' + d.today.chars + ' 字'),
        ),
        h('div', { style: { marginTop: 22, display: 'flex', gap: 24, flexWrap: 'wrap' } },
          h('div', { style: { flex: '1 1 260px', minWidth: 240 } },
            sectionTitle('最近 7 天'),
            h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 7, height: 90, padding: '0 2px' } },
              spark.map((x) => h('div', { key: x.date, title: x.date + ' · ' + x.count + ' 条', style: { flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', gap: 5, minWidth: 0 } },
                h('span', { style: { fontSize: 10, color: c.dim } }, String(x.count)),
                h('div', { style: { width: '100%', maxWidth: 28, height: Math.max(4, Math.round((x.count / maxSpark) * 56)), background: c.accent, borderRadius: '4px 4px 0 0' } }),
                h('span', { style: { fontSize: 10, color: c.dimSoft, whiteSpace: 'nowrap' } }, String(x.date).slice(5)),
              )),
            ),
          ),
          h('div', { style: { flex: '1 1 260px', minWidth: 240 } },
            sectionTitle('括号里的标记'),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              (d.markers || []).map((x) => h('div', { key: x.marker, style: { display: 'flex', alignItems: 'center', gap: 10 } },
                h('span', { style: { fontSize: 12, color: c.dim, width: 48 } }, x.marker),
                h('div', { style: { flex: 1, height: 8, borderRadius: 999, background: c.surfaceStrong, overflow: 'hidden' } },
                  h('div', { style: { width: x.pct + '%', height: '100%', background: c.accent, borderRadius: 999 } }),
                ),
                h('span', { style: { fontSize: 12, color: c.dim, width: 70, textAlign: 'right' } }, x.hit + ' / ' + x.pct + '%'),
              )),
            ),
          ),
        ),
        h('div', { style: { marginTop: 24 } },
          sectionTitle('每日趋势'),
          h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 3, height: 110, overflowX: 'auto', paddingBottom: 2 } },
            (d.daily || []).map((x) => h('div', { key: x.date, title: x.date + ' · ' + x.count + ' 条 · ' + x.chars + ' 字', style: { flex: '1 0 5px', minWidth: 5, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' } },
              h('div', { style: { width: '100%', height: Math.max(2, Math.round((x.count / maxDaily) * 100)), background: c.accent, opacity: 0.7, borderRadius: '2px 2px 0 0' } }),
            )),
          ),
          h('div', { style: { display: 'flex', justifyContent: 'space-between', color: c.dimSoft, fontSize: 11, marginTop: 5 } },
            h('span', null, String((d.daily[0] || {}).date || '')), h('span', null, String((d.daily[d.daily.length - 1] || {}).date || '')),
          ),
        ),
        h('div', { style: { marginTop: 24 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
            sectionTitle('长度分布'),
            h('button', { type: 'button', onClick: () => setMetric('body'), style: { padding: '5px 11px', borderRadius: 7, border: '1px solid ' + c.line, background: metric === 'body' ? c.surfaceCard : 'transparent', color: metric === 'body' ? c.label : c.dim, cursor: 'pointer', fontSize: 12 } }, '正文'),
            h('button', { type: 'button', onClick: () => setMetric('plain'), style: { padding: '5px 11px', borderRadius: 7, border: '1px solid ' + c.line, background: metric === 'plain' ? c.surfaceCard : 'transparent', color: metric === 'plain' ? c.label : c.dim, cursor: 'pointer', fontSize: 12 } }, '纯文字'),
            h('span', { style: { fontSize: 12, color: c.dimSoft } }, '档宽 ' + dist.width),
          ),
          h('div', { style: { display: 'flex', alignItems: 'flex-end', gap: 3, height: 130, overflowX: 'auto' } },
            (dist.bars || []).map((b) => h('div', { key: b.from, title: b.from + '–' + b.to + ' 字 · ' + b.count + ' 条', style: { flex: '1 0 10px', minWidth: 10, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center' } },
              h('div', { style: { width: '100%', height: Math.max(1, Math.round((b.count / maxDist) * 104)), background: c.accent, opacity: 0.85, borderRadius: '2px 2px 0 0' } }),
              h('span', { style: { fontSize: 9, color: c.dimSoft, whiteSpace: 'nowrap', marginTop: 3 } }, b.from),
            )),
          ),
          h('div', { style: { marginTop: 10, display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, color: c.dim } },
            ['p10', 'p25', 'p50', 'p75', 'p90', 'p95', 'p99'].map((k) => h('span', { key: k }, k.toUpperCase() + ' ' + dist.percentiles[k])),
            h('span', null, '最长 ' + dist.percentiles.max),
          ),
        ),
      );
    }

    /** 备忘录的定位串（引用用），与日志引用的 `日志\…md:` 写法保持一致。 */
    const MEMO_QUOTE_LOC = '日志\\备忘录.md';

    /** 拼一条备忘引用：定位串 + 时间 + 正文（或选中片段）。 */
    function buildMemoQuote(entry, body) {
      const time = entry && entry.time ? String(entry.time) : '';
      const text = String(body === undefined || body === null ? (entry ? entry.text : '') : body)
        .replace(/\r\n?/g, '\n')
        .trim();
      return {
        text: MEMO_QUOTE_LOC + ' · ' + time + (text ? '\n' + text : ''),
        summary: {
          label: '备忘录',
          title: MEMO_QUOTE_LOC,
          detail: time,
          body: text || '（空）',
        },
      };
    }

    /**
     * 「备忘录」页签：随手记下的想法列表。
     * 不参与日志体系（无提醒、无归档、无会话归属）；数据走 /annals/api/memos。
     * 草稿保存在组件 state，切换页签时组件保持挂载不丢。
     */
    function AnnalsMemoPane(props) {
      const c = props.c;
      const sid = props.sid || '';
      const onQuote = typeof props.onQuote === 'function' ? props.onQuote : null;
      const flash = typeof props.flash === 'function' ? props.flash : () => {};
      const [entries, setEntries] = React.useState(null);
      const [loadErr, setLoadErr] = React.useState('');
      const [loading, setLoading] = React.useState(false);
      const [draft, setDraft] = React.useState('');
      const [saving, setSaving] = React.useState(false);
      const [saveErr, setSaveErr] = React.useState('');
      const [editing, setEditing] = React.useState(null);
      const [deleting, setDeleting] = React.useState(null);
      const [quoteSel, setQuoteSel] = React.useState(null);
      const paneRef = React.useRef(null);
      const withSid = (u) => (sid ? u + (u.indexOf('?') >= 0 ? '&' : '?') + 'session=' + encodeURIComponent(sid) : u);

      const load = () => {
        if (!sid) {
          setEntries([]);
          return;
        }
        setLoading(true);
        setLoadErr('');
        fetch(withSid('/annals/api/memos'))
          .then((r) => r.json().then((data) => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || !data || data.error) throw new Error((data && data.error) || '读取失败');
            setEntries(Array.isArray(data.entries) ? data.entries : []);
          })
          .catch((e) => {
            setLoadErr(String((e && e.message) || e));
          })
          .finally(() => setLoading(false));
      };

      React.useEffect(() => {
        load();
      }, [sid]);

      const postMemo = (payload) =>
        fetch('/annals/api/memos', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: sid, ...payload }),
        })
          .then((r) => r.json().then((data) => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || !data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            if (Array.isArray(data.entries)) setEntries(data.entries);
            setQuoteSel(null);
            const cm = data.commit;
            if (cm && cm.ok === false) {
              flash('已保存，但 git 提交失败：' + String(cm.error || '未知错误').slice(0, 120));
            }
            return data;
          });

      const saveNew = () => {
        if (saving) return;
        const text = String(draft || '').trim();
        if (!text) return;
        setSaving(true);
        setSaveErr('');
        postMemo({ action: 'create', text })
          .then(() => {
            setDraft('');
            flash('已记下');
          })
          .catch((e) => setSaveErr(String((e && e.message) || e)))
          .finally(() => setSaving(false));
      };

      const startEdit = (entry) => {
        setDeleting(null);
        setEditing({ time: entry.time, text: entry.text, busy: false, error: '' });
      };

      const saveEdit = () => {
        if (!editing || editing.busy) return;
        const text = String(editing.text || '').trim();
        if (!text) {
          setEditing((prev) => (prev ? { ...prev, error: '内容不能为空' } : prev));
          return;
        }
        setEditing((prev) => (prev ? { ...prev, busy: true, error: '' } : prev));
        postMemo({ action: 'update', time: editing.time, text })
          .then(() => {
            setEditing(null);
            flash('已保存修改');
          })
          .catch((e) => {
            setEditing((prev) => (prev ? { ...prev, busy: false, error: String((e && e.message) || e) } : prev));
          });
      };

      const startDelete = (entry) => {
        setEditing(null);
        setDeleting({ time: entry.time, busy: false, error: '' });
      };

      const confirmDelete = () => {
        if (!deleting || deleting.busy) return;
        const time = deleting.time;
        setDeleting({ time, busy: true, error: '' });
        postMemo({ action: 'delete', time })
          .then(() => {
            setDeleting(null);
            flash('已删除');
          })
          .catch((e) => {
            setDeleting((prev) => (prev && prev.time === time ? { ...prev, busy: false, error: String((e && e.message) || e) } : prev));
          });
      };

      const findMemoEl = (node) => {
        let el = node && node.nodeType === 1 ? node : node ? node.parentElement : null;
        const pane = paneRef.current;
        while (el && el !== pane) {
          if (el.getAttribute && el.getAttribute('data-memo-time')) return el;
          el = el.parentElement;
        }
        return null;
      };

      // 选中某条备忘里的文字后浮出「引用」按钮；跨条目的选区不出现。
      React.useEffect(() => {
        const onSelectionChange = () => {
          const sel = window.getSelection ? window.getSelection() : null;
          const pane = paneRef.current;
          if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !pane) {
            setQuoteSel(null);
            return;
          }
          const range = sel.getRangeAt(0);
          const text = String(sel.toString() || '').trim();
          if (!text || !pane.contains(range.commonAncestorContainer)) {
            setQuoteSel(null);
            return;
          }
          const startEl = findMemoEl(range.startContainer);
          const endEl = findMemoEl(range.endContainer);
          if (!startEl || startEl !== endEl) {
            setQuoteSel(null);
            return;
          }
          const rect = range.getBoundingClientRect();
          const pr = pane.getBoundingClientRect();
          if (!rect || (rect.width === 0 && rect.height === 0)) {
            setQuoteSel(null);
            return;
          }
          const x = Math.max(12, Math.min(rect.left - pr.left + pane.scrollLeft + rect.width / 2, pr.width - 12));
          const y = Math.min(rect.bottom - pr.top + pane.scrollTop + 8, pane.scrollHeight - 40);
          setQuoteSel({ x, y, time: startEl.getAttribute('data-memo-time'), text });
        };
        document.addEventListener('selectionchange', onSelectionChange);
        return () => document.removeEventListener('selectionchange', onSelectionChange);
      }, []);

      const quoteEntry = (entry) => {
        if (!entry || !onQuote) return;
        onQuote(buildMemoQuote(entry));
      };

      const quoteSelected = () => {
        const pending = quoteSel;
        if (!pending || !onQuote) return;
        setQuoteSel(null);
        const sel = window.getSelection ? window.getSelection() : null;
        try { if (sel) sel.removeAllRanges(); } catch { /* 忽略 */ }
        onQuote(buildMemoQuote({ time: pending.time }, pending.text));
      };

      const inputStyle = {
        width: '100%', boxSizing: 'border-box', padding: '12px 14px', borderRadius: 10,
        border: '1px solid ' + c.line, background: c.canvas, color: c.label,
        fontSize: 15, lineHeight: 1.6, fontFamily: 'inherit', outline: 'none',
      };
      const smallBtnStyle = {
        padding: '5px 10px', borderRadius: 7, border: '1px solid ' + c.line,
        background: 'transparent', color: c.label, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer',
      };
      const primarySmallStyle = {
        padding: '5px 12px', borderRadius: 7, border: 'none', background: c.accent,
        color: c.onAccent, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer',
      };
      const errLine = (msg) =>
        h('div', { style: { color: c.danger, fontSize: 12, lineHeight: 1.6, marginTop: 6, wordBreak: 'break-word' } }, msg);

      const composer = h(
        'div',
        { style: { padding: 16, borderRadius: 12, background: c.surfaceSoft, border: '1px solid ' + c.line } },
        h('textarea', {
          'data-annals-memo-input': '',
          value: draft,
          rows: 3,
          placeholder: '此刻想到什么？随手记一句…（Ctrl+Enter 保存）',
          onChange: (ev) => setDraft(ev.currentTarget.value),
          onKeyDown: (ev) => {
            if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
              ev.preventDefault();
              saveNew();
            }
          },
          style: { ...inputStyle, minHeight: 92, resize: 'vertical' },
        }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 } },
          h('span', { style: { color: c.dimSoft, fontSize: 12 } }, '只给自己看 · 不提醒、不整理'),
          h(
            'button',
            {
              type: 'button',
              'data-annals-memo-save': '',
              disabled: saving || !draft.trim(),
              onClick: saveNew,
              title: '保存（Ctrl+Enter）',
              style: {
                marginLeft: 'auto', padding: '8px 16px', borderRadius: 8, border: 'none', background: c.accent,
                color: c.onAccent, fontSize: 13, fontFamily: 'inherit',
                cursor: saving || !draft.trim() ? 'default' : 'pointer',
                opacity: saving || !draft.trim() ? 0.5 : 1,
              },
            },
            saving ? '保存中…' : '保存',
          ),
        ),
        saveErr ? errLine('保存失败：' + saveErr) : null,
      );

      const renderEntry = (entry) => {
        const isEditing = editing && editing.time === entry.time;
        const isDeleting = deleting && deleting.time === entry.time;
        return h(
          'div',
          {
            key: entry.time,
            'data-annals-memo': entry.time,
            'data-memo-time': entry.time,
            style: { padding: '16px 2px', borderTop: '1px solid ' + c.lineSoft },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
            h('span', { style: { color: c.dim, fontSize: 12, letterSpacing: '.2px' } }, entry.time),
            !isEditing && !isDeleting
              ? h(
                  'div',
                  { style: { marginLeft: 'auto', display: 'flex', gap: 6 } },
                  h('button', { type: 'button', 'data-annals-memo-quote': '', onClick: () => quoteEntry(entry), title: '把整条备忘引用进输入框', style: smallBtnStyle }, '引用整条'),
                  h('button', { type: 'button', onClick: () => startEdit(entry), style: smallBtnStyle }, '编辑'),
                  h('button', { type: 'button', onClick: () => startDelete(entry), style: { ...smallBtnStyle, color: c.danger } }, '删除'),
                )
              : null,
          ),
          isEditing
            ? h(
                'div',
                null,
                h('textarea', {
                  value: editing.text,
                  'aria-label': '编辑备忘',
                  autoFocus: true,
                  onChange: (ev) => {
                    const v = ev.currentTarget.value;
                    setEditing((prev) => (prev ? { ...prev, text: v, error: '' } : prev));
                  },
                  onKeyDown: (ev) => {
                    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
                      ev.preventDefault();
                      saveEdit();
                    } else if (ev.key === 'Escape') {
                      ev.preventDefault();
                      setEditing(null);
                    }
                  },
                  style: { ...inputStyle, minHeight: 96, resize: 'vertical' },
                }),
                editing.error ? errLine(editing.error) : null,
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 8 } },
                  h('button', { type: 'button', disabled: editing.busy, onClick: () => setEditing(null), style: smallBtnStyle }, '取消'),
                  h('button', { type: 'button', disabled: editing.busy, onClick: saveEdit, style: { ...primarySmallStyle, opacity: editing.busy ? 0.6 : 1 } }, editing.busy ? '保存中…' : '保存'),
                ),
              )
            : isDeleting
              ? h(
                  'div',
                  null,
                  h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 15, lineHeight: 1.7, color: c.body } }, entry.text),
                  deleting.error ? errLine(deleting.error) : null,
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 8 } },
                    h('button', { type: 'button', disabled: deleting.busy, onClick: () => setDeleting(null), style: smallBtnStyle }, '取消'),
                    h(
                      'button',
                      {
                        type: 'button', disabled: deleting.busy, onClick: confirmDelete,
                        style: { ...smallBtnStyle, borderColor: 'transparent', background: c.danger, color: '#fff', opacity: deleting.busy ? 0.6 : 1 },
                      },
                      deleting.busy ? '删除中…' : '确认删除',
                    ),
                  ),
                )
              : h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 15, lineHeight: 1.7, color: c.body } }, entry.text),
        );
      };

      let listEl;
      if (loadErr) {
        listEl = h(
          'div',
          { style: { padding: '18px 2px' } },
          h('div', { style: { color: c.danger, fontSize: 13, lineHeight: 1.6, wordBreak: 'break-word' } }, '读取失败：' + loadErr),
          h('button', { type: 'button', onClick: load, style: { ...smallBtnStyle, marginTop: 8 } }, '重试'),
        );
      } else if (entries === null) {
        listEl = h('div', { style: { color: c.dim, fontSize: 13, padding: '18px 2px' } }, loading ? '加载中…' : '');
      } else if (entries.length === 0) {
        listEl = h('div', { style: { color: c.dim, fontSize: 13, padding: '18px 2px' } }, '还没有备忘。想到什么，随手记一句。');
      } else {
        listEl = h('div', { 'data-annals-memo-list': '' }, entries.map(renderEntry));
      }

      return h(
        'div',
        {
          'data-annals-memo-pane': '',
          ref: paneRef,
          onScroll: () => {
            if (quoteSel) setQuoteSel(null);
          },
          style: { position: 'relative', flex: 1, minHeight: 0, overflow: 'auto', background: c.canvas, color: c.label, fontFamily: ANNALS_FONT_SANS },
        },
        h(
          'div',
          { style: { maxWidth: 760, margin: '0 auto', padding: '26px 28px 64px', boxSizing: 'border-box' } },
          h('div', { style: { fontFamily: ANNALS_FONT_SERIF, fontSize: 26, color: c.label, marginBottom: 14 } }, '备忘录'),
          composer,
          listEl,
        ),
        quoteSel
          ? h(
              'button',
              {
                type: 'button',
                'data-annals-memo-quote-selection': '',
                onMouseDown: (ev) => { ev.preventDefault(); },
                onClick: quoteSelected,
                style: {
                  position: 'absolute', left: quoteSel.x, top: quoteSel.y, transform: 'translateX(-50%)',
                  zIndex: 6, minHeight: 30, padding: '6px 14px', borderRadius: 8,
                  border: '1px solid ' + c.accent, background: c.accent, color: c.onAccent,
                  fontSize: 13, fontWeight: 500, lineHeight: 1.4, fontFamily: 'inherit',
                  cursor: 'pointer', boxShadow: '0 2px 8px rgba(0,0,0,.28)',
                },
              },
              '引用',
            )
          : null,
      );
    }

    /** 「annals」View：日志 / 检索 / 概览 三页签；开启备忘录后多一个「备忘录」页签（数据走 Host /annals/api）。 */
    function AnnalsLogView(props) {
      // 跟随宿主明暗：只看 active.colorScheme，不判断 preference / 主题 id。
      const colorScheme = typeof props.useTheme === 'function'
        ? props.useTheme((s) => (s && s.active ? s.active.colorScheme : 'dark'))
        : 'dark';
      const COLORS = ANNALS_PALETTES[colorScheme === 'light' ? 'light' : 'dark'];
      const ringColors = ANNALS_TYPE_RING[colorScheme === 'light' ? 'light' : 'dark'];
      const sid = props && props.sessionId ? String(props.sessionId) : '';
      // session 作用域的 slot 会注入 inputActions（官方引用入口）；不在会话里时为 undefined。
      const inputActions = props && props.inputActions ? props.inputActions : null;
      const withSid = (u) => (sid ? u + (u.indexOf('?') >= 0 ? '&' : '?') + 'session=' + encodeURIComponent(sid) : u);
      const mem = memoryOf(sid || '_');
      const cached = mem.data;
      const savedUi = mem.ui || {};
      const [tree, setTree] = React.useState(cached ? cached.tree : null);
      const [entriesByDay, setEntriesByDay] = React.useState(cached ? cached.entriesByDay : null);
      const [err, setErr] = React.useState('');
      const [dayErr, setDayErr] = React.useState('');
      const [loadingEntries, setLoadingEntries] = React.useState(false);
      // 右栏是「全库流式」：active 是视口顶部的条目，左栏靠它高亮、滚动时跟随。
      const [active, setActive] = React.useState(savedUi.active || null);
      // 按天缓存的全量条目（含逐行源行号）。只加载进入窗口的天，切回时直接复用。
      const [fullDays, setFullDays] = React.useState(mem.days || {});
      const [windowDays, setWindowDays] = React.useState(savedUi.windowDays || 8);
      // 流式窗口的起点（天序号）：跳转 / 上滑时整体移动窗口，不把 40 天全挂进 DOM。
      const [startDay, setStartDay] = React.useState(savedUi.startDay || 0);
      const [streamLoading, setStreamLoading] = React.useState(false);
      const [q, setQ] = React.useState(savedUi.q || '');
      const [searchText, setSearchText] = React.useState(savedUi.searchText || '');
      const [results, setResults] = React.useState(savedUi.results || null);
      const [tab, setTab] = React.useState(savedUi.tab || 'log');
      const [scope, setScope] = React.useState(savedUi.scope || 'all');
      const [searchSort, setSearchSort] = React.useState(savedUi.searchSort || 'relevance');
      const [searchTotal, setSearchTotal] = React.useState(savedUi.searchTotal || 0);
      const [searchTruncated, setSearchTruncated] = React.useState(savedUi.searchTruncated || false);
      const [searchBusy, setSearchBusy] = React.useState(false);
      const [searchErr, setSearchErr] = React.useState('');
      const [selectedHit, setSelectedHit] = React.useState(null);
      const [detail, setDetail] = React.useState(null);
      const [detailErr, setDetailErr] = React.useState('');
      const [detailLoading, setDetailLoading] = React.useState(false);
      const [editor, setEditor] = React.useState(null);
      const [dataEpoch, setDataEpoch] = React.useState(0);
      const [tierF, setTierF] = React.useState(savedUi.tierF || '');
      const [projF, setProjF] = React.useState(savedUi.projF || '');
      const [viewH, setViewH] = React.useState(0);
      const [viewW, setViewW] = React.useState(0);
      const [listOpen, setListOpen] = React.useState(false);
      const [sideWidth, setSideWidth] = React.useState(() => readSideWidth());
      const [splitHover, setSplitHover] = React.useState(false);
      const [splitDrag, setSplitDrag] = React.useState(false);
      const splitDragRef = React.useRef(null);
      const [quotePos, setQuotePos] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const memoOn = !!(tree && tree.memoAvailable === true);
      // 开关关掉后即使缓存里记着上次停在备忘录，也回落到日志页签。
      const activeTab = tab === 'memo' && !memoOn ? 'log' : tab;
      // 窄栏（宿主右侧栏打开）走抽屉：日志页与检索页共用同一阈值 = 左栏宽 + 右栏最小 420。
      const narrow = viewW > 0 && viewW < sideWidth + RIGHT_MIN;
      const rootRef = React.useRef(null);
      const streamRef = React.useRef(null);
      const listRef = React.useRef(null);
      const quoteRef = React.useRef(null);
      const restoredRef = React.useRef(false);
      const jumpRef = React.useRef('');
      const fullDaysRef = React.useRef(fullDays);
      const daysRef = React.useRef([]);
      const prependRef = React.useRef(0);
      // 只给进入视口附近的条目块挂正文：8 天窗口下 190 个块全渲染太重，挂载会卡。
      const [bodyKeys, setBodyKeys] = React.useState(() => new Set());
      const bodyKeysRef = React.useRef(bodyKeys);
      const rowRefs = React.useRef({});
      // 左栏虚拟化：只渲染视口附近的天；高度先估算、渲染后实测缓存。
      const [listRange, setListRange] = React.useState({ start: 0, end: 0 });
      const [listTick, setListTick] = React.useState(0);
      const listMetricsRef = React.useRef({ days: [], prefix: [0], total: 0 });
      const dayHeightsRef = React.useRef(new Map());
      const dayHeightWidthRef = React.useRef(0);
      const listRafRef = React.useRef(0);
      const pendingRevealRef = React.useRef('');
      const detailSeqRef = React.useRef(0);
      // 按 scrollTop 和当前高度模型算出要渲染的日期区间 [start, end)。
      const computeListRange = (st, vh) => {
        const m = listMetricsRef.current;
        const n = m.days.length;
        if (!n) return { start: 0, end: 0 };
        const top = Math.max(0, st - LIST_OVERSCAN);
        const bottom = st + Math.max(200, vh || 0) + LIST_OVERSCAN;
        let start = 0;
        while (start < n && m.prefix[start + 1] <= top) start++;
        let end = start;
        while (end < n && m.prefix[end] < bottom) end++;
        if (end <= start) end = Math.min(n, start + 1);
        return { start, end };
      };

      // 一次请求拿全日期表 + 每天条目标题；带 since= 让服务端在数据没变时早返回。
      // 有缓存时先用缓存渲染，后台校验，只有版本变了才替换 —— 不闪、不丢状态。
      React.useEffect(() => {
        let alive = true;
        const since = mem.data && mem.data.version ? mem.data.version : '';
        if (!mem.data) setLoadingEntries(true);
        fetch(withSid('/annals/api/briefs' + (since ? '?since=' + encodeURIComponent(since) : '')))
          .then((r) => r.json())
          .then((payload) => {
            if (!alive || !payload || payload.error) return;
            if (payload.unchanged) {
              // 数据没变，但设置里开/关功能后可用性标志会变；命中 since 也要合进缓存。
              if (mem.data && mem.data.tree && (typeof payload.memoAvailable === 'boolean' || typeof payload.editAvailable === 'boolean' || typeof payload.writeAvailable === 'boolean')) {
                const t = mem.data.tree;
                if (typeof payload.editAvailable === 'boolean') t.editAvailable = payload.editAvailable;
                if (typeof payload.writeAvailable === 'boolean') t.writeAvailable = payload.writeAvailable;
                if (typeof payload.memoAvailable === 'boolean') t.memoAvailable = payload.memoAvailable;
                setTree({ ...t });
              }
              return;
            }
            const prevVersion = mem.data && mem.data.version;
            if (prevVersion && prevVersion !== (payload.version || '')) {
              // 日志内容变了：按天缓存的全量条目跟着作废，避免新旧混着渲染。
              fullDaysRef.current = {};
              mem.days = {};
              setFullDays({});
            }
            const next = {
              version: payload.version || '',
              tree: {
                version: payload.version || '',
                days: Array.isArray(payload.days) ? payload.days : [],
                projects: payload.projects || [],
                tiers: payload.tiers || {},
                totalEntries: payload.totalEntries || 0,
                fileCount: payload.fileCount || 0,
                sessionRoot: payload.sessionRoot || '',
                editAvailable: payload.editAvailable === true,
                writeAvailable: payload.writeAvailable === true,
                memoAvailable: payload.memoAvailable === true,
              },
              entriesByDay: payload.entries || {},
            };
            mem.data = next;
            setTree(next.tree);
            setEntriesByDay(next.entriesByDay);
          })
          .catch((e) => {
            // 有缓存就静默降级（继续显示旧数据）；空视图才把错误摆出来。
            if (!alive) return;
            if (mem.data) setDayErr(String((e && e.message) || e));
            else setErr(String((e && e.message) || e));
          })
          .finally(() => {
            if (alive) setLoadingEntries(false);
          });
        return () => {
          alive = false;
        };
      }, [dataEpoch]);

      // 把筛选 / 搜索 / 当前位置写回缓存，下一次挂载原样恢复。
      React.useEffect(() => {
        const ui = mem.ui || (mem.ui = {});
        ui.q = q;
        ui.searchText = searchText;
        ui.results = results;
        ui.tab = tab;
        ui.scope = scope;
        ui.searchSort = searchSort;
        ui.searchTotal = searchTotal;
        ui.searchTruncated = searchTruncated;
        ui.tierF = tierF;
        ui.projF = projF;
        ui.active = active;
        ui.windowDays = windowDays;
        ui.startDay = startDay;
      }, [q, searchText, results, tab, scope, searchSort, searchTotal, searchTruncated, tierF, projF, active, windowDays, startDay]);

      // 滚动位置只恢复一次：等 DOM 有了再放，不然设了也会被布局冲掉。
      React.useEffect(() => {
        if (restoredRef.current) return undefined;
        const ui = mem.ui;
        const list = listRef.current;
        const pane = streamRef.current;
        if (!ui || (!ui.scrollTop && !ui.streamScroll)) {
          restoredRef.current = true;
          return undefined;
        }
        if (!list && !pane) return undefined;
        restoredRef.current = true;
        const raf = requestAnimationFrame(() => {
          if (list && ui.scrollTop) list.scrollTop = ui.scrollTop;
          if (pane && ui.streamScroll) pane.scrollTop = ui.streamScroll;
        });
        return () => cancelAnimationFrame(raf);
      }, [tree, entriesByDay]);

      // 把 View 锁在所在滚动视口的高度，让左栏自己滚，右栏流式内容不被整页卷走。
      React.useEffect(() => {
        const el = rootRef.current;
        if (!el) return undefined;
        let p = el.parentElement;
        while (p && p !== document.body) {
          const s = window.getComputedStyle(p);
          if (s.overflowY === 'auto' || s.overflowY === 'scroll') break;
          p = p.parentElement;
        }
        if (!p || p === document.body) return undefined;
        const apply = () => {
          const seat = p.querySelector('[class*="composerSeat"]');
          const seatH = seat ? seat.getBoundingClientRect().height : 0;
          if (p.clientHeight > 0) setViewH(Math.max(0, p.clientHeight - seatH));
        };
        apply();
        const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(apply) : null;
        if (ro) ro.observe(p);
        window.addEventListener('resize', apply);
        return () => {
          if (ro) ro.disconnect();
          window.removeEventListener('resize', apply);
        };
      }, [tree]);
      // 量 View 容器宽度：宿主右侧栏开合用同一块空间，宽度变了要在两列与抽屉之间切换。
      React.useEffect(() => {
        const el = rootRef.current;
        if (!el) return undefined;
        const applyW = () => {
          const w = el.clientWidth;
          setViewW((prev) => (Math.abs(prev - w) < 1 ? prev : w));
        };
        applyW();
        const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(applyW) : null;
        if (ro) ro.observe(el);
        window.addEventListener('resize', applyW);
        return () => {
          if (ro) ro.disconnect();
          window.removeEventListener('resize', applyW);
        };
      }, [tree]);
      // 回到宽栏就收起抽屉；抽屉开着时 Esc 关闭。
      React.useEffect(() => {
        if (!narrow && listOpen) setListOpen(false);
      }, [narrow, listOpen]);
      React.useEffect(() => {
        if (!listOpen) return undefined;
        const onKey = (ev) => { if (ev.key === 'Escape') setListOpen(false); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [listOpen]);
      // 左栏宽度写入 localStorage，刷新 / 换会话后保持。
      React.useEffect(() => {
        writeSideWidth(sideWidth);
      }, [sideWidth]);
      // 拖拽中组件被卸载时，复位根节点样式并取消未执行的帧。
      React.useEffect(() => () => {
        const root = rootRef.current;
        if (root && root.style) {
          root.style.userSelect = '';
          root.style.cursor = '';
        }
        const d = splitDragRef.current;
        if (d && d.raf) cancelAnimationFrame(d.raf);
        splitDragRef.current = null;
        if (listRafRef.current) cancelAnimationFrame(listRafRef.current);
        listRafRef.current = 0;
      }, []);

      const keyOf = (date, num) => String(date) + '#' + String(num);
      const parseKey = (k) => {
        const s = String(k || '');
        const i = s.indexOf('#');
        return i < 0 ? null : { date: s.slice(0, i), num: Number(s.slice(i + 1)) || 0 };
      };
      /** 补拉若干天的全量条目（缺哪补哪），结果并进按天缓存。 */
      const ensureDays = (dates) => {
        const miss = (dates || []).filter((d) => !fullDaysRef.current[d]);
        if (!miss.length) return Promise.resolve();
        setStreamLoading(true);
        return fetch(withSid('/annals/api/stream?dates=' + encodeURIComponent(miss.join(','))))
          .then((r) => r.json())
          .then((payload) => {
            if (!payload || payload.error || !Array.isArray(payload.days)) {
              throw new Error((payload && payload.error) || 'stream 请求失败');
            }
            const next = { ...fullDaysRef.current };
            payload.days.forEach((d) => { next[d.date] = d.entries || []; });
            fullDaysRef.current = next;
            mem.days = next;
            setFullDays(next);
          })
          .catch((e) => setDayErr(String((e && e.message) || e)))
          .finally(() => setStreamLoading(false));
      };
      /** 跳到某条日志：选中、必要时扩窗口，滚动交给渲染后的 effect。 */
      const jumpTo = (date, num) => {
        setActive({ date, num });
        jumpRef.current = keyOf(date, num);
        const days = daysRef.current || [];
        const idx = days.findIndex((d) => d.date === date);
        if (idx >= 0) {
          setStartDay(Math.max(0, idx - 2));
          if (windowDays < 8) setWindowDays(8);
        }
        ensureDays([date]);
        if (narrow) setListOpen(false);
      };
      const doSearch = (text, sortOverride, scopeOverride) => {
        const term = String(text || '').trim();
        const nextSort = sortOverride || searchSort;
        const nextScope = scopeOverride || scope;
        setSearchText(term);
        setQ(term);
        setSearchErr('');
        if (!term) {
          setResults(null);
          setSearchTotal(0);
          setSearchTruncated(false);
          return;
        }
        setSearchBusy(true);
        fetch(withSid('/annals/api/search?q=' + encodeURIComponent(term) + '&limit=100&sort=' + encodeURIComponent(nextSort) + '&scope=' + encodeURIComponent(nextScope)))
          .then((r) => r.json())
          .then((data) => {
            if (!data || data.error) throw new Error((data && data.error) || '检索失败');
            setResults(data.hits || []);
            setSearchTotal(data.total || 0);
            setSearchTruncated(data.truncated === true);
          })
          .catch((e) => {
            setResults([]);
            setSearchTotal(0);
            setSearchTruncated(false);
            setSearchErr(String((e && e.message) || e));
          })
          .finally(() => setSearchBusy(false));
      };
      const openDetail = (hit) => {
        if (!hit) return;
        if (narrow) setListOpen(false);
        setSelectedHit(hit);
        setDetail(null);
        setDetailErr('');
        setDetailLoading(true);
        const seq = ++detailSeqRef.current;
        fetch(withSid('/annals/api/entry?date=' + encodeURIComponent(hit.date) + '&num=' + encodeURIComponent(hit.num)))
          .then((r) => r.json())
          .then((data) => {
            if (detailSeqRef.current !== seq) return;
            if (!data || data.error || !data.entry) throw new Error((data && data.error) || '条目读取失败');
            setDetail(data.entry);
          })
          .catch((e) => {
            if (detailSeqRef.current === seq) setDetailErr(String((e && e.message) || e));
          })
          .finally(() => {
            if (detailSeqRef.current === seq) setDetailLoading(false);
          });
      };
      const onStreamScroll = () => {
        const el = streamRef.current;
        if (!el) return;
        const ui = mem.ui || (mem.ui = {});
        ui.streamScroll = el.scrollTop;
        const total = (daysRef.current || []).length;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 600) {
          if (startDay + windowDays < total) setWindowDays((w) => w + 8);
        } else if (el.scrollTop < 240 && startDay > 0) {
          // 往上翻到顶：整窗前移 8 天，靠下面的 layout effect 补 scrollTop，画面不跳。
          prependRef.current = el.scrollHeight;
          setStartDay((s) => Math.max(0, s - 8));
        }
        const blocks = el.querySelectorAll('[data-annals-entry]');
        let top = null;
        const limit = el.scrollTop + 48;
        for (const b of blocks) {
          if (b.offsetTop <= limit) top = b;
          else break;
        }
        if (!top) return;
        const k = parseKey(top.getAttribute('data-annals-entry'));
        if (k && (!active || active.date !== k.date || active.num !== k.num)) setActive(k);
      };
      // 窗口前移（上面插入 8 天）后补 scrollTop，避免内容突然往下跳。
      React.useLayoutEffect(() => {
        const prev = prependRef.current;
        const el = streamRef.current;
        if (!prev || !el) return;
        prependRef.current = 0;
        const delta = el.scrollHeight - prev;
        if (delta > 0) el.scrollTop += delta;
      }, [startDay]);

      // 视口附近才展开正文；块本身先用估算高度占位，展开时不会把下面的内容推乱。
      // 拖动分界线期间暂停展开：中途换正文会让高度突变，又触发一次 React 更新。
      React.useEffect(() => {
        if (splitDrag) return undefined;
        const el = streamRef.current;
        if (!el || typeof IntersectionObserver !== 'function') return undefined;
        const io = new IntersectionObserver(
          (entries) => {
            let changed = false;
            const next = new Set(bodyKeysRef.current);
            for (const en of entries) {
              if (!en.isIntersecting) continue;
              const k = en.target.getAttribute('data-annals-entry');
              if (k && !next.has(k)) {
                next.add(k);
                changed = true;
              }
              io.unobserve(en.target);
            }
            if (changed) {
              bodyKeysRef.current = next;
              setBodyKeys(next);
            }
          },
          { root: el, rootMargin: '600px 0px' },
        );
        el.querySelectorAll('[data-annals-entry]').forEach((b) => io.observe(b));
        return () => io.disconnect();
      }, [tree, entriesByDay, projF, startDay, windowDays, fullDays, scope, splitDrag]);

      // 右栏滚到哪一天，左栏就把那一行带进视野（不然跳转完还得自己找）。
      React.useEffect(() => {
        if (!active) return;
        const key = keyOf(active.date, active.num);
        const box = listRef.current;
        if (!box) return;
        const el = rowRefs.current[key];
        if (el) {
          const r = el.getBoundingClientRect();
          const b = box.getBoundingClientRect();
          if (r.top < b.top + 8) box.scrollTop -= b.top + 8 - r.top;
          else if (r.bottom > b.bottom - 8) box.scrollTop += r.bottom - b.bottom + 8;
          return;
        }
        // 虚拟化后目标行可能还没渲染：按估算位置跳过去，渲染出来后再精确对齐。
        const days = listMetricsRef.current.days || [];
        const di = days.findIndex((d) => d.date === active.date);
        if (di < 0) return;
        const day = days[di];
        const ei = day.entries.findIndex((e) => e.num === active.num);
        if (ei < 0) return;
        let y = (listMetricsRef.current.prefix[di] || 0) + 38;
        for (let i = 0; i < ei; i++) y += estimateRowHeight(day.entries[i], listAvail);
        pendingRevealRef.current = key;
        box.scrollTop = Math.max(0, y - 8);
      }, [active]);

      // 跳转目标渲染出来后做一次精确对齐（估算位置可能有偏差）。
      React.useLayoutEffect(() => {
        const key = pendingRevealRef.current;
        if (!key) return;
        const box = listRef.current;
        const el = rowRefs.current[key];
        if (!box || !el) return;
        pendingRevealRef.current = '';
        const r = el.getBoundingClientRect();
        const b = box.getBoundingClientRect();
        if (r.top < b.top + 8) box.scrollTop -= b.top + 8 - r.top;
        else if (r.bottom > b.bottom - 8) box.scrollTop += r.bottom - b.bottom + 8;
      });

      // 数据 / 筛选变了，左栏实测高度作废（声明在测量 effect 之前，先清后量）。
      React.useLayoutEffect(() => {
        dayHeightsRef.current.clear();
        setListTick((t) => t + 1);
      }, [entriesByDay, projF, scope]);

      // 渲染后实测已挂载的日期高度，并按当前 scrollTop 校正渲染窗口。
      React.useLayoutEffect(() => {
        if (splitDrag) return;
        const box = listRef.current;
        if (!box) return;
        let changed = false;
        box.querySelectorAll('[data-annals-day]').forEach((el) => {
          const date = el.getAttribute('data-annals-day');
          const h = Math.round(el.getBoundingClientRect().height);
          if (h > 0 && dayHeightsRef.current.get(date) !== h) {
            dayHeightsRef.current.set(date, h);
            changed = true;
          }
        });
        if (changed) setListTick((t) => t + 1);
        const next = computeListRange(box.scrollTop, box.clientHeight);
        setListRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
      });

      /** 从 DOM 节点向上找所属条目块（data-annals-entry）。 */
      const nodeBlock = (node) => {
        let el = node && node.nodeType === 1 ? node : (node && node.parentElement) || null;
        while (el) {
          if (el.getAttribute && el.getAttribute('data-annals-entry')) return el;
          el = el.parentElement;
        }
        return null;
      };
      /** 从 DOM 节点向上找渲染行的源行号（data-annals-line），限定在块内。 */
      const nodeLine = (node, scope) => {
        let el = node && node.nodeType === 1 ? node : (node && node.parentElement) || null;
        while (el) {
          if (scope && el !== scope && !scope.contains(el)) return 0;
          const n = el.getAttribute ? el.getAttribute('data-annals-line') : null;
          if (n) return Number(n) || 0;
          el = el.parentElement;
        }
        return 0;
      };
      /** 拼一条引用：定位串（日志\…md:行号）+ 条目锚点 + 选中文字。summary 只给输入框显示。 */
      const buildQuote = (entry, n1, n2, body) => {
        const rel = entry && entry.file ? '日志\\' + String(entry.file).replace(/\//g, '\\') : '日志';
        const span = n1 && n2 && n2 !== n1 ? n1 + '-' + n2 : String(n1 || '');
        const loc = rel + (span ? ':' + span : '');
        const num = entry ? entry.num : '?';
        const text = String(body || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        return {
          text: loc + ' · 第 ' + num + ' 条' + (text ? '\n' + text : ''),
          summary: {
            label: '日志 第 ' + num + ' 条',
            title: rel,
            detail: '行 ' + (span || '?'),
            body: text || '（整条）',
          },
        };
      };
      const flash = (msg) => {
        setNotice(msg);
        window.setTimeout(() => setNotice(''), 2200);
      };
      const openEditEntry = (entry, date, mode) => {
        if (!entry || !tree.editAvailable) {
          flash('界面编辑当前不可用');
          return;
        }
        const entryDate = date || entry.date;
        const dayInfo = (tree.days || []).find((x) => x.date === entryDate);
        const deleteWholeDay = mode === 'delete' && !!dayInfo && dayInfo.count === 1;
        setEditor({
          mode: mode || 'edit',
          date: entryDate,
          num: entry.num,
          expectedId: entry.id || '',
          title: entry.title || '',
          body: (entry.body || []).map((line) => String(line).trim()).filter(Boolean).join('\n'),
          items: (entry.items || []).map((line) => String(line).replace(/^\s*-\s?/, '').trim()).filter(Boolean).join('\n'),
          project: entry.project || '',
          type: Array.isArray(entry.type) ? entry.type.slice() : [],
          deleteWholeDay,
          confirmDeleteDay: false,
          error: '',
          busy: false,
        });
      };
      const openCreateEntry = (dateOpt) => {
        if (!tree.editAvailable) {
          flash('界面编辑当前不可用');
          return;
        }
        const d = new Date();
        const today = String(d.getFullYear()) + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        const date = dateOpt || (active && active.date) || (tree.days && tree.days[0] && tree.days[0].date) || today;
        setEditor({ mode: 'create', date, num: 0, expectedId: '', title: '', body: '', items: '', project: '', type: [], deleteWholeDay: false, confirmDeleteDay: false, error: '', busy: false });
      };
      const saveEditor = () => {
        if (!editor || editor.busy) return;
        if (!sid) {
          setEditor((prev) => ({ ...prev, error: '当前没有会话，不能保存' }));
          return;
        }
        const cur = editor;
        if (cur.mode !== 'delete' && (!Array.isArray(cur.type) || cur.type.length === 0)) {
          setEditor((prev) => ({ ...prev, error: '请至少选一个事件类型（发现 / 决策 / 避坑 / 交付，可多选）' }));
          return;
        }
        if (cur.mode === 'delete' && cur.deleteWholeDay && !cur.confirmDeleteDay) {
          setEditor({ ...cur, confirmDeleteDay: true, error: '' });
          return;
        }
        setEditor({ ...cur, busy: true, error: '' });
        const items = String(cur.items || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        const payload = { session: sid, date: cur.date };
        if (cur.mode === 'create') {
          payload.action = 'create';
          payload.title = cur.title;
          payload.body = cur.body;
          payload.items = items;
          payload.project = cur.project;
          payload.type = cur.type;
        } else {
          payload.action = cur.mode === 'delete' ? 'delete' : 'update';
          payload.num = cur.num;
          payload.expectedId = cur.expectedId;
          if (cur.mode === 'delete' && cur.deleteWholeDay) payload.deleteWholeDay = true;
          if (cur.mode === 'edit') {
            payload.title = cur.title;
            payload.body = cur.body;
            payload.items = items;
            payload.project = cur.project;
            payload.type = cur.type;
          }
        }
        fetch('/annals/api/entry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
          .then((r) => r.json().then((data) => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || !data || data.ok !== true) throw new Error((data && data.error) || '保存失败');
            setEditor(null);
            setDetail(null);
            setSelectedHit(null);
            setDataEpoch((x) => x + 1);
            if (q) doSearch(q, searchSort, scope);
            flash(cur.mode === 'delete' ? (cur.deleteWholeDay ? '已删除当天唯一一条，日志文件已移除' : '已删除；头部引用已清理，正文旧引用保留原文') : cur.mode === 'create' ? '已新建日志' : '已保存修改');
          })
          .catch((e) => {
            setEditor((prev) => (prev ? { ...prev, busy: false, error: String((e && e.message) || e) } : prev));
          });
      };
      const applyQuote = (q) => {
        if (inputActions && typeof inputActions.insertQuote === 'function' && inputActions.insertQuote(q.text, q.summary)) {
          flash('已插入输入框');
          return;
        }
        // 输入框繁忙/会话不可写时 insertQuote 返回 false：退回剪贴板，至少不白点。
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(q.text);
          flash('输入框当前不可用，引用已复制');
        } catch {
          flash('引用失败：输入框不可用');
        }
      };
      const quoteWholeEntry = (entry) => {
        if (!entry) return;
        const rows = [];
        (Array.isArray(entry.bodyLines) ? entry.bodyLines : []).forEach((x) => {
          if (x && x.n) rows.push({ n: x.n, text: String(x.text).trim() });
        });
        (Array.isArray(entry.itemLines) ? entry.itemLines : []).forEach((x) => {
          if (x && x.n) rows.push({ n: x.n, text: '- ' + String(x.text).replace(/^\s*-\s*/, '').trim() });
        });
        rows.sort((a, b) => a.n - b.n);
        const body = rows.filter((x) => x.text !== '' && x.text !== '- ').map((x) => x.text).join('\n');
        const n1 = entry.line || (rows[0] ? rows[0].n : 0);
        const n2 = rows.length ? rows[rows.length - 1].n : n1;
        applyQuote(buildQuote(entry, n1, n2, body));
      };
      const renderDetailLines = (d) => {
        const bodyRows = (Array.isArray(d.bodyLines) ? d.bodyLines : [])
          .filter((x) => x && x.n > 0)
          .map((x) => ({ n: x.n, text: String(x.text).trim() }))
          .filter((x) => x.text !== '');
        const itemRows = (Array.isArray(d.itemLines) ? d.itemLines : [])
          .filter((x) => x && x.n > 0)
          .map((x) => ({ n: x.n, text: String(x.text).replace(/^\s*-\s*/, '').trim() }))
          .filter((x) => x.text !== '');
        if (!bodyRows.length && !itemRows.length) {
          // 逐行数据缺失（旧 Host）时退回整段渲染：能看，但没法按行引用。
          return h(
            'pre',
            { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 16, lineHeight: 1.55, color: COLORS.body, fontFamily: ANNALS_FONT_SANS, margin: 0 } },
            bodyText(d) + (d.items && d.items.length ? (bodyText(d) ? '\n\n' : '') + d.items.map((x) => '- ' + itemText(x)).join('\n') : ''),
          );
        }
        const row = (n, text, isItem, key) =>
          h(
            'div',
            { key, 'data-annals-line': n, style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
            isItem ? '— ' + text : text,
          );
        const out = bodyRows.map((x, i) => row(x.n, x.text, false, 'b' + x.n + '-' + i));
        itemRows.forEach((x, i) => {
          if (i === 0 && bodyRows.length) out.push(h('div', { key: 'gap', style: { height: 8 } }));
          out.push(row(x.n, x.text, true, 'i' + x.n + '-' + i));
        });
        return h('div', { style: { fontSize: 16, lineHeight: 1.55, color: COLORS.body, fontFamily: ANNALS_FONT_SANS } }, out);
      };
      // 选中流式内容里的文字后浮出「引用」按钮；定位到选中文本所属的条目块。
      React.useEffect(() => {
        const onSelectionChange = () => {
          const sel = window.getSelection ? window.getSelection() : null;
          const pane = streamRef.current;
          if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !pane) {
            quoteRef.current = null;
            setQuotePos(null);
            return;
          }
          const range = sel.getRangeAt(0);
          const text = String(sel.toString() || '').trim();
          const startBlock = nodeBlock(range.startContainer);
          if (!text || !startBlock || !pane.contains(range.commonAncestorContainer)) {
            quoteRef.current = null;
            setQuotePos(null);
            return;
          }
          const ref = parseKey(startBlock.getAttribute('data-annals-entry'));
          if (!ref) {
            quoteRef.current = null;
            setQuotePos(null);
            return;
          }
          const endBlock = nodeBlock(range.endContainer);
          let maxN = 0;
          startBlock.querySelectorAll('[data-annals-line]').forEach((x) => {
            const v = Number(x.getAttribute('data-annals-line')) || 0;
            if (v > maxN) maxN = v;
          });
          let n1 = nodeLine(range.startContainer, startBlock);
          let n2 = endBlock === startBlock ? nodeLine(range.endContainer, startBlock) : maxN;
          if (!n2) n2 = n1;
          if (n2 < n1) { const t = n1; n1 = n2; n2 = t; }
          const root = rootRef.current;
          const rect = range.getBoundingClientRect();
          if (!root || !rect || (rect.width === 0 && rect.height === 0)) {
            setQuotePos(null);
            return;
          }
          const rr = root.getBoundingClientRect();
          const x = Math.max(10, Math.min(rect.left - rr.left + rect.width / 2, rr.width - 10));
          const y = Math.min(rect.bottom - rr.top + 8, rr.height - 36);
          quoteRef.current = { text, date: ref.date, num: ref.num, n1, n2 };
          setQuotePos({ x, y });
        };
        document.addEventListener('selectionchange', onSelectionChange);
        return () => document.removeEventListener('selectionchange', onSelectionChange);
      }, []);

      // 首次进入没有历史位置时，直接把最新一条设为当前（B 方案的初始状态）。
      React.useEffect(() => {
        if (active || !tree || !entriesByDay) return;
        const list = daysRef.current || [];
        const first = list[0];
        if (!first || !first.entries.length) return;
        setActive({ date: first.date, num: first.entries[0].num });
      }, [tree, entriesByDay]);

      // 窗口内的天补齐全量条目；筛选变化或窗口扩大都会触发。
      React.useEffect(() => {
        const list = daysRef.current || [];
        if (!list.length) return;
        ensureDays(list.slice(startDay, startDay + windowDays).map((d) => d.date));
      }, [tree, entriesByDay, projF, windowDays, startDay, scope]);

      // 筛选把天数改短时，窗口别越界。
      React.useEffect(() => {
        const total = (daysRef.current || []).length;
        if (total > 0 && startDay >= total) setStartDay(Math.max(0, total - windowDays));
      }, [tree, entriesByDay, projF, scope]);

      // 跳转请求：等目标块渲染出来再滚过去（数据没到就等下一次）。
      React.useEffect(() => {
        const key = jumpRef.current;
        if (!key) return;
        const el = streamRef.current;
        if (!el) return;
        const node = el.querySelector('[data-annals-entry="' + key + '"]');
        if (!node) return;
        node.scrollIntoView({ block: 'start' });
        // 目标天的正文还没到就别收工：等占位换成真高度后会再跑一次，位置才准。
        const ref = parseKey(key);
        if (!ref || fullDays[ref.date]) jumpRef.current = '';
      }, [fullDays, windowDays, active, tree, startDay]);

      const box = { padding: '16px 24px', height: '100%', overflow: 'auto', boxSizing: 'border-box', background: COLORS.canvas, color: COLORS.label, fontFamily: ANNALS_FONT_SANS };
      const chipStyle = (on) => ({
        padding: '8px 14px',
        borderRadius: 8,
        border: '1px solid transparent',
        background: on ? COLORS.surfaceCard : 'transparent',
        color: on ? COLORS.label : COLORS.dim,
        fontSize: 14,
        lineHeight: 1.4,
        fontWeight: 500,
        fontFamily: 'inherit',
        cursor: 'pointer',
        flex: 'none',
        whiteSpace: 'nowrap',
      });
      const badgeStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: 'none',
        minWidth: 22,
        padding: '2px 8px',
        borderRadius: 999,
        border: '1px solid ' + COLORS.line,
        background: COLORS.surfaceCard,
        color: COLORS.dim,
        fontSize: 11,
        lineHeight: 1.3,
        fontWeight: 600,
      };
      const ENTRY_TYPE_OPTIONS = ['发现', '决策', '避坑', '交付'];
      const typeBadgeStyle = (value) => ({
        ...badgeStyle,
        minWidth: 0,
        padding: '1px 6px',
        fontSize: 10,
        fontWeight: 500,
        // 右栏条目头 / 检索详情头的类型文字徽标与左栏圆环共用同一套四色（随明暗主题取 ANNALS_TYPE_RING）。
        color: ringColors[value] || COLORS.warn,
        borderColor: 'currentColor',
      });
      const typeBadges = (entry) => (Array.isArray(entry && entry.type) ? entry.type : [])
        .map((value) => h('span', { key: 'type-' + value, style: typeBadgeStyle(value) }, value));
      // 左栏条目行 / 检索命中行标题前的四段类型圆环：24px，圆心写当天条号。
      // 有哪个 type 就亮哪几段；没 type 的老日志四段全暗，圆心数字照常。
      const typeRing = (entry) => {
        const values = Array.isArray(entry && entry.type) ? entry.type : [];
        const numText = entry && entry.num != null ? String(entry.num) : '?';
        const label = '第 ' + numText + ' 条 · 类型：' + (values.length ? values.join('、') : '无');
        return h(
          'span',
          {
            'data-annals-type-ring': '',
            role: 'img',
            'aria-label': label,
            title: label,
            style: { position: 'relative', display: 'inline-block', width: 24, height: 24, flex: 'none', marginTop: -2.2 },
          },
          h(
            'svg',
            { viewBox: '0 0 24 24', width: 24, height: 24, 'aria-hidden': 'true', style: { display: 'block', width: '100%', height: '100%' } },
            ANNALS_RING_SEGMENTS.map(([type, d]) => h('path', {
              key: 'ring-' + type,
              d,
              fill: 'none',
              stroke: values.includes(type) ? ringColors[type] : ringColors.track,
              strokeWidth: 3.2,
              strokeLinecap: 'butt',
            })),
          ),
          h(
            'span',
            {
              'aria-hidden': 'true',
              style: {
                position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontStyle: 'normal', fontWeight: 600, fontSize: 11, lineHeight: 1, color: COLORS.label,
                fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.3px',
              },
            },
            numText,
          ),
        );
      };
      const rowStyle = (isActive) => ({
        display: 'flex',
        alignItems: 'flex-start',
        gap: 8,
        padding: '7px 10px',
        cursor: 'pointer',
        borderRadius: 8,
        background: isActive ? COLORS.surfaceCard : 'transparent',
        color: isActive ? COLORS.label : COLORS.body,
        boxShadow: isActive ? 'inset 3px 0 0 ' + COLORS.accent : 'none',
        fontSize: 14,
        lineHeight: 1.4,
        minWidth: 0,
      });
      // 列表与检索命中的标题最多两行，超出省略；悬停用 title 属性看全文。
      const rowTitleStyle = {
        flex: 1,
        minWidth: 0,
        display: '-webkit-box',
        WebkitBoxOrient: 'vertical',
        WebkitLineClamp: 2,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        overflowWrap: 'anywhere',
        whiteSpace: 'normal',
        lineHeight: 1.4,
      };
      // 检索命中摘要：所有命中统一渲染，固定两行。
      const excerptStyle = {
        color: COLORS.body,
        fontSize: 12,
        lineHeight: 1.55,
        marginTop: 4,
        wordBreak: 'break-word',
        display: '-webkit-box',
        WebkitBoxOrient: 'vertical',
        WebkitLineClamp: 2,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      };
      const dayLabel = (date) => {
        const text = String(date || '');
        const m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) return text;
        return m[1] === String(new Date().getFullYear()) ? m[2] + '-' + m[3] : text;
      };
      const dayHeadStyle = {
        position: 'sticky',
        top: 0,
        zIndex: 2,
        display: 'flex',
        alignItems: 'baseline',
        gap: 10,
        margin: 0,
        padding: narrow ? '14px 18px 10px' : '14px 32px 10px',
        background: COLORS.canvas,
        borderBottom: '1px solid ' + COLORS.line,
        color: COLORS.label,
        fontSize: 22,
        fontWeight: 400,
        lineHeight: 1.3,
        letterSpacing: '-0.3px',
        fontFamily: ANNALS_FONT_SERIF,
      };
      // 解析层保留原始行（含缩进与 "- " 前缀），展示前去掉这些骨架标记。
      const bodyText = (d) => {
        const lines = Array.isArray(d.body) ? d.body : d.body ? [String(d.body)] : [];
        return lines.map((l) => String(l).trim()).filter((l) => l !== '').join('\n');
      };
      const itemText = (l) => String(l).replace(/^\s*-\s*/, '').trim();
      const linksBlock = (d) => {
        const rows = [];
        if (d.ref && d.ref.length) rows.push('出链 ref：' + d.ref.join('、'));
        if (d.supersedes && d.supersedes.length) rows.push('本条取代：' + d.supersedes.join('、'));
        if (d.supersededBy) rows.push('已被 ' + d.supersededBy.date + ' 第 ' + d.supersededBy.num + ' 条「' + d.supersededBy.title + '」取代');
        if (d.inRefs && d.inRefs.length) rows.push('被引用：' + d.inRefs.map((x) => x.date + ' 第 ' + x.num + ' 条').join('、'));
        if (!rows.length) return null;
        return h(
          'div',
          { style: { marginTop: 14, paddingTop: 10, borderTop: '1px solid ' + COLORS.line, fontSize: 13, color: COLORS.dim, lineHeight: 1.7 } },
          rows.map((t, i) => h('div', { key: i }, t)),
        );
      };

      if (err) return h('div', { style: { ...box, color: COLORS.danger } }, '日志加载失败：' + err);
      if (!tree) return h('div', { style: { ...box, color: COLORS.dim } }, '加载日志中…');

      const projectMatches = (value) => !projF || (projF === '__none__' ? !value : (value || '') === projF);
      const sessionMatches = (e) => scope !== 'self' || (!!tree.sessionRoot && e.session === tree.sessionRoot);
      const filteredDays = (tree.days || [])
        .map((d) => {
          const entries = entriesByDay && entriesByDay[d.date] ? entriesByDay[d.date] : [];
          return {
            ...d,
            entries: entries
              .filter((e) => projectMatches(e.project) && sessionMatches(e))
              .sort((a, b) => b.num - a.num),
          };
        })
        .filter((d) => (entriesByDay === null ? true : d.entries.length > 0));
      daysRef.current = filteredDays;
      // 左栏虚拟化的高度模型：标题按估算行数折行，渲染后以实测高度为准。
      const estimateTitleLines = (title, availPx) => {
        const perLine = Math.max(4, Math.floor(availPx / 14));
        let w = 0;
        for (const ch of String(title || '')) w += ch.charCodeAt(0) > 255 ? 1 : 0.55;
        return Math.min(2, Math.max(1, Math.ceil(w / perLine)));
      };
      const estimateRowHeight = (e, availPx) => {
        const lines = estimateTitleLines(e.title, availPx);
        // 标题行前有 24px 圆环（marginTop -2.2）：单行时它比一行字高 2.2px，两行时由文字行高决定。
        return 14 + Math.max(Math.ceil(lines * 19.6), 21.8);
      };
      const estimateDayHeight = (d, availPx) => {
        let h = 38;
        for (const e of d.entries) h += estimateRowHeight(e, availPx);
        return h;
      };
      // 左栏每行：列表内边距 24 + 行内边距 20 + 圆环 24 + 间距 8 = 76px 非文字宽度。
      const listAvail = Math.max(120, sideWidth - 24 - 20 - 24 - 8);
      if (dayHeightWidthRef.current !== sideWidth) {
        // 宽度变了，之前量到的高度全部作废。
        dayHeightWidthRef.current = sideWidth;
        dayHeightsRef.current.clear();
      }
      const listHeights = filteredDays.map((d) => dayHeightsRef.current.get(d.date) || estimateDayHeight(d, listAvail));
      const listPrefix = [0];
      for (const h of listHeights) listPrefix.push(listPrefix[listPrefix.length - 1] + h);
      listMetricsRef.current = { days: filteredDays, prefix: listPrefix, total: listPrefix[listPrefix.length - 1] };
      const listStart = Math.min(listRange.start, Math.max(0, filteredDays.length - 1));
      const listEnd = Math.min(filteredDays.length, Math.max(listStart + 1, listRange.end));
      const listTopPad = listPrefix[listStart] || 0;
      const listBottomPad = Math.max(0, (listPrefix[filteredDays.length] || 0) - (listPrefix[listEnd] || 0));

      const visibleDays = filteredDays.slice(startDay, startDay + windowDays);
      const visibleHits = (results || []).filter((hit) => (!tierF || hit.tier === tierF) && projectMatches(hit.project) && sessionMatches(hit));

      /** 右栏一个条目块：标题 + 逐行正文 + 链；全量数据没到时先占位。 */
      const entryBlock = (date, briefEntry) => {
        const full = (fullDays[date] || []).find((x) => x.num === briefEntry.num) || null;
        const e = full || briefEntry;
        const key = keyOf(date, e.num);
        const isActive = !!(active && active.date === date && active.num === e.num);
        const showBody = !!(full && bodyKeys.has(key));
        const editableEntry = !!(tree.editAvailable && e.fmt === 'v3');
        // 没展开正文时先撑出估算高度，等 IntersectionObserver 把块换进视口再渲染。
        const estHeight = full
          ? (full.bodyLines || []).length * 25 + (full.itemLines || []).length * 25 + 16
          : 40;
        return h(
          'div',
          {
            key,
            'data-annals-entry': key,
            style: {
              padding: narrow ? '20px 18px 22px' : '24px 36px 26px',
              borderBottom: '1px solid ' + COLORS.lineSoft,
              background: isActive ? COLORS.surfaceSoft : 'transparent',
              boxShadow: isActive ? 'inset 3px 0 0 ' + COLORS.accent : 'none',
              contentVisibility: 'auto',
              containIntrinsicSize: 'auto ' + Math.max(80, estHeight + 110) + 'px',
            },
          },
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 9, rowGap: 6, color: COLORS.dim, fontSize: 13, lineHeight: 1.4, marginBottom: 10 } },
            typeBadges(e),
            h('span', { style: { whiteSpace: 'nowrap' } }, '第 ' + e.num + ' 条'),
            e.time ? h('span', { style: { whiteSpace: 'nowrap' } }, String(e.time)) : null,
            e.project ? h('span', { style: { whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' } }, e.project) : null,
            h(
              'div',
              { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, flex: 'none' } },
              editableEntry
                ? h('button', {
                    type: 'button', disabled: !full, title: full ? '编辑标题、正文、子项、项目键' : '正文还在加载',
                    onClick: () => openEditEntry(full, date, 'edit'),
                    style: { padding: '5px 10px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 12, lineHeight: 1.4, fontFamily: 'inherit', cursor: full ? 'pointer' : 'default', opacity: full ? 1 : 0.4 },
                  }, '编辑')
                : null,
              editableEntry
                ? h('button', {
                    type: 'button', disabled: !full, title: full ? '删除后不补号、不改 id；头部引用自动清理，正文旧引用保留原文' : '正文还在加载',
                    onClick: () => openEditEntry(full, date, 'delete'),
                    style: { padding: '5px 10px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.danger, fontSize: 12, lineHeight: 1.4, fontFamily: 'inherit', cursor: full ? 'pointer' : 'default', opacity: full ? 1 : 0.4 },
                  }, '删除')
                : null,
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => quoteWholeEntry(full),
                  disabled: !full,
                  title: full ? '把整条日志引用进输入框' : '正文还在加载',
                  style: { flex: 'none', padding: '5px 12px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 12, fontWeight: 500, lineHeight: 1.4, fontFamily: 'inherit', cursor: full ? 'pointer' : 'default', opacity: full ? 1 : 0.45 },
                },
                '引用整条',
              ),
            ),
          ),
          h('div', { style: { fontFamily: ANNALS_FONT_SERIF, fontWeight: 400, marginBottom: 12, color: COLORS.label, fontSize: narrow ? 26 : 30, lineHeight: 1.2, letterSpacing: '-0.4px' } }, e.title || ''),
            showBody
              ? renderDetailLines(full)
              : h('div', {
                  'data-annals-placeholder': '',
                  style: { minHeight: estHeight, color: COLORS.dimSoft, fontSize: 14 },
                }, full ? '' : '正文加载中…'),
            showBody ? linksBlock(full) : null,
        );
      };

      const changeScope = (next) => {
        setScope(next);
        if (q) doSearch(q, searchSort, next);
      };
      const tabDefs = [['log', '日志'], ['search', '检索'], ['overview', '概览']];
      if (memoOn) tabDefs.push(['memo', '备忘录']);
      const scopeBtnStyle = (on) => ({
        padding: '6px 11px', border: 'none', background: on ? COLORS.surfaceCard : 'transparent',
        color: on ? COLORS.label : COLORS.dim, fontSize: 13, lineHeight: 1.4, fontFamily: 'inherit', cursor: 'pointer',
      });
      // 切到检索页时窄栏自动拉开抽屉（否则屏幕上是空的详情占位）；其余页签一律收起。
      const goTab = (id) => {
        setTab(id);
        setListOpen(narrow && id === 'search');
      };
      const drawerSideStyle = {
        position: 'absolute', left: 0, top: 0, bottom: 0, width: sideWidth, maxWidth: '85%', zIndex: 20,
        borderRight: '1px solid ' + COLORS.line, background: COLORS.surfaceSoft,
        display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, boxSizing: 'border-box',
        boxShadow: '4px 0 16px rgba(0,0,0,.28)',
      };
      const backdropEl = h('div', {
        'data-annals-drawer-backdrop': '',
        onClick: () => setListOpen(false),
        style: { position: 'absolute', inset: 0, zIndex: 15, background: 'rgba(0,0,0,.4)' },
      });
      // 宽栏时左列与右列之间的可拖动分界：两页签共用 sideWidth。
      const splitMax = viewW > 0 ? Math.min(SIDE_MAX, Math.max(SIDE_MIN, viewW - RIGHT_MIN)) : SIDE_MAX;
      const clampSide = (v) => Math.min(splitMax, Math.max(SIDE_MIN, Math.round(v)));
      const finishSplit = (ev) => {
        const d = splitDragRef.current;
        if (!d) return;
        splitDragRef.current = null;
        if (d.raf) cancelAnimationFrame(d.raf);
        setSplitDrag(false);
        if (typeof d.cur === 'number' && d.cur !== d.w) setSideWidth(d.cur);
        const root = rootRef.current;
        if (root && root.style) {
          root.style.userSelect = '';
          root.style.cursor = '';
        }
        if (ev && ev.currentTarget && typeof ev.currentTarget.releasePointerCapture === 'function') {
          try { ev.currentTarget.releasePointerCapture(ev.pointerId); } catch (e) { /* 已释放 */ }
        }
      };
      const splitterEl = narrow ? null : h(
        'div',
        {
          'data-annals-splitter': '',
          role: 'separator',
          'aria-orientation': 'vertical',
          'aria-valuenow': sideWidth,
          'aria-valuemin': SIDE_MIN,
          'aria-valuemax': splitMax,
          tabIndex: 0,
          title: '拖动调整左栏宽度（双击复位）',
          onPointerDown: (ev) => {
            if (ev.button !== 0) return;
            try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch (e) { /* 不支持捕获也能拖 */ }
            splitDragRef.current = { id: ev.pointerId, x: ev.clientX, w: sideWidth, cur: sideWidth, raf: 0 };
            setSplitDrag(true);
            const root = rootRef.current;
            if (root && root.style) {
              root.style.userSelect = 'none';
              root.style.cursor = 'col-resize';
            }
          },
          onPointerMove: (ev) => {
            const d = splitDragRef.current;
            if (!d || d.id !== ev.pointerId) return;
            // 拖动中不触发 React 渲染：每帧直接把新宽度写到两页的左列与分界线上。
            d.cur = clampSide(d.w + (ev.clientX - d.x));
            if (d.raf) return;
            d.raf = requestAnimationFrame(() => {
              d.raf = 0;
              if (splitDragRef.current !== d) return;
              const root = rootRef.current;
              if (!root || !root.querySelectorAll) return;
              const px = d.cur + 'px';
              root.querySelectorAll('[data-annals-left-col]').forEach((el) => {
                if (el.style) {
                  el.style.width = px;
                  el.style.flexBasis = px;
                }
              });
              root.querySelectorAll('[data-annals-splitter]').forEach((el) => {
                if (el.style) el.style.left = (d.cur - 4) + 'px';
                el.setAttribute('aria-valuenow', String(d.cur));
              });
            });
          },
          onPointerUp: finishSplit,
          onPointerCancel: finishSplit,
          onLostPointerCapture: finishSplit,
          onDoubleClick: () => setSideWidth(SIDE_DEFAULT),
          onPointerEnter: () => setSplitHover(true),
          onPointerLeave: () => setSplitHover(false),
          onFocus: () => setSplitHover(true),
          onBlur: () => setSplitHover(false),
          onKeyDown: (ev) => {
            let next = null;
            if (ev.key === 'ArrowLeft') next = sideWidth - 16;
            else if (ev.key === 'ArrowRight') next = sideWidth + 16;
            else if (ev.key === 'Home') next = SIDE_MIN;
            else if (ev.key === 'End') next = splitMax;
            if (next === null) return;
            ev.preventDefault();
            setSideWidth(clampSide(next));
          },
          style: { position: 'absolute', top: 0, bottom: 0, left: sideWidth - 4, width: 8, zIndex: 6, cursor: 'col-resize', touchAction: 'none', outline: 'none' },
        },
        h('div', { style: { position: 'absolute', top: 0, bottom: 0, left: 3, width: 2, background: splitDrag || splitHover ? COLORS.accent : 'transparent', borderRadius: 1, pointerEvents: 'none' } }),
      );
      const drawerHead = (title) => h(
        'div',
        { style: { flex: 'none', display: 'flex', alignItems: 'center', gap: 6, padding: '8px 10px', borderBottom: '1px solid ' + COLORS.line, color: COLORS.label, fontSize: 12, fontWeight: 600 } },
        title,
        h('span', { style: { marginLeft: 'auto' } }),
        h('button', {
          type: 'button', 'aria-label': '关闭' + title, onClick: () => setListOpen(false),
          style: { padding: '2px 8px', borderRadius: 6, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 12, lineHeight: 1.4, fontFamily: 'inherit', cursor: 'pointer' },
        }, '×'),
      );
      const topBar = h(
        'div',
        { 'data-annals-tabs': '', style: { flex: 'none', display: 'flex', alignItems: 'center', gap: 3, padding: '10px 18px', background: COLORS.canvas, borderBottom: '1px solid ' + COLORS.line, boxSizing: 'border-box' } },
        narrow && (activeTab === 'log' || activeTab === 'search')
          ? h('button', {
              type: 'button', 'data-annals-drawer-toggle': '', 'aria-expanded': listOpen ? 'true' : 'false',
              onClick: () => setListOpen((v) => !v),
              style: {
                flex: 'none', marginRight: 6, padding: '6px 11px', borderRadius: 8,
                border: '1px solid ' + COLORS.line, background: listOpen ? COLORS.surfaceCard : COLORS.canvas,
                color: COLORS.label, fontSize: 13, lineHeight: 1.4, fontFamily: 'inherit', cursor: 'pointer',
              },
            }, activeTab === 'search' ? '☰ 搜索' : '☰ 列表')
          : null,
        tabDefs.map(([id, label]) => h(
          'button',
          { key: id, type: 'button', 'data-annals-tab': id, 'aria-pressed': activeTab === id, onClick: () => goTab(id),
            style: { padding: '7px 14px', borderRadius: 8, border: '1px solid transparent', background: activeTab === id ? COLORS.surfaceCard : 'transparent', color: activeTab === id ? COLORS.label : COLORS.dim, fontSize: 14, fontWeight: activeTab === id ? 600 : 400, fontFamily: 'inherit', cursor: 'pointer' } },
          label,
        )),
        h('div', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 } },
          tree.editAvailable && sid && activeTab !== 'memo'
            ? h('button', { type: 'button', onClick: () => openCreateEntry(), title: '新建一条日志（只能追加到所选日期末尾）',
                style: { padding: '6px 12px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 13, fontFamily: 'inherit', cursor: 'pointer' } }, '＋ 写日志')
            : null,
          activeTab !== 'overview' && activeTab !== 'memo'
            ? h('div', { style: { display: 'inline-flex', border: '1px solid ' + COLORS.line, borderRadius: 8, overflow: 'hidden' } },
                [['self', '本会话'], ['all', '全部']].map(([id, label]) => h(
                  'button', { key: id, type: 'button', 'aria-pressed': scope === id, disabled: id === 'self' && !tree.sessionRoot, title: id === 'self' ? '只看当前会话及其子代理写下的日志' : '看全部会话的日志', onClick: () => changeScope(id), style: { ...scopeBtnStyle(scope === id), opacity: id === 'self' && !tree.sessionRoot ? 0.4 : 1, cursor: id === 'self' && !tree.sessionRoot ? 'default' : 'pointer' } }, label,
                )),
              )
            : null,
        ),
      );
      const miniChipStyle = (on) => ({ flex: 'none', whiteSpace: 'nowrap', padding: '5px 9px', borderRadius: 7, border: '1px solid transparent', background: on ? COLORS.surfaceCard : 'transparent', color: on ? COLORS.label : COLORS.dim, fontSize: 12, lineHeight: 1.4, fontFamily: 'inherit', cursor: 'pointer' });
      const searchInputStyle = { flex: 1, minWidth: 0, boxSizing: 'border-box', padding: '9px 11px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 13, lineHeight: 1.4, fontFamily: 'inherit', outline: 'none' };
      const searchHits = visibleHits.map((hit) => {
        const selected = selectedHit && selectedHit.date === hit.date && selectedHit.num === hit.num;
        const excerpt = hit.snippet || '（无正文）';
        return h(
          'div',
          { key: hit.date + '#' + hit.num, 'data-annals-search-hit': hit.date + '#' + hit.num, onClick: () => openDetail(hit),
            style: { padding: '9px 8px', borderRadius: 8, cursor: 'pointer', background: selected ? COLORS.surfaceCard : 'transparent', boxShadow: selected ? 'inset 3px 0 0 ' + COLORS.accent : 'none', marginBottom: 1, contentVisibility: 'auto', containIntrinsicSize: 'auto 76px' } },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
            typeRing(hit),
            h('div', { style: rowTitleStyle, title: hit.title || '' }, hit.title || ''),
          ),
          h('div', { style: { color: COLORS.dim, fontSize: 12, lineHeight: 1.5, marginTop: 3, paddingLeft: 32, whiteSpace: 'nowrap' } },
            hit.date + (hit.session ? ' · 有会话' : ''),
          ),
          h('div', { style: { ...excerptStyle, color: hit.snippet ? COLORS.body : COLORS.dimSoft, paddingLeft: 32 }, title: excerpt }, excerpt),
        );
      });
      const detailSection = (() => {
        const emptyPad = narrow ? '24px 18px' : '44px 40px';
        if (!selectedHit) return h('div', { style: { padding: emptyPad, color: COLORS.dim, fontSize: 14 } }, narrow ? '点上方「☰ 搜索」打开检索列表，选一条查看全文。' : '从左侧选一条日志查看全文。');
        if (detailLoading) return h('div', { style: { padding: emptyPad, color: COLORS.dim, fontSize: 14 } }, '正文加载中…');
        if (detailErr) return h('div', { style: { padding: emptyPad, color: COLORS.danger, fontSize: 14 } }, '读取失败：' + detailErr);
        if (!detail) return h('div', { style: { padding: emptyPad, color: COLORS.dim, fontSize: 14 } }, '等待正文…');
        return h(
          'div',
          { 'data-annals-search-detail': '', style: { padding: narrow ? '20px 18px 44px' : '28px 38px 52px', maxWidth: 1040 } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 9, rowGap: 6, color: COLORS.dim, fontSize: 13, marginBottom: 12 } },
            typeBadges(detail),
            h('span', { style: { whiteSpace: 'nowrap' } }, String(detail.date) + ' · 第 ' + detail.num + ' 条' + (detail.time ? ' · ' + detail.time : '')),
            detail.project ? h('span', { style: { whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' } }, detail.project) : null,
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 6, flex: 'none' } },
              tree.editAvailable && detail.fmt === 'v3' ? h('button', { type: 'button', onClick: () => openEditEntry(detail, detail.date, 'edit'), style: { padding: '5px 10px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer' } }, '编辑') : null,
              tree.editAvailable && detail.fmt === 'v3' ? h('button', { type: 'button', onClick: () => openEditEntry(detail, detail.date, 'delete'), style: { padding: '5px 10px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.danger, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer' } }, '删除') : null,
              h('button', { type: 'button', onClick: () => quoteWholeEntry(detail), style: { padding: '5px 12px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 12, fontFamily: 'inherit', cursor: 'pointer' } }, '引用整条'),
            ),
          ),
          h('div', { style: { fontFamily: ANNALS_FONT_SERIF, fontWeight: 400, marginBottom: 14, color: COLORS.label, fontSize: narrow ? 26 : 30, lineHeight: 1.2, letterSpacing: '-0.4px' } }, detail.title || ''),
          renderDetailLines(detail),
          linksBlock(detail),
        );
      })();
      const searchPane = h(
        'div',
        { 'data-annals-search': '', style: { display: activeTab === 'search' ? 'flex' : 'none', flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative', contain: 'layout paint' } },
        narrow && listOpen ? backdropEl : null,
        h('div', { 'data-annals-left-col': '', style: narrow ? { ...drawerSideStyle, display: listOpen ? 'flex' : 'none' } : { width: sideWidth, flex: '0 0 ' + sideWidth + 'px', borderRight: '1px solid ' + COLORS.line, background: COLORS.surfaceSoft, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, boxSizing: 'border-box', contain: 'layout paint' } },
          narrow ? drawerHead('搜索日志') : null,
          h('div', { style: { flex: 'none', padding: '16px 14px 12px', borderBottom: '1px solid ' + COLORS.lineSoft } },
            h('div', { style: { display: 'flex', gap: 6 } },
              h('input', { value: searchText, placeholder: '搜日志…  "短语" -排除 A OR B', onChange: (ev) => setSearchText(ev.currentTarget.value), onKeyDown: (ev) => { if (ev.key === 'Enter') doSearch(ev.currentTarget.value, searchSort, scope); }, style: searchInputStyle }),
              h('button', { type: 'button', onClick: () => doSearch(searchText, searchSort, scope), style: { flex: 'none', padding: '8px 13px', borderRadius: 8, border: 'none', background: COLORS.accent, color: COLORS.onAccent, fontSize: 13, fontFamily: 'inherit', cursor: 'pointer' } }, '检索'),
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 9, flexWrap: 'wrap' } },
              [['', '全部', '不限档位'], ['A', '短', 'A 档：≤600 字'], ['B', '中', 'B 档：601–1500 字'], ['C', '长', 'C 档：>1500 字']].map(([t, label, tip]) => h('button', { key: 'st' + t, type: 'button', title: tip, 'aria-pressed': tierF === t, onClick: () => setTierF(t), style: miniChipStyle(tierF === t) }, label)),
              h('select', { value: searchSort, onChange: (ev) => { const v = ev.currentTarget.value; setSearchSort(v); if (q) doSearch(q, v, scope); }, title: '排序方式', style: { marginLeft: 'auto', padding: '5px 7px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.dim, fontSize: 12, fontFamily: 'inherit' } },
                h('option', { value: 'relevance' }, '相关度'), h('option', { value: 'date' }, '时间'), h('option', { value: 'length' }, '长度'),
              ),
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 7, flexWrap: 'wrap' } },
              tree.projects && tree.projects.length
                ? h('select', { value: projF, onChange: (ev) => setProjF(ev.currentTarget.value), title: '按项目筛选', style: { maxWidth: 140, padding: '5px 7px', borderRadius: 7, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.dim, fontSize: 12, fontFamily: 'inherit' } },
                    h('option', { value: '' }, '全部项目'), tree.projects.map((p) => { const value = p.key || '__none__'; return h('option', { key: value, value }, (p.key || '（无项目）') + ' (' + p.count + ')'); }),
                  )
                : null,
              h('span', { style: { fontSize: 12, color: COLORS.dim } },
                q
                  ? (searchBusy ? '检索中…' : searchErr ? '检索失败' : '命中 ' + searchTotal + ' 条' + (visibleHits.length !== searchTotal ? ' · 筛选后 ' + visibleHits.length + ' 条' : '') + (searchTruncated ? ' · 只显示前 100 条' : ''))
                  : '支持 "短语"、-排除、OR。',
              ),
            ),
          ),
          h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 10px 14px', overflowAnchor: 'none', contain: 'layout paint' } },
            searchErr ? h('div', { style: { color: COLORS.danger, fontSize: 13, padding: '10px 6px' } }, searchErr) : null,
            q
              ? results === null || searchBusy
                ? h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '10px 6px' } }, searchBusy ? '检索中…' : '未检索')
                : visibleHits.length === 0
                  ? h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '10px 6px' } }, '没有匹配的日志')
                  : searchHits
              : h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '10px 6px', lineHeight: 1.7 } }, '输入关键词后回车。引号包住是精确短语；-词 排除；A OR B 任一命中；其余词都要命中。'),
          ),
        ),
        splitterEl,
        h('div', { style: { flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto', background: COLORS.canvas, contain: 'layout paint', overflowAnchor: 'none' } }, detailSection),
      );
      const editorInputStyle = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 14, lineHeight: 1.5, fontFamily: 'inherit', outline: 'none' };
      const editorFieldLabel = { display: 'block', marginBottom: 5, color: COLORS.dim, fontSize: 12 };
      // React 可能在事件处理返回后才执行 updater；先把值读出来，不能把 ev.currentTarget 留到 updater 里。
      const onEditorField = (key) => (ev) => {
        const value = ev.currentTarget.value;
        setEditor((prev) => (prev ? { ...prev, [key]: value, error: '' } : prev));
      };
      const onEditorTypeToggle = (value) => setEditor((prev) => {
        if (!prev) return prev;
        const current = Array.isArray(prev.type) ? prev.type : [];
        return { ...prev, type: current.includes(value) ? current.filter((x) => x !== value) : [...current, value], error: '' };
      });
      const editorModal = editor
        ? h(
            'div',
            { style: { position: 'absolute', inset: 0, zIndex: 30, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, boxSizing: 'border-box' } },
            h(
              'div',
              { role: 'dialog', 'aria-modal': 'true', style: { width: 680, maxWidth: '100%', maxHeight: '100%', overflow: 'auto', boxSizing: 'border-box', padding: 22, borderRadius: 12, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, boxShadow: '0 12px 38px rgba(0,0,0,.4)', fontFamily: ANNALS_FONT_SANS } },
              h('div', { style: { fontSize: 21, fontFamily: ANNALS_FONT_SERIF } }, editor.mode === 'create' ? '新建日志' : editor.mode === 'edit' ? '编辑日志' : editor.deleteWholeDay ? (editor.confirmDeleteDay ? '再次确认：删除整天日志' : '删除当天唯一一条') : '删除日志'),
              h('div', { style: { color: COLORS.dim, fontSize: 12, lineHeight: 1.65, marginTop: 5, marginBottom: 14 } },
                editor.mode === 'create' ? '追加到所选日期的末尾，不插入到中间；事件类型至少选一类，时间、档位、id 与锚点由系统管理，提交后自动跑生成器校验并提交日志仓。'
                  : editor.mode === 'edit' ? '只改标题、正文、子项、项目键、事件类型；写入时刻、档位、引用由系统管理，id 保持不变。' + (editor.date + ' · 第 ' + editor.num + ' 条')
                    : editor.deleteWholeDay
                      ? (editor.confirmDeleteDay
                          ? '再次确认：当天只有这一条，确认后会删除当天整份日志文件（不是只删这一条）；历史仍可从日志仓的 git 里找回。' + (editor.date + ' · 第 ' + editor.num + ' 条')
                          : '当天只有这一条。继续后会再确认一次；确认删除会移除当天整份日志文件，不是只删这一条。' + (editor.date + ' · 第 ' + editor.num + ' 条'))
                      : '删除后后续条目不补号、id 不变；头部悬空引用自动清理，正文旧引用保留原文，手写的「第 N 条」不改。' + (editor.date + ' · 第 ' + editor.num + ' 条'),
              ),
              editor.mode === 'delete'
                ? h('div', { style: { padding: '12px 14px', borderRadius: 8, background: COLORS.surfaceSoft, fontSize: 14, lineHeight: 1.6 } }, editor.title || '（无标题）')
                : h('div', null,
                    editor.mode === 'create'
                      ? h('div', { style: { marginBottom: 12 } },
                          h('label', { style: editorFieldLabel }, '日期（YYYY-MM-DD）'),
                          h('input', { type: 'date', value: editor.date, onChange: onEditorField('date'), style: editorInputStyle }),
                        )
                      : null,
                    h('div', { style: { marginBottom: 12 } },
                      h('label', { style: editorFieldLabel }, '事件类型（至少选一类，可多选）'),
                      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                        ENTRY_TYPE_OPTIONS.map((value) => {
                          const on = Array.isArray(editor.type) && editor.type.includes(value);
                          return h('label', {
                            key: 'editor-type-' + value,
                            style: {
                              display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 10px',
                              borderRadius: 8, border: '1px solid ' + (on ? COLORS.accent : COLORS.line),
                              background: on ? COLORS.surfaceSoft : COLORS.canvas,
                              color: on ? COLORS.label : COLORS.dim, fontSize: 13, cursor: 'pointer', userSelect: 'none',
                            },
                          },
                            h('input', {
                              type: 'checkbox', checked: on, onChange: () => onEditorTypeToggle(value),
                              style: { margin: 0, accentColor: COLORS.accent },
                            }),
                            value,
                          );
                        }),
                      ),
                    ),
                    h('div', { style: { marginBottom: 12 } },
                      h('label', { style: editorFieldLabel }, '标题'),
                      h('input', { value: editor.title, onChange: onEditorField('title'), style: editorInputStyle }),
                    ),
                    h('div', { style: { marginBottom: 12 } },
                      h('label', { style: editorFieldLabel }, '正文（每行一段）'),
                      h('textarea', { value: editor.body, onChange: onEditorField('body'), style: { ...editorInputStyle, minHeight: 170, resize: 'vertical' } }),
                    ),
                    h('div', { style: { marginBottom: 12 } },
                      h('label', { style: editorFieldLabel }, '子项（每行一个，不含 - 前缀；可留空）'),
                      h('textarea', { value: editor.items, onChange: onEditorField('items'), style: { ...editorInputStyle, minHeight: 88, resize: 'vertical' } }),
                    ),
                    h('div', { style: { marginBottom: 12 } },
                      h('label', { style: editorFieldLabel }, '项目键（可留空）'),
                      h('input', { value: editor.project, onChange: onEditorField('project'), style: editorInputStyle }),
                    ),
                  ),
              editor.error ? h('div', { style: { color: COLORS.danger, fontSize: 13, lineHeight: 1.6, marginTop: 8, wordBreak: 'break-word' } }, editor.error) : null,
              h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 } },
                h('button', { type: 'button', disabled: editor.busy, onClick: () => setEditor(null), style: { padding: '8px 16px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: 'transparent', color: COLORS.label, fontSize: 13, fontFamily: 'inherit', cursor: editor.busy ? 'default' : 'pointer' } }, '取消'),
                h('button', { type: 'button', disabled: editor.busy, onClick: saveEditor, style: { padding: '8px 16px', borderRadius: 8, border: 'none', background: editor.mode === 'delete' ? COLORS.danger : COLORS.accent, color: COLORS.onAccent, fontSize: 13, fontFamily: 'inherit', cursor: editor.busy ? 'default' : 'pointer', opacity: editor.busy ? 0.6 : 1 } }, editor.busy ? '处理中…' : editor.mode === 'delete' ? (editor.deleteWholeDay ? (editor.confirmDeleteDay ? '确认删除整个文件' : '继续') : '确认删除') : editor.mode === 'create' ? '新建' : '保存'),
              ),
            ),
          )
        : null;
      const overviewPane = activeTab === 'overview'
        ? h(AnnalsOverview, { c: COLORS, version: tree.version, sessionId: sid })
        : null;
      // 备忘录页签常驻挂载（仅开启时），用 display 控显隐，切走再回来草稿仍在。
      const memoPane = memoOn
        ? h('div', {
            'data-annals-memo-wrap': '',
            style: { display: activeTab === 'memo' ? 'flex' : 'none', flex: 1, minHeight: 0, overflow: 'hidden' },
          }, h(AnnalsMemoPane, { c: COLORS, sid, onQuote: applyQuote, flash }))
        : null;

      return h(
        'div',
        { 'data-annals-view': '', 'data-annals-theme': colorScheme, ref: rootRef, style: { position: 'relative', display: 'flex', flexDirection: 'column', height: viewH || '100%', minHeight: 0, overflow: 'hidden', isolation: 'isolate', background: COLORS.canvas, color: COLORS.label, fontFamily: ANNALS_FONT_SANS, colorScheme } },
        topBar,
        h(
          'div',
          { 'data-annals-log-pane': '', style: { display: activeTab === 'log' ? 'flex' : 'none', flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative', contain: 'layout paint' } },
        narrow && listOpen ? backdropEl : null,
        h(
          'div',
          {
            'data-annals-left-col': '',
            style: narrow ? { ...drawerSideStyle, display: listOpen ? 'flex' : 'none' } : {
              width: sideWidth,
              flex: '0 0 ' + sideWidth + 'px',
              borderRight: '1px solid ' + COLORS.line,
              background: COLORS.surfaceSoft,
              display: 'flex',
              flexDirection: 'column',
              minWidth: 0,
              minHeight: 0,
              boxSizing: 'border-box',
              contain: 'layout paint',
            },
          },
          narrow ? drawerHead('日志列表') : null,
          h(
            'div',
            { style: { flex: 'none', padding: '18px 16px 14px', borderBottom: '1px solid ' + COLORS.lineSoft } },
            h('input', {
              value: searchText,
              placeholder: '搜索日志…（回车去检索页）',
              onChange: (ev) => setSearchText(ev.currentTarget.value),
              onKeyDown: (ev) => {
                if (ev.key === 'Enter') { doSearch(ev.currentTarget.value); goTab('search'); }
              },
              style: { width: '100%', boxSizing: 'border-box', padding: '10px 14px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 14, lineHeight: 1.4, outline: 'none' },
            }),
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 3, rowGap: 6, marginTop: 12 } },
              tree.projects && tree.projects.length
                ? h(
                    'select',
                    {
                      value: projF,
                      onChange: (ev) => setProjF(ev.currentTarget.value),
                      title: '按项目筛选',
                      style: { marginLeft: 'auto', width: 88, flex: 'none', padding: '6px 10px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.dim, fontSize: 13, lineHeight: 1.4 },
                    },
                    h('option', { value: '' }, '项目 ▾'),
                    tree.projects.map((p) => {
                      const value = p.key || '__none__';
                      return h('option', { key: value, value }, (p.key || '（无项目）') + ' (' + p.count + ')');
                    }),
                  )
                : null,
            ),
          ),
          h(
            'div',
            {
              'data-annals-list': '',
              ref: listRef,
              onScroll: () => {
                const box = listRef.current;
                if (!box) return;
                const ui = mem.ui || (mem.ui = {});
                ui.scrollTop = box.scrollTop;
                if (listRafRef.current) return;
                listRafRef.current = requestAnimationFrame(() => {
                  listRafRef.current = 0;
                  const el = listRef.current;
                  if (!el) return;
                  const next = computeListRange(el.scrollTop, el.clientHeight);
                  setListRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
                });
              },
              style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '2px 12px 12px', overflowAnchor: 'none', contain: 'layout paint' },
            },
            entriesByDay === null || loadingEntries
              ? h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '4px 8px' } }, '加载条目中…')
                : dayErr
                  ? h('div', { style: { color: COLORS.danger, fontSize: 12, padding: '4px 8px' } }, '条目加载失败：' + dayErr)
                  : filteredDays.length === 0
                    ? h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '4px 8px' } }, '没有匹配的日志')
                    : [
                        h('div', { key: 'list-top-pad', 'data-annals-list-top': '', style: { height: listTopPad, flex: 'none' } }),
                        filteredDays.slice(listStart, listEnd).map((d) =>
                          h(
                            'div',
                            { key: d.date, 'data-annals-day': d.date },
                            h(
                              'div',
                              { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '18px 4px 6px', color: COLORS.dim, fontSize: 12, fontWeight: 500, letterSpacing: '1.2px' } },
                              dayLabel(d.date),
                              h('span', { style: { color: COLORS.dimSoft, fontSize: 12, fontWeight: 400, letterSpacing: 0 } }, d.entries.length + ' 条'),
                            ),
                            h(
                              'div',
                              { style: { marginLeft: 0, paddingLeft: 0 } },
                              d.entries.map((e) =>
                                h(
                                  'div',
                                  {
                                    key: e.num,
                                    'data-annals-row': d.date + '#' + e.num,
                                    ref: (el) => {
                                      const k = d.date + '#' + e.num;
                                      if (el) rowRefs.current[k] = el;
                                      else delete rowRefs.current[k];
                                    },
                                    style: rowStyle(active && active.date === d.date && active.num === e.num),
                                    onClick: () => jumpTo(d.date, e.num),
                                  },
                                  typeRing(e),
                                  h('div', { style: rowTitleStyle, title: e.title || '' }, e.title || ''),
                                ),
                              ),
                            ),
                          ),
                        ),
                        h('div', { key: 'list-bottom-pad', 'data-annals-list-bottom': '', style: { height: listBottomPad, flex: 'none' } }),
                      ],
          ),
        ),
        splitterEl,
        h(
          'div',
          {
            'data-annals-stream': '',
            ref: streamRef,
            onScroll: onStreamScroll,
            style: { flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto', position: 'relative', boxSizing: 'border-box', background: COLORS.canvas, overflowAnchor: 'none', contain: 'layout paint' },
          },
          visibleDays.map((d) =>
            h(
              'div',
              { key: d.date, 'data-annals-day': d.date },
              h(
                'div',
                { style: dayHeadStyle },
                dayLabel(d.date),
                h('span', { style: { color: COLORS.dim, fontSize: 12, fontWeight: 400, fontFamily: ANNALS_FONT_SANS, letterSpacing: 0 } }, d.entries.length + ' 条'),
              ),
              d.entries.map((e) => entryBlock(d.date, e)),
            ),
          ),
          h(
            'div',
            { style: { padding: narrow ? '18px 18px 48px' : '18px 32px 48px', color: COLORS.dimSoft, fontSize: 12, borderTop: '1px solid ' + COLORS.lineSoft } },
            streamLoading
              ? '加载更多…'
              : startDay + visibleDays.length >= filteredDays.length
                ? '已经到底了'
                : startDay > 0
                  ? '下面还有更早的；往上滑可回到更新的日志'
                  : '继续下滑加载更早的日志',
          ),
        ),
        ),
        searchPane,
        overviewPane,
        memoPane,
        activeTab === 'log' && quotePos
          ? h(
              'button',
              {
                type: 'button',
                onMouseDown: (ev) => { ev.preventDefault(); },
                onClick: () => {
                  const pending = quoteRef.current;
                  if (!pending) return;
                  const entry = pending.date ? (fullDaysRef.current[pending.date] || []).find((x) => x.num === pending.num) : null;
                  if (!entry) {
                    flash('这一条还没加载完，稍后再试');
                    return;
                  }
                  applyQuote(buildQuote(entry, pending.n1, pending.n2, pending.text));
                  quoteRef.current = null;
                  setQuotePos(null);
                  const sel = window.getSelection ? window.getSelection() : null;
                  try { if (sel) sel.removeAllRanges(); } catch { /* 忽略 */ }
                },
                style: {
                  position: 'absolute',
                  left: quotePos.x,
                  top: quotePos.y,
                  transform: 'translateX(-50%)',
                  zIndex: 6,
                  minHeight: 30,
                  padding: '6px 14px',
                  borderRadius: 8,
                  border: '1px solid ' + COLORS.accent,
                  background: COLORS.accent,
                  color: COLORS.onAccent,
                  fontSize: 13,
                  fontWeight: 500,
                  lineHeight: 1.4,
                  fontFamily: 'inherit',
                  cursor: 'pointer',
                  boxShadow: '0 2px 8px rgba(0,0,0,.28)',
                },
              },
              '引用',
            )
          : null,
        notice
          ? h(
              'div',
              { style: { position: 'absolute', right: 16, bottom: 12, zIndex: 7, padding: '4px 10px', borderRadius: 8, background: COLORS.label, color: COLORS.canvas, fontSize: 12, pointerEvents: 'none' } },
              notice,
            )
          : null,
        editorModal,
      );
    }

    /**
     * 会话标题栏的小开关：只控制当前会话要不要记日志。
     * 状态由 Host 持久化；读不到状态、写工具关闭或会话无工作区时整个按钮隐藏，
     * 避免给出点不动的假按钮。这里不碰工具表、不注入提示，所以不会抖前缀缓存。
     */
    function AnnalsMuteButton(props) {
      const sid = props && props.sessionId ? String(props.sessionId) : '';
      const [view, setView] = React.useState({ available: false, muted: false, loaded: false });
      const [busy, setBusy] = React.useState(false);
      const [hover, setHover] = React.useState(false);
      const [error, setError] = React.useState('');

      React.useEffect(() => {
        let alive = true;
        setError('');
        if (!sid) {
          setView({ available: false, muted: false, loaded: false });
          return undefined;
        }
        fetch('/annals/api/mute?session=' + encodeURIComponent(sid))
          .then((r) => r.json())
          .then((payload) => {
            if (!alive) return;
            const available = !!(payload && payload.available === true);
            setView({ available, muted: available && payload.muted === true, loaded: true });
          })
          .catch(() => {
            if (alive) setView({ available: false, muted: false, loaded: true });
          });
        return () => { alive = false; };
      }, [sid]);

      if (!sid || !view.available) return null;

      const toggle = () => {
        if (busy) return;
        const next = !view.muted;
        setBusy(true);
        fetch('/annals/api/mute', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: sid, muted: next }),
        })
          .then((r) => r.json().then((payload) => ({ ok: r.ok, payload })))
          .then(({ ok, payload }) => {
            if (!ok || !payload || typeof payload.muted !== 'boolean') {
              throw new Error((payload && payload.error) || '保存失败');
            }
            setView({ available: payload.available !== false, muted: payload.muted, loaded: true });
            setError('');
          })
          .catch((e) => {
            setError(String((e && e.message) || e || '保存失败'));
          })
          .finally(() => { setBusy(false); });
      };

      const label = view.muted
        ? 'annals：本会话写日志已暂停，点击恢复'
        : 'annals：本会话写日志已开启，点击暂停';
      const iconColor = view.muted
        ? 'var(--dsw-alias-label-tertiary, #8f8f8f)'
        : 'var(--dsw-alias-label-secondary, #9a9a9a)';

      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', minWidth: 0 } },
        h(
          'button',
          {
            type: 'button',
            'aria-label': label,
            'aria-pressed': view.muted,
            title: error ? label + '（' + error + '）' : label,
            disabled: busy,
            onClick: toggle,
            onMouseEnter: () => setHover(true),
            onMouseLeave: () => setHover(false),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '28px',
              height: '28px',
              padding: 0,
              borderRadius: '7px',
              border: '1px solid transparent',
              background: hover && !busy ? 'var(--dsw-alias-bg-hover, rgba(127,127,127,.12))' : 'transparent',
              color: iconColor,
              opacity: view.muted ? 0.62 : 1,
              cursor: busy ? 'wait' : 'pointer',
              transition: 'background .12s ease, color .12s ease, opacity .12s ease',
            },
          },
          h(
            'svg',
            {
              width: 16,
              height: 16,
              viewBox: '0 0 24 24',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.7,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': 'true',
              style: { display: 'block', pointerEvents: 'none' },
            },
            h('rect', { x: 5, y: 3, width: 14, height: 18, rx: 2 }),
            h('path', { d: 'M8.5 8h7M8.5 12h7M8.5 16h4' }),
            view.muted ? h('path', { d: 'M3.5 3.5l17 17' }) : null,
          ),
        ),
        error
          ? h('span', {
              role: 'status',
              title: error,
              style: { fontSize: '11px', color: 'var(--dsw-alias-danger, #e5484d)', whiteSpace: 'nowrap' },
            }, '保存失败')
          : null,
      );
    }

    return {
      // `remote.settings` 必须逐级声明：Cordis 的 inject 不做嵌套展开。
      inject: ['slots', 'remote', 'remote.settings', 'theme'],
      apply(ctx) {
        api = ctx.remote && ctx.remote.settings ? ctx.remote.settings : null;

        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                { name: 'settings.section', id: SECTION_ID, order: 55, label: 'annals设置' },
                AnnalsPage,
              ),
            ),
          'annals: settings page',
        );

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.view', () =>
              ctx.slots.register(
                { name: 'conversation.view', id: 'annals-log', order: 15, label: 'annals' },
                AnnalsLogView,
              ),
            ),
          'annals: log view',
        );

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.session.header.utilities', () =>
              ctx.slots.register(
                { name: 'conversation.session.header.utilities', id: 'annals-mute', order: 90, label: 'annals 写日志开关' },
                AnnalsMuteButton,
              ),
            ),
          'annals: mute switch',
        );
      },
    };
  },
});
