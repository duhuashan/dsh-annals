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
        key: 'supplement',
        default: false,
        kind: 'boolean',
        title: '高级补漏',
        description: '默认关闭：只认 DSH 官方变更清单与 present 交付。开启后额外按「命令点名的绝对路径是否真的变了」补官方清单盲区，并比较当前实例的环境文件快照（当前 profile 配置/插件清单与本地插件源码）。',
      },
      {
        key: 'probe',
        default: false,
        kind: 'boolean',
        title: '检索记录',
        description: '默认关闭。开启后每次 AI 调用插件检索工具会记录到 日志\\annals-probe.jsonl，用于排查为什么搜不到。可以在配置文件里修改。',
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
    const LOG_FIELDS = FIELDS.filter((field) => field.key === 'enabled' || field.key === 'probe' || field.key === 'supplement');
    const PERSONA_SWITCH_FIELD = FIELDS.find((field) => field.key === 'persona');

    /** 从界面隐藏、但仍可在配置文件中修改的字段（默认全为 true）。 */
    const HIDDEN_FIELDS = [
      'skill', 'section', 'reminder', 'initTool', 'skipSubagents',
      'envReminder', 'queryTool', 'linksTool',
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

    /** 「annals」View：只读浏览 日志 目录（日期分组 → 条目 → 正文）。数据走 Host /annals/api。 */
    function AnnalsLogView(props) {
      // 跟随宿主明暗：只看 active.colorScheme，不判断 preference / 主题 id。
      const colorScheme = typeof props.useTheme === 'function'
        ? props.useTheme((s) => (s && s.active ? s.active.colorScheme : 'dark'))
        : 'dark';
      const COLORS = ANNALS_PALETTES[colorScheme === 'light' ? 'light' : 'dark'];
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
      const [tierF, setTierF] = React.useState(savedUi.tierF || '');
      const [projF, setProjF] = React.useState(savedUi.projF || '');
      const [viewH, setViewH] = React.useState(0);
      const [quotePos, setQuotePos] = React.useState(null);
      const [notice, setNotice] = React.useState('');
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

      // 一次请求拿全日期表 + 每天条目标题；带 since= 让服务端在数据没变时早返回。
      // 有缓存时先用缓存渲染，后台校验，只有版本变了才替换 —— 不闪、不丢状态。
      React.useEffect(() => {
        let alive = true;
        const since = mem.data && mem.data.version ? mem.data.version : '';
        if (!mem.data) setLoadingEntries(true);
        fetch(withSid('/annals/api/briefs' + (since ? '?since=' + encodeURIComponent(since) : '')))
          .then((r) => r.json())
          .then((payload) => {
            if (!alive || !payload || payload.error || payload.unchanged) return;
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
                days: Array.isArray(payload.days) ? payload.days : [],
                projects: payload.projects || [],
                tiers: payload.tiers || {},
                totalEntries: payload.totalEntries || 0,
                fileCount: payload.fileCount || 0,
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
      }, []);

      // 把筛选 / 搜索 / 当前位置写回缓存，下一次挂载原样恢复。
      React.useEffect(() => {
        const ui = mem.ui || (mem.ui = {});
        ui.q = q;
        ui.searchText = searchText;
        ui.results = results;
        ui.tierF = tierF;
        ui.projF = projF;
        ui.active = active;
        ui.windowDays = windowDays;
        ui.startDay = startDay;
      }, [q, searchText, results, tierF, projF, active, windowDays, startDay]);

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
      };
      const doSearch = (text) => {
        const term = String(text || '').trim();
        setQ(term);
        if (!term) {
          setResults(null);
          return;
        }
        fetch(withSid('/annals/api/search?q=' + encodeURIComponent(term) + '&limit=50'))
          .then((r) => r.json())
          .then((data) => setResults(data.hits || []))
          .catch((e) => setErr(String((e && e.message) || e)));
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
      React.useEffect(() => {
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
      }, [tree, entriesByDay, tierF, projF, startDay, windowDays, fullDays]);

      // 右栏滚到哪一天，左栏就把那一行带进视野（不然跳转完还得自己找）。
      React.useEffect(() => {
        if (!active) return;
        const el = rowRefs.current[keyOf(active.date, active.num)];
        const box = listRef.current;
        if (!el || !box) return;
        const r = el.getBoundingClientRect();
        const b = box.getBoundingClientRect();
        if (r.top < b.top + 8) box.scrollTop -= b.top + 8 - r.top;
        else if (r.bottom > b.bottom - 8) box.scrollTop += r.bottom - b.bottom + 8;
      }, [active]);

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
      }, [tree, entriesByDay, tierF, projF, windowDays, startDay]);

      // 筛选把天数改短时，窗口别越界。
      React.useEffect(() => {
        const total = (daysRef.current || []).length;
        if (total > 0 && startDay >= total) setStartDay(Math.max(0, total - windowDays));
      }, [tree, entriesByDay, tierF, projF]);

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
      const rowStyle = (isActive) => ({
        display: 'flex',
        alignItems: 'baseline',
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
      const rowTitleStyle = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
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
        padding: '14px 32px 10px',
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
      const filteredDays = (tree.days || [])
        .map((d) => {
          const entries = entriesByDay && entriesByDay[d.date] ? entriesByDay[d.date] : [];
          return {
            ...d,
            entries: entries
              .filter((e) => (!tierF || e.tier === tierF) && projectMatches(e.project))
              .sort((a, b) => b.num - a.num),
          };
        })
        .filter((d) => (entriesByDay === null ? true : d.entries.length > 0));
      daysRef.current = filteredDays;
      const visibleDays = filteredDays.slice(startDay, startDay + windowDays);
      const visibleHits = (results || []).filter((hit) => (!tierF || hit.tier === tierF) && projectMatches(hit.project));

      /** 右栏一个条目块：标题 + 逐行正文 + 链；全量数据没到时先占位。 */
      const entryBlock = (date, briefEntry) => {
        const full = (fullDays[date] || []).find((x) => x.num === briefEntry.num) || null;
        const e = full || briefEntry;
        const key = keyOf(date, e.num);
        const isActive = !!(active && active.date === date && active.num === e.num);
        const showBody = !!(full && bodyKeys.has(key));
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
              padding: '24px 36px 26px',
              borderBottom: '1px solid ' + COLORS.lineSoft,
              background: isActive ? COLORS.surfaceSoft : 'transparent',
              boxShadow: isActive ? 'inset 3px 0 0 ' + COLORS.accent : 'none',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 9, color: COLORS.dim, fontSize: 13, lineHeight: 1.4, marginBottom: 10 } },
            h('span', { style: badgeStyle }, e.tier || '?'),
            h('span', null, '第 ' + e.num + ' 条'),
            e.time ? h('span', null, String(e.time)) : null,
            e.project ? h('span', null, e.project) : null,
            h(
              'button',
              {
                type: 'button',
                onClick: () => quoteWholeEntry(full),
                disabled: !full,
                title: full ? '把整条日志引用进输入框' : '正文还在加载',
                style: { marginLeft: 'auto', flex: 'none', padding: '7px 14px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 14, fontWeight: 500, lineHeight: 1.4, fontFamily: 'inherit', cursor: full ? 'pointer' : 'default', opacity: full ? 1 : 0.45 },
              },
              '引用整条',
            ),
          ),
          h('div', { style: { fontFamily: ANNALS_FONT_SERIF, fontWeight: 400, marginBottom: 12, color: COLORS.label, fontSize: 30, lineHeight: 1.2, letterSpacing: '-0.4px' } }, e.title || ''),
            showBody
              ? renderDetailLines(full)
              : h('div', {
                  'data-annals-placeholder': '',
                  style: { minHeight: estHeight, color: COLORS.dimSoft, fontSize: 14 },
                }, full ? '' : '正文加载中…'),
            showBody ? linksBlock(full) : null,
        );
      };

      return h(
        'div',
        { 'data-annals-view': '', 'data-annals-theme': colorScheme, ref: rootRef, style: { position: 'relative', display: 'flex', height: viewH || '100%', minHeight: 0, overflow: 'hidden', isolation: 'isolate', background: COLORS.canvas, color: COLORS.label, fontFamily: ANNALS_FONT_SANS, colorScheme } },
        h(
          'div',
          {
            style: {
              width: 340,
              flex: '0 0 340px',
              borderRight: '1px solid ' + COLORS.line,
              background: COLORS.surfaceSoft,
              display: 'flex',
              flexDirection: 'column',
              minWidth: 0,
              minHeight: 0,
              boxSizing: 'border-box',
            },
          },
          h(
            'div',
            { style: { flex: 'none', padding: '18px 16px 14px', borderBottom: '1px solid ' + COLORS.lineSoft } },
            h('input', {
              value: searchText,
              placeholder: '搜索日志…（回车）',
              onChange: (ev) => setSearchText(ev.currentTarget.value),
              onKeyDown: (ev) => {
                if (ev.key === 'Enter') doSearch(ev.currentTarget.value);
              },
              style: { width: '100%', boxSizing: 'border-box', padding: '10px 14px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.label, fontSize: 14, lineHeight: 1.4, outline: 'none' },
            }),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 3, marginTop: 12 } },
              ['', 'A', 'B', 'C'].map((t) =>
                h('button', { key: 'tier' + t, type: 'button', onClick: () => setTierF(t), style: chipStyle(tierF === t) }, t === '' ? '全档' : t),
              ),
              tree.projects && tree.projects.length
                ? h(
                    'select',
                    {
                      value: projF,
                      onChange: (ev) => setProjF(ev.currentTarget.value),
                      title: '按项目筛选',
                      style: { marginLeft: 'auto', minWidth: 88, padding: '6px 10px', borderRadius: 8, border: '1px solid ' + COLORS.line, background: COLORS.canvas, color: COLORS.dim, fontSize: 13, lineHeight: 1.4 },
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
                const ui = mem.ui || (mem.ui = {});
                ui.scrollTop = listRef.current ? listRef.current.scrollTop : 0;
              },
              style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '2px 12px 12px' },
            },
            q
              ? h('div', { style: { fontWeight: 600, margin: '10px 4px 8px', color: COLORS.label, fontSize: 12 } }, '搜索「' + q + '」' + (results ? ' · ' + visibleHits.length + ' 条' : ''))
              : null,
            q
              ? results === null
                ? h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '4px 8px' } }, '搜索中…')
                : visibleHits.map((hit) =>
                      h(
                        'div',
                        {
                          key: hit.date + '#' + hit.num,
                          ref: (el) => {
                            if (el) rowRefs.current[hit.date + '#' + hit.num] = el;
                          },
                          style: rowStyle(active && active.num === hit.num && active.date === hit.date),
                          onClick: () => jumpTo(hit.date, hit.num),
                        },
                      h('span', { style: badgeStyle }, hit.tier || '?'),
                      h(
                        'div',
                        { style: { minWidth: 0 } },
                        h('div', { style: rowTitleStyle }, hit.title || ''),
                        h('div', { style: { color: COLORS.dim, fontSize: 12, lineHeight: 1.5 } }, hit.date + ' · 第 ' + hit.num + ' 条' + (hit.snippet ? ' · ' + hit.snippet : '')),
                      ),
                    ),
                  )
              : entriesByDay === null || loadingEntries
                ? h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '4px 8px' } }, '加载条目中…')
                : dayErr
                  ? h('div', { style: { color: COLORS.danger, fontSize: 12, padding: '4px 8px' } }, '条目加载失败：' + dayErr)
                  : filteredDays.length === 0
                    ? h('div', { style: { color: COLORS.dim, fontSize: 13, padding: '4px 8px' } }, '没有匹配的日志')
                    : filteredDays.map((d) =>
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
                                    if (el) rowRefs.current[d.date + '#' + e.num] = el;
                                  },
                                  style: rowStyle(active && active.date === d.date && active.num === e.num),
                                  onClick: () => jumpTo(d.date, e.num),
                                },
                                h('span', { style: badgeStyle }, e.tier || '?'),
                                h('span', { style: rowTitleStyle }, e.title || ''),
                              ),
                            ),
                          ),
                        ),
                      ),
          ),
        ),
        h(
          'div',
          {
            'data-annals-stream': '',
            ref: streamRef,
            onScroll: onStreamScroll,
            style: { flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto', position: 'relative', boxSizing: 'border-box', background: COLORS.canvas },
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
            { style: { padding: '18px 32px 48px', color: COLORS.dimSoft, fontSize: 12, borderTop: '1px solid ' + COLORS.lineSoft } },
            streamLoading
              ? '加载更多…'
              : startDay + visibleDays.length >= filteredDays.length
                ? '已经到底了'
                : startDay > 0
                  ? '下面还有更早的；往上滑可回到更新的日志'
                  : '继续下滑加载更早的日志',
          ),
        ),
        quotePos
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
