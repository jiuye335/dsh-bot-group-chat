/**
 * dsh-bot-group-chat — Client half.
 *
 * 侧边栏一个入口 + 一个 main 面板：左边是群列表，右边是群会话。
 *
 * 交互契约（和 Host 侧的 dispatch 对应）：
 *   在输入框里写字 → 选中要 @ 的成员 → 「派发」→
 *   每个被点名的 Bot 真实跑一次任务，跑完把运行报告作为它在群里的一条发言回填。
 *
 * 真正的执行、预算、dry-run 拦截全在 Host 侧（复用 dsh-bot 的 bot_run），
 * 这里只负责把状态画出来，任何请求失败都降级成一行可读的错误，不炸宿主。
 */

window.__ModuleLoader__.load({
  id: 'dsh-bot-group-chat',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState } = React;

    const NS = 'dsh-bot-group-chat';
    const API = '/_dsh-bot-group-chat';

    // ------------------------------------------------ 设计令牌
    const T = {
      bg: 'var(--dsw-alias-bg-base)',
      l1: 'var(--dsw-alias-bg-layer-1)',
      l2: 'var(--dsw-alias-bg-layer-2)',
      l3: 'var(--dsw-alias-bg-layer-3)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      text: 'var(--dsw-alias-label-primary)',
      text2: 'var(--dsw-alias-label-secondary)',
      text3: 'var(--dsw-alias-label-tertiary)',
      brand: 'var(--dsw-alias-brand-primary)',
      brandFg: 'var(--dsw-alias-label-primary-foreground)',
      btn: 'var(--dsw-alias-button-primary-fill)',
      btnHover: 'var(--dsw-alias-button-primary-hover)',
      hover: 'var(--dsw-alias-interactive-bg-hover)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      err: 'var(--dsw-alias-state-error-primary)',
      radius: 'var(--dsw-radius-md)',
      radiusSm: 'var(--dsw-radius-sm)',
      radiusLg: 'var(--dsw-radius-lg)',
      font: 'var(--dsw-font-family)',
      shadow: 'var(--dsw-shadow-lv3)',
      focus: 'var(--dsw-focus-ring-color)',
    };

    // ------------------------------------------------ HTTP

    async function api(pathname, options) {
      const init = { ...(options ?? {}) };
      if (init.body !== undefined && typeof init.body !== 'string') {
        init.body = JSON.stringify(init.body);
        init.headers = { 'content-type': 'application/json', ...(init.headers ?? {}) };
      }
      init.headers = { accept: 'application/json', ...(init.headers ?? {}) };
      const response = await fetch(API + pathname, init);
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok || (payload && payload.ok === false)) {
        const message =
          (payload && payload.message) ||
          (response.status === 404 ? '接口不存在：插件可能没装上或宿主没重启' : `请求失败（HTTP ${response.status}）`);
        const error = new Error(message);
        error.code = payload?.code;
        throw error;
      }
      return payload?.value;
    }

    const getState = (id) => api(`/state?id=${encodeURIComponent(id)}`);
    const getGroups = () => api('/groups');
    const getBots = () => api('/bots');

    // ------------------------------------------------ 语音输入（复用 dsh-voice-scribe）
    //
    // 群聊面板不自己录音、也不自己调 ASR。宿主输入框那颗麦克风是 dsh-voice-scribe
    // 注册在 conversation.input.right 槽位上的；插件之间没有「把别的插件的槽位 UI
    // 渲染进我这个面板」的接口，所以它的按钮搬不过来 —— 但它整条录音流程挂在
    // 自己的全局快捷键上（window 捕获阶段监听 keydown / keyup），写回文字时又按
    // [data-composer-card] 找输入框。于是这里只做两件很薄的事，录音、识别引擎、
    // 设备选择、语言、云端 Key 全都还是它自己那一套，一行 ASR 代码都不重写：
    //   1. 给本面板的输入卡片打上 data-composer-card，让它的热键守卫和文字写回
    //      都认得这格输入框（面板开着时宿主输入框本来就不在 DOM 里）；
    //   2. 麦克风按钮 = 替你按一次它设置的快捷键（hold 模式则按下/松开各一次）。
    // 结果：宿主那颗麦克风做的每一件事，在群聊面板里都是同一套代码在跑。

    const VOICE_HOTKEY_KEY = 'dsh-voice-input:hotkey';
    const VOICE_MODE_KEY = 'dsh-voice-input:mode';
    const VOICE_CUSTOM_PREFIX = 'custom:';

    function readVoiceSetting(key, fallback) {
      try {
        const raw = window.localStorage.getItem(key);
        if (raw === null || raw === undefined) return fallback;
        const value = JSON.parse(raw);
        return value === null || value === undefined ? fallback : value;
      } catch {
        return fallback;
      }
    }

    /** 宿主语音插件的触发键：'alt' / 'alt-space' / 'custom:ctrl+alt+j'。 */
    function readVoiceHotkey() {
      const value = readVoiceSetting(VOICE_HOTKEY_KEY, 'alt');
      if (value === 'alt' || value === 'alt-space') return value;
      if (typeof value === 'string' && value.indexOf(VOICE_CUSTOM_PREFIX) === 0) return value;
      return 'alt';
    }

    /** 'tap'（按一下开、再按一下停）或 'hold'（按住说、松开转文字）。 */
    function readVoiceMode() {
      return readVoiceSetting(VOICE_MODE_KEY, 'tap') === 'hold' ? 'hold' : 'tap';
    }

    /** 人看的快捷键名字（"Alt" / "Alt+Space" / "Ctrl+Alt+J"），用在按钮提示里。 */
    function voiceHotkeyLabel() {
      const hotkey = readVoiceHotkey();
      if (hotkey === 'alt') return 'Alt';
      if (hotkey === 'alt-space') return 'Alt+Space';
      return hotkey
        .slice(VOICE_CUSTOM_PREFIX.length)
        .split('+')
        .map((part) => {
          const token = part.trim();
          if (token.length === 1) return token.toUpperCase();
          return token.charAt(0).toUpperCase() + token.slice(1);
        })
        .join('+');
    }

    /** 热键字符串 → KeyboardEvent 初始化对象（插件端就是按 event.key 匹配的）。 */
    function voiceKeySpec(hotkey) {
      if (hotkey === 'alt') return { key: 'Alt', altKey: false, ctrlKey: false, shiftKey: false, metaKey: false };
      const combo = hotkey.indexOf(VOICE_CUSTOM_PREFIX) === 0 ? hotkey.slice(VOICE_CUSTOM_PREFIX.length) : 'alt+space';
      const spec = { key: '', altKey: false, ctrlKey: false, shiftKey: false, metaKey: false };
      for (const part of combo.split('+')) {
        const token = part.trim().toLowerCase();
        if (!token) continue;
        if (token === 'ctrl' || token === 'control') spec.ctrlKey = true;
        else if (token === 'alt' || token === 'option') spec.altKey = true;
        else if (token === 'shift') spec.shiftKey = true;
        else if (token === 'meta' || token === 'cmd' || token === 'command' || token === 'super' || token === 'win') spec.metaKey = true;
        else if (token === 'space') spec.key = ' ';
        else if (token.length === 1) spec.key = token;
        else spec.key = token.charAt(0).toUpperCase() + token.slice(1); // f8 -> F8
      }
      if (!spec.key) spec.key = ' ';
      return spec;
    }

    /** 插件把录音/识别状态挂在 window 上（syncMicState），这边只读不写。 */
    function voicePluginState() {
      if (window.__voiceScribeBusy === true) return 'busy';
      if (window.__voiceScribeRecording === true) return 'recording';
      return 'idle';
    }

    /** 替用户按一次宿主语音快捷键。 */
    function fireVoiceHotkey(type) {
      const spec = voiceKeySpec(readVoiceHotkey());
      window.dispatchEvent(new KeyboardEvent(type, Object.assign({}, spec, { bubbles: true, cancelable: true })));
    }

    // ------------------------------------------------ 小工具

    function fmtTime(iso) {
      if (!iso) return '';
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return '';
      const now = new Date();
      const sameDay = date.toDateString() === now.toDateString();
      const hh = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
      if (sameDay) return hh;
      return `${date.getMonth() + 1}/${date.getDate()} ${hh}`;
    }

    function fmtAgo(iso) {
      if (!iso) return '';
      const diff = Date.now() - new Date(iso).getTime();
      if (!Number.isFinite(diff) || diff < 0) return fmtTime(iso);
      const minutes = Math.floor(diff / 60000);
      if (minutes < 1) return '刚刚';
      if (minutes < 60) return `${minutes} 分钟前`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours} 小时前`;
      return fmtTime(iso);
    }

    /** 长文本截断（进度卡摘要、徽标这类地方用）。 */
    function clampText(value, max) {
      const text = String(value ?? '').trim();
      return text.length > max ? `${text.slice(0, max)}…` : text;
    }

    function initial(name) {
      const text = String(name ?? '').trim();
      if (!text) return '?';
      return text.slice(0, 1).toUpperCase();
    }

    function errorText(error) {
      return String(error?.message ?? error ?? '未知错误');
    }

    // ------------------------------------------------ 原子组件

    function Button({ children, onClick, kind = 'ghost', disabled = false, title, style }) {
      const base = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '4px',
        height: '26px',
        padding: '0 10px',
        border: `1px solid ${kind === 'primary' ? 'transparent' : T.border}`,
        borderRadius: T.radiusSm,
        background: kind === 'primary' ? T.btn : 'transparent',
        color: kind === 'primary' ? T.brandFg : T.text2,
        fontFamily: T.font,
        fontSize: '12px',
        lineHeight: '1',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        whiteSpace: 'nowrap',
        transition: 'background-color .15s ease, color .15s ease',
        ...style,
      };
      return h(
        'button',
        {
          type: 'button',
          className: `${NS}-btn`,
          onClick: disabled ? undefined : onClick,
          disabled,
          title: title ?? undefined,
          style: base,
          onMouseEnter: (event) => {
            if (disabled) return;
            if (kind === 'primary') event.currentTarget.style.background = T.btnHover;
            else event.currentTarget.style.background = T.hover;
          },
          onMouseLeave: (event) => {
            if (disabled) return;
            event.currentTarget.style.background = kind === 'primary' ? T.btn : 'transparent';
          },
        },
        children,
      );
    }

    function Avatar({ name, size = 26, active = false, onClick, title }) {
      return h(
        'span',
        {
          onClick,
          title,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: `${size}px`,
            height: `${size}px`,
            flex: 'none',
            borderRadius: '999px',
            background: active
              ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent)'
              : 'var(--dsw-alias-bg-layer-3)',
            color: active ? T.brand : T.text2,
            border: `1px solid ${active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent)' : T.border}`,
            fontSize: `${Math.max(10, Math.round(size * 0.42))}px`,
            fontWeight: 600,
            cursor: onClick ? 'pointer' : 'default',
            userSelect: 'none',
            lineHeight: '1',
          },
        },
        initial(name),
      );
    }

    function Field({ label, children, hint }) {
      return h(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', color: T.text2 } },
        h('span', { style: { fontWeight: 600 } }, label),
        children,
        hint ? h('span', { style: { color: T.text3, fontSize: '11px' } }, hint) : null,
      );
    }

    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      height: '30px',
      padding: '0 10px',
      border: `1px solid ${T.border}`,
      borderRadius: T.radiusSm,
      background: T.l1,
      color: T.text,
      fontFamily: T.font,
      fontSize: '13px',
      outline: 'none',
    };

    // ------------------------------------------------ 组群进度卡

    const CARD_SECTIONS = [
      { key: 'setting', label: '设定要点', hint: '人物、世界观、禁忌（这几条改起来代价最大）' },
      { key: 'outline', label: '大纲进度', hint: '已经写到哪、下一章要发生什么' },
      { key: 'chapters', label: '已完成章节', hint: '一行一章：第 3 章 雨夜 3200 字 已定稿' },
      { key: 'toFix', label: '待改要点', hint: '编辑 / 校对 / 读者汇总出来还没改的' },
    ];

    const cardText = (card, key) => String((card && card[key]) || '').trim();

    /** 顶部那条进度卡：收起时只有一行，展开看四段。 */
    function CardStrip({ card, onEdit }) {
      const [open, setOpen] = React.useState(false);
      const filled = CARD_SECTIONS.filter((section) => cardText(card, section.key));
      const stamp = card?.updatedAt ? ` · ${card.updatedBy || '作者'} ${fmtAgo(card.updatedAt)}更新` : '';
      return h(
        'div',
        { style: { borderBottom: `1px solid ${T.border}`, background: T.l1, padding: '6px 14px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => setOpen((prev) => !prev),
              style: {
                border: 'none',
                background: 'transparent',
                padding: 0,
                cursor: 'pointer',
                color: T.text3,
                fontSize: '11px',
                fontFamily: T.font,
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
              },
              title: '这张卡是 Bot 每次派发时读的「压缩版上下文」',
            },
            h('span', null, open ? '▾' : '▸'),
            h('span', null, `进度卡 ${filled.length ? `（${filled.length}/4 段）` : '（空）'}${stamp}`),
          ),
          h(
            'span',
            { style: { fontSize: '11px', color: T.text3, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            filled.length
              ? filled.map((section) => `${section.label}：${clampText(cardText(card, section.key).replace(/\s+/g, ' '), 28)}`).join('  ·  ')
              : '填了这张卡，Bot 就不用每次重读几万字聊天记录',
          ),
          h(Button, { onClick: onEdit, title: '手动改进度卡' }, filled.length ? '改卡' : '填卡'),
        ),
        open
          ? h(
              'div',
              { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '10px' } },
              filled.length === 0
                ? h('div', { style: { fontSize: '12px', color: T.text3 } }, '还没有内容。点「填卡」或者让 Bot 用 group_note 写。')
                : filled.map((section) =>
                    h(
                      'div',
                      { key: section.key, style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                      h('div', { style: { fontSize: '11px', fontWeight: 600, color: T.text2 } }, section.label),
                      h(
                        'div',
                        { style: { fontSize: '12px', color: T.text2, whiteSpace: 'pre-wrap', lineHeight: '1.6' } },
                        clampText(cardText(card, section.key), 700),
                      ),
                    ),
                  ),
            )
          : null,
      );
    }

    /** 手动编辑进度卡。 */
    function CardDialog({ group, card, onClose, onSubmit }) {
      const [draft, setDraft] = React.useState(() => {
        const seed = {};
        for (const section of CARD_SECTIONS) seed[section.key] = cardText(card, section.key);
        return seed;
      });
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const sectionStyle = { ...inputStyle, height: 'auto', minHeight: '58px', padding: '7px 10px', lineHeight: '1.6', resize: 'vertical' };
      const submit = async () => {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          await onSubmit({ card: draft });
        } catch (e) {
          setError(errorText(e));
        } finally {
          setBusy(false);
        }
      };
      return h(
        'div',
        {
          className: `${NS}-overlay`,
          onClick: (event) => {
            if (event.target === event.currentTarget) onClose();
          },
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0,0,0,.32)',
            fontFamily: T.font,
          },
        },
        h(
          'div',
          {
            style: {
              width: '560px',
              maxWidth: '94vw',
              maxHeight: '86vh',
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
              padding: '18px',
              borderRadius: T.radiusLg,
              background: T.bg,
              border: `1px solid ${T.border}`,
              boxShadow: T.shadow,
              color: T.text,
            },
          },
          h('div', { style: { fontSize: '14px', fontWeight: 600 } }, `进度卡 · ${group?.name ?? '群'}`),
          h(
            'div',
            { style: { fontSize: '11px', color: T.text3, lineHeight: '1.7' } },
            '这张卡会替掉「最近 8 条聊天记录」，每次派发只带卡 + 最近 3 条。写要点就行，细节留给 group_read。',
          ),
          CARD_SECTIONS.map((section) =>
            h(
              Field,
              { key: section.key, label: section.label, hint: section.hint },
              h('textarea', {
                style: sectionStyle,
                value: draft[section.key],
                placeholder: section.hint,
                onChange: (event) => setDraft((prev) => ({ ...prev, [section.key]: event.target.value })),
              }),
            ),
          ),
          error ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' } },
            h(Button, { onClick: onClose, disabled: busy }, '取消'),
            h(Button, { kind: 'primary', onClick: submit, disabled: busy }, busy ? '保存中…' : '保存'),
          ),
        ),
      );
    }

    // ------------------------------------------------ 建群 / 成员弹窗

    function GroupDialog({ bots, initial, onClose, onSubmit }) {
      const [name, setName] = React.useState(initial?.name ?? '');
      const [picked, setPicked] = React.useState(() => {
        const map = {};
        for (const id of initial?.memberIds ?? []) map[id] = true;
        return map;
      });
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      // 主编：用户只说一句话时，由它决定派给谁、按什么顺序
      const [managerId, setManagerId] = React.useState(initial?.managerId ?? '');

      const toggle = (id) => setPicked((prev) => ({ ...prev, [id]: !prev[id] }));
      const memberIds = bots.filter((bot) => picked[bot.id]).map((bot) => bot.id);

      const submit = async () => {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          await onSubmit({ name: name.trim() || '新群', memberIds, managerId });
        } catch (e) {
          setError(errorText(e));
        } finally {
          setBusy(false);
        }
      };

      return h(
        'div',
        {
          className: `${NS}-overlay`,
          onClick: (event) => {
            if (event.target === event.currentTarget) onClose();
          },
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0,0,0,.32)',
            fontFamily: T.font,
          },
        },
        h(
          'div',
          {
            style: {
              width: '420px',
              maxWidth: '92vw',
              maxHeight: '80vh',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
              padding: '18px',
              borderRadius: T.radiusLg,
              background: T.bg,
              border: `1px solid ${T.border}`,
              boxShadow: T.shadow,
              color: T.text,
            },
          },
          h('div', { style: { fontSize: '14px', fontWeight: 600 } }, initial ? '群成员' : '新建群'),
          h(Field, { label: '群名' }, h('input', {
            style: inputStyle,
            value: name,
            placeholder: '例如：小说流水线',
            onChange: (event) => setName(event.target.value),
            autoFocus: true,
          })),
          h(
            Field,
            { label: `成员（已选 ${memberIds.length}）`, hint: '只能拉已经存在的 Bot；它们的信息来自 Bot 面板。' },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                  maxHeight: '34vh',
                  overflowY: 'auto',
                  padding: '4px',
                  border: `1px solid ${T.border}`,
                  borderRadius: T.radiusSm,
                  background: T.l1,
                },
              },
              bots.length === 0
                ? h('div', { style: { padding: '10px', color: T.text3, fontSize: '12px' } }, '还没有 Bot。先去侧边栏的 Bot 面板建一个。')
                : bots.map((bot) =>
                    h(
                      'button',
                      {
                        key: bot.id,
                        type: 'button',
                        onClick: () => toggle(bot.id),
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          width: '100%',
                          padding: '6px 8px',
                          border: 'none',
                          borderRadius: T.radiusSm,
                          background: picked[bot.id] ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)' : 'transparent',
                          color: T.text,
                          fontFamily: T.font,
                          fontSize: '12px',
                          textAlign: 'left',
                          cursor: 'pointer',
                        },
                      },
                      h(Avatar, { name: bot.name, size: 22, active: Boolean(picked[bot.id]) }),
                      h(
                        'span',
                        { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                        h('span', { style: { fontWeight: 600 } }, bot.name),
                        bot.role ? h('span', { style: { color: T.text3, fontSize: '11px' } }, bot.role) : null,
                      ),
                      h('span', { style: { marginLeft: 'auto', color: picked[bot.id] ? T.brand : T.text3 } }, picked[bot.id] ? '✓' : ''),
                    ),
                  ),
            ),
          ),
          h(
            Field,
            {
              label: '主编（编排者）',
              hint: '你不用自己点人：只跟主编说话，它把活排成队，插件按它排的顺序一棒一棒执行，上一棒的正文自动交给下一棒。',
            },
            h(
              'select',
              {
                style: { ...inputStyle, cursor: 'pointer' },
                value: managerId,
                onChange: (event) => setManagerId(event.target.value),
              },
              h('option', { value: '' }, `不指定（按名字里带「主编」的找）`),
              bots
                .filter((bot) => picked[bot.id])
                .map((bot) => h('option', { key: bot.id, value: bot.id }, `${bot.name}${bot.role ? ` — ${bot.role}` : ''}`)),
            ),
          ),
          error ? h('div', { style: { color: T.err, fontSize: '12px' } }, error) : null,
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
            h(Button, { onClick: onClose, disabled: busy }, '取消'),
            h(Button, { kind: 'primary', onClick: submit, disabled: busy }, busy ? '保存中…' : '保存'),
          ),
        ),
      );
    }

    // ------------------------------------------------ 消息气泡

    function MessageBubble({ message, members, onExpand }) {
      const isUser = message.role === 'user';
      const member = members.find((m) => m.id === message.botId);
      const name = message.botName || member?.name || message.botId || 'Bot';
      const [showReport, setShowReport] = useState(false);
      if (message.role === 'system') {
        return h('div', { style: { alignSelf: 'center', color: T.text3, fontSize: '11px', padding: '2px 0' } }, message.text);
      }
      return h(
        'div',
        {
          style: {
            display: 'flex',
            gap: '8px',
            flexDirection: isUser ? 'row-reverse' : 'row',
            alignItems: 'flex-start',
            maxWidth: '100%',
          },
        },
        isUser ? null : h(Avatar, { name, size: 26 }),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, maxWidth: '78%', alignItems: isUser ? 'flex-end' : 'flex-start' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: '6px', fontSize: '11px', color: T.text3 } },
            h('span', { style: { fontWeight: 600, color: T.text2 } }, isUser ? '我' : name),
            h('span', null, fmtTime(message.at)),
            // 嵌套派发：这条是别的 Bot（比如主编）派下来的，得让读者看得见来源
            message.via
              ? h(
                  'span',
                  {
                    title: `由「${message.via}」派发`,
                    style: {
                      padding: '0 5px',
                      borderRadius: T.radiusSm,
                      border: `1px solid ${T.border}`,
                      color: T.text3,
                      fontSize: '10px',
                      lineHeight: '15px',
                    },
                  },
                  `${message.via} 派发`,
                )
              : null,
          ),
          h(
            'div',
            {
              style: {
                padding: '8px 11px',
                borderRadius: T.radius,
                borderTopRightRadius: isUser ? T.radiusSm : T.radius,
                borderTopLeftRadius: isUser ? T.radius : T.radiusSm,
                background: isUser ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)' : T.l2,
                border: `1px solid ${isUser ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 26%, transparent)' : T.border}`,
                color: T.text,
                fontSize: '13px',
                lineHeight: '1.6',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                overflowWrap: 'anywhere',
              },
            },
            message.pending ? h('span', { style: { color: T.text3 } }, '正在执行…') : message.text || '（空）',
          ),
          message.taskId && !message.pending
            ? h(
                'div',
                { style: { fontSize: '11px', color: T.text3, display: 'flex', flexDirection: 'column', gap: '4px' } },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => (message.report ? setShowReport((v) => !v) : onExpand?.(message.taskId)),
                    style: {
                      border: 'none',
                      background: 'transparent',
                      color: T.text3,
                      cursor: 'pointer',
                      padding: 0,
                      fontSize: '11px',
                      textDecoration: 'underline dotted',
                      alignSelf: isUser ? 'flex-end' : 'flex-start',
                    },
                  },
                  message.report ? (showReport ? '收起运行详情' : '运行详情') : '查看运行详情',
                ),
                showReport && message.report
                  ? h(
                      'pre',
                      {
                        style: {
                          margin: 0,
                          padding: '8px 10px',
                          borderRadius: T.radiusSm,
                          background: T.l1,
                          border: `1px solid ${T.border}`,
                          color: T.text2,
                          fontFamily: 'var(--dsw-font-family-mono, monospace)',
                          fontSize: '11px',
                          lineHeight: '1.55',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                          maxHeight: '260px',
                          overflow: 'auto',
                        },
                      },
                      message.report,
                    )
                  : null,
              )
            : null,
        ),
      );
    }

    // ------------------------------------------------ 主面板

    function GroupChatPage() {
      const [loading, setLoading] = React.useState(true);
      const [groups, setGroups] = React.useState([]);
      const [bots, setBots] = React.useState([]);
      const [activeId, setActiveId] = React.useState(null);
      const [detail, setDetail] = React.useState(null);
      const [draft, setDraft] = React.useState('');
      const [targets, setTargets] = React.useState({});
      const [dryRun, setDryRun] = React.useState(false);
      // 派发方式：
      //   plan     —— 只把这句话交给主编，由它决定派给谁、按什么顺序（用户要的默认）
      //   pipeline —— 不看人，按群成员顺序全员接力跑一遍
      //   manual   —— 只派给勾选的人
      const [mode, setMode] = React.useState(() => {
        try {
          const saved = window.localStorage.getItem('dsh-bot-group-chat:mode');
          if (saved === 'plan' || saved === 'pipeline' || saved === 'manual') return saved;
          return 'plan';
        } catch {
          return 'plan';
        }
      });
      const [sending, setSending] = React.useState(false);
      const [error, setError] = React.useState('');
      const [dialog, setDialog] = React.useState(null);
      // 归档：默认不显示（那批记录不再进 Bot 的上下文），点一下能翻出来看
      const [showArchived, setShowArchived] = React.useState(false);
      // 归档时提炼出来的「关键点」：默认收起，展开能看伏笔/设定/人物状态
      const [showDigests, setShowDigests] = React.useState(false);
      const [voiceState, setVoiceState] = React.useState(() => voicePluginState());
      // 派发成功后的一行确认（"已派发给 @A、@B"）：服务端回了谁被执行，就照实说，几秒后自己消失。
      const [notice, setNotice] = React.useState(''); // idle | recording | busy
      // 拖拽：文件拖到面板上时给一个明确的落点（松手就传进群）
      const [dragging, setDragging] = React.useState(false);
      const voiceMode = readVoiceMode();
      const draftRef = React.useRef(null);
      const listRef = React.useRef(null);
      const activeIdRef = React.useRef(null);
      // 「资料」按钮点开后由它弹出文件选择框
      const fileRef = React.useRef(null);
      // 轮询回来的旧请求要用它比对，避免切群后把上一个群的数据写进来。
      activeIdRef.current = activeId;

      // 录音/识别状态由宿主语音插件维护，这里每 400ms 读一次，如实反映在按钮上。
      React.useEffect(() => {
        const timer = setInterval(() => setVoiceState(voicePluginState()), 400);
        return () => clearInterval(timer);
      }, []);

      /** 把光标放回群聊输入框并落到末尾：识别结果会插在光标处。 */
      const focusDraft = React.useCallback(() => {
        const box = draftRef.current;
        if (!box) return;
        try {
          box.focus();
          const end = box.value.length;
          box.setSelectionRange(end, end);
        } catch {
          // 拿不到 selection 就算了，插件写回时会自己 focus
        }
      }, []);

      // tap：点一下 = 按一下快捷键，插件开录；再点一下 = 再按一下，插件停下并转文字。
      const toggleVoice = React.useCallback(() => {
        focusDraft();
        fireVoiceHotkey('keydown');
      }, [focusDraft]);

      // hold：按下开录、松开转文字，和宿主里按住快捷键说话一致。
      const holdVoiceStart = React.useCallback(() => {
        focusDraft();
        fireVoiceHotkey('keydown');
      }, [focusDraft]);

      const holdVoiceEnd = React.useCallback(() => {
        fireVoiceHotkey('keyup');
      }, []);

      const refreshGroups = React.useCallback(async () => {
        const list = await getGroups();
        setGroups(list);
        return list;
      }, []);

      const refreshDetail = React.useCallback(async (id) => {
        if (!id) {
          setDetail(null);
          return null;
        }
        const next = await getState(id);
        // 切群过程中旧请求可能晚到，丢掉它
        if (activeIdRef.current !== id) return null;
        setDetail(next);
        return next;
      }, []);

      // 首次装载
      React.useEffect(() => {
        let cancelled = false;
        (async () => {
          try {
            const [botList, groupList] = await Promise.all([getBots(), getGroups()]);
            if (cancelled) return;
            setBots(botList);
            setGroups(groupList);
            if (groupList.length > 0) setActiveId(groupList[0].id);
          } catch (e) {
            if (!cancelled) setError(errorText(e));
          } finally {
            if (!cancelled) setLoading(false);
          }
        })();
        return () => {
          cancelled = true;
        };
      }, []);

      // 切群 → 载入详情。@目标 默认留空：进群先谁都不选，别替用户勾满。
      React.useEffect(() => {
        if (!activeId) {
          setDetail(null);
          return;
        }
        setDetail(null);
        let cancelled = false;
        (async () => {
          try {
            const next = await getState(activeId);
            if (cancelled) return;
            setDetail(next);
            setTargets({});
          } catch (e) {
            if (!cancelled) setError(errorText(e));
          }
        })();
        return () => {
          cancelled = true;
        };
      }, [activeId]);

      // 轮询：有任务在跑就快一点，闲着就慢一点
      React.useEffect(() => {
        if (!activeId) return undefined;
        let stopped = false;
        let timer = null;
        const tick = async () => {
          if (stopped) return;
          try {
            const next = await refreshDetail(activeId);
            const running = Boolean(
              next && next.tasks && next.tasks.some((task) => task.status === 'running'),
            );
            if (next) await refreshGroups().catch(() => {});
            timer = setTimeout(tick, running ? 1500 : 6000);
          } catch {
            timer = setTimeout(tick, 8000);
          }
        };
        timer = setTimeout(tick, 1200);
        return () => {
          stopped = true;
          if (timer) clearTimeout(timer);
        };
      }, [activeId, refreshDetail, refreshGroups]);

      // 新消息自动滚到底
      React.useEffect(() => {
        const node = listRef.current;
        if (!node) return;
        node.scrollTop = node.scrollHeight;
      }, [detail?.messages?.length, detail?.messages?.[detail.messages.length - 1]?.text]);

      const members = detail?.members ?? [];
      const allMessages = detail?.messages ?? [];
      // 归档那批默认收起来：它们已经不进 Bot 的上下文了，界面上也别占着屏幕
      const archivedMessages = allMessages.filter((message) => message.archived);
      const messages = showArchived ? allMessages : allMessages.filter((message) => !message.archived);
      const archives = detail?.group?.archives ?? [];
      // 关键点：归档时让一个 Bot 提炼的短清单（原文沉底，这些一直跟着任务走）
      const digestRecords = archives.filter((item) => item.digest);
      const digestPending = archives.filter((item) => item.digestStatus === 'pending').length;
      // 群资料：作者传进来的 Word/txt，Bot 用 group_doc 读
      const docs = detail?.group?.docs ?? [];
      const runningCount = (detail?.tasks ?? []).filter((task) => task.status === 'running').length;
      const selectedIds = members.filter((m) => targets[m.id]).map((m) => m.id);
      // 主编：群设置里指定的那个；没指定时后端会按名字猜（名字里带「主编」的）
      const managerId = detail?.group?.managerId ?? '';
      const managerName = detail?.group?.managerName ?? '';

      // 记住派发方式，下次打开面板还是用户上次的选择。
      const setModePref = (next) => {
        setMode(next);
        try {
          window.localStorage.setItem('dsh-bot-group-chat:mode', next);
        } catch {
          // localStorage 不可用时只影响记忆，不影响功能
        }
      };

      const createGroup = async ({ name, memberIds, managerId }) => {
        const group = await api('/group/create', { method: 'POST', body: { name, memberIds, managerId } });
        setDialog(null);
        await refreshGroups();
        setActiveId(group.id);
      };

      const updateMembers = async ({ name, memberIds, managerId }) => {
        await api('/group/update', { method: 'POST', body: { groupId: activeId, name, memberIds, managerId } });
        setDialog(null);
        await Promise.all([refreshGroups(), refreshDetail(activeId)]);
      };

      const send = async () => {
        // 以 DOM 为准：语音插件可能刚把转写写进框里，state 镜像还没跟上。
        const box = draftRef.current;
        const text = ((box ? box.value : draft) || '').trim();
        if (!text || sending || !activeId) return;
        if (mode === 'manual' && selectedIds.length === 0) {
          setError('先选一个要 @ 的成员');
          return;
        }
        if (mode === 'plan' && !managerName) {
          setError('这个群还没有主编：点「设置」把某个成员选成主编，或者把名字里带「主编」的 Bot 拉进来');
          return;
        }
        setSending(true);
        setError('');
        try {
          const payload = await api('/dispatch', {
            method: 'POST',
            body: {
              groupId: activeId,
              text,
              dryRun,
              ...(mode === 'plan' ? { plan: true } : mode === 'pipeline' ? { pipeline: true } : { targetIds: selectedIds }),
            },
          });
          if (box) box.value = '';
          setDraft('');
          const who = (payload?.targets ?? []).map((item) => `@${item.name}`);
          const skipped = payload?.skipped ?? [];
          const head = payload?.plan
            ? `已交给主编 @${payload?.manager?.name ?? managerName} 编排，人在它手上，不用你再点了`
            : payload?.pipeline
              ? `流水线已开始（${who.length} 棒：${who.join(' → ')}）`
              : who.length > 0
                ? `已派发给 ${who.join('、')}`
                : '已派发';
          const tail = dryRun ? '（演习）' : '';
          const miss = skipped.length > 0 ? `；没派出去：${skipped.map((item) => `${item.name}（${item.reason}）`).join('、')}` : '';
          setNotice(`${head}${tail}${miss}`);
          await Promise.all([refreshDetail(activeId), refreshGroups()]);
        } catch (e) {
          setError(errorText(e));
        } finally {
          setSending(false);
        }
      };

      // 停止：把这一批还没跑完的棒停掉（当前那一棒背后的模型调用会跑完，但后面的不再开始）
      const stopAll = async () => {
        if (!activeId || runningCount === 0) return;
        if (!window.confirm('停止这个群里正在跑的流水线？\n\n当前这一棒背后的模型调用还会跑完，但后面的棒不会再开始，也不会再往群里写。')) return;
        try {
          const payload = await api('/cancel', { method: 'POST', body: { groupId: activeId } });
          setNotice(`已停止：${payload?.marked ?? 0} 个运行中的任务被取消，${payload?.skipped ?? 0} 个排队任务跳过`);
          await refreshDetail(activeId);
        } catch (e) {
          setError(errorText(e));
        }
      };

      // 改稿：第二轮。让选中的成员先读群里的意见，再交出完整第二稿 —— 不是从头再跑一遍。
      const sendRevise = async () => {
        const box = draftRef.current;
        const text = ((box ? box.value : draft) || '').trim() || '按群里各家的意见改第二版，改完把完整正文发进群';
        if (sending || !activeId) return;
        if (selectedIds.length === 0) {
          setError('先选中要改稿的成员（比如 主编 → 码字）');
          return;
        }
        setSending(true);
        setError('');
        try {
          const payload = await api('/dispatch', {
            method: 'POST',
            body: { groupId: activeId, text, targetIds: selectedIds, dryRun, pipeline: true, mode: 'revise' },
          });
          if (box) box.value = '';
          setDraft('');
          const who = (payload?.targets ?? []).map((item) => `@${item.name}`);
          setNotice(`第 2 轮 · 改稿已开始（${who.join(' → ')}）${dryRun ? '（演习）' : ''}`);
          await Promise.all([refreshDetail(activeId), refreshGroups()]);
        } catch (e) {
          setError(errorText(e));
        } finally {
          setSending(false);
        }
      };

      // 确认条 6 秒后自动收起，别一直挂在输入区上面。
      React.useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(''), 6000);
        return () => clearTimeout(timer);
      }, [notice]);

      const clearGroup = async () => {
        if (!activeId) return;
        if (!window.confirm('清空这个群的全部消息和运行记录？（Bot 的文件不受影响）')) return;
        try {
          await api('/group/clear', { method: 'POST', body: { groupId: activeId } });
          await refreshDetail(activeId);
        } catch (e) {
          setError(errorText(e));
        }
      };

      // 手动归档：把现在这批记录收起来（只有你按了才会归档，派发不会自动做）
      const archiveNow = async () => {        if (!activeId) return;
        const count = allMessages.filter((message) => !message.archived).length;
        if (count === 0) {
          setNotice('没有新内容需要归档');
          return;
        }
        if (!window.confirm(`把现在的 ${count} 条记录收纳起来？\n\n收纳后 Bot 不再读它们（省上下文），但原文还在、随时能取回来。`)) return;
        // api() 已经把 { ok, value } 里的 value 拆出来了，所以这里拿到的就是 { archived }。
        const result = await api('/group/archive', { method: 'POST', body: { groupId: activeId, action: 'now' } });
        const record = result?.archived;
        const digester = result?.digest?.botName;
        if (!record) {
          setNotice('没有新内容需要归档');
        } else if (digester) {
          setNotice(`已归档 ${record.messageCount} 条（${record.title}）—— 正在让 @${digester} 提炼关键点，稍后点「关键点」就能看到`);
        } else {
          setNotice(`已归档 ${record.messageCount} 条（${record.title}）—— 后面的 Bot 不会再读它们`);
        }
        setShowArchived(false);
        await refreshDetail(activeId);
      };

      // 补提炼：给已经归档的一批生成关键点（升级前归档的、或者上次提炼失败的）
      const digestNow = async (archiveId) => {
        if (!activeId) return;
        try {
          const result = await api('/group/archive', {
            method: 'POST',
            body: { groupId: activeId, action: 'digest', ...(archiveId ? { archiveId } : {}) },
          });
          setShowDigests(true);
          setNotice(result?.digest?.botName ? `正在让 @${result.digest.botName} 提炼关键点…` : '已开始提炼关键点');
          await refreshDetail(activeId);
        } catch (e) {
          setError(errorText(e));
        }
      };

      // 把归档取回来：作者后悔了，或者想接着改上一批
      const restoreArchives = async () => {
        if (!activeId) return;
        if (!window.confirm('把归档的记录取回来？\n\n取回来之后 Bot 又会读到它们（下一棒多花一些上下文）。')) return;
        try {
          const result = await api('/group/archive', { method: 'POST', body: { groupId: activeId, action: 'restore' } });
          setNotice(`已取回归档（${archivedMessages.length} 条）`);
          setShowArchived(false);
          await refreshDetail(activeId);
          return result;
        } catch (e) {
          setError(errorText(e));
        }
      };

      // 资料：作者把自己的 Word/txt 传进群。Bot 没有文件系统，只能从这里读。
      const importDoc = async (file) => {
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? '').replace(/^data:[^,]*,/, ''));
          reader.onerror = () => reject(reader.error ?? new Error('读文件失败'));
          reader.readAsDataURL(file);
        });
        // api() 已经把 { ok, value } 里的 value 拆出来了，所以这里拿到的就是 { doc, docs }。
        const result = await api('/group/doc', {
          method: 'POST',
          body: { groupId: activeId, action: 'add', name: file.name, base64 },
        });
        if (!result || !result.doc) throw new Error('导入失败：服务端没有返回资料信息');
        return result;
      };

      // 拖进来 / 点「资料」选进来，走同一条路：都变成群资料，Bot 用 group_doc 读。
      const ingestFiles = async (files) => {
        const list = Array.from(files ?? []).filter(Boolean);
        if (!activeId || list.length === 0) return;
        const done = [];
        const failed = [];
        for (const file of list) {
          try {
            const value = await importDoc(file);
            done.push(`${value.doc.name}（${value.doc.chars} 字）`);
          } catch (e) {
            failed.push(`${file.name}：${errorText(e)}`);
          }
        }
        if (done.length > 0) {
          setNotice(`已收进群：${done.join('、')} —— 跟 Bot 说一句「读一下资料」它就会用 group_doc 读`);
        }
        setError(failed.join('；'));
        await refreshDetail(activeId);
      };

      const pickDocs = async (event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = '';
        await ingestFiles(files);
      };

      // 只在真的拖着文件时才接管（拖文字、拖选中的句子不该触发）
      const hasDraggedFiles = (event) => {
        const types = event?.dataTransfer?.types;
        if (!types) return false;
        return Array.from(types).indexOf('Files') >= 0;
      };

      const removeDoc = async (docId) => {
        if (!activeId) return;
        try {
          await api('/group/doc', { method: 'POST', body: { groupId: activeId, action: 'delete', docId } });
          setNotice('资料已删除');
          await refreshDetail(activeId);
        } catch (e) {
          setError(errorText(e));
        }
      };

      const deleteGroup = async () => {        if (!activeId) return;
        const current = groups.find((g) => g.id === activeId);
        if (!window.confirm(`删除群「${current?.name ?? ''}」？（只是解散这个群，Bot 不会被删）`)) return;
        try {
          await api('/group/delete', { method: 'POST', body: { groupId: activeId } });
          const list = await refreshGroups();
          setActiveId(list.length > 0 ? list[0].id : null);
        } catch (e) {
          setError(errorText(e));
        }
      };

      const saveCard = async ({ card }) => {
        if (!activeId) return;
        const payload = await api('/group/card', { method: 'POST', body: { groupId: activeId, card } });
        setDialog(null);
        setNotice(`进度卡已保存（${CARD_SECTIONS.filter((section) => String(card[section.key] ?? '').trim()).length}/4 段）`);
        await refreshDetail(activeId);
        return payload;
      };

      const expandTask = (taskId) => {
        const task = (detail?.tasks ?? []).find((t) => t.id === taskId);
        if (!task) return;
        const parts = [
          `Bot：${task.botName}`,
          `状态：${task.status}${task.dryRun ? '（演习）' : ''}`,
          `开始：${fmtTime(task.at)}`,
          task.endedAt ? `结束：${fmtTime(task.endedAt)}` : '',
          '',
          task.error ? `错误：${task.error}` : '',
          task.report ? task.report : '（没有记录）',
        ].filter(Boolean);
        window.alert(parts.join('\n'));
      };

      // ---------------- 渲染

      const left = h(
        'aside',
        {
          style: {
            width: '216px',
            flex: 'none',
            display: 'flex',
            flexDirection: 'column',
            borderRight: `1px solid ${T.border}`,
            background: T.bg,
            minHeight: 0,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '10px 10px 8px' } },
          h('span', { style: { fontSize: '12px', fontWeight: 700, color: T.text2, letterSpacing: '.02em' } }, '群聊'),
          h('span', {
            style: {
              fontSize: '10px',
              color: T.text3,
              border: `1px solid ${T.border}`,
              borderRadius: '999px',
              padding: '0 5px',
              lineHeight: '15px',
            },
          }, String(groups.length)),
          h('span', { style: { marginLeft: 'auto' } }, h(Button, { onClick: () => setDialog({ mode: 'create' }), title: '新建群' }, '＋ 新建')),
        ),
        h(
          'div',
          { style: { flex: 1, overflowY: 'auto', padding: '0 6px 10px', display: 'flex', flexDirection: 'column', gap: '2px' } },
          groups.length === 0
            ? h('div', { style: { padding: '14px 8px', color: T.text3, fontSize: '12px', lineHeight: '1.7' } },
                '还没有群。点「新建」，把你已经建好的 Bot 拉进来。')
            : groups.map((group) => {
                const active = group.id === activeId;
                return h(
                  'button',
                  {
                    key: group.id,
                    type: 'button',
                    onClick: () => setActiveId(group.id),
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '3px',
                      width: '100%',
                      padding: '7px 9px',
                      border: 'none',
                      borderRadius: T.radiusSm,
                      background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)' : 'transparent',
                      color: active ? T.text : T.text2,
                      fontFamily: T.font,
                      textAlign: 'left',
                      cursor: 'pointer',
                    },
                  },
                  h(
                    'span',
                    { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', fontWeight: active ? 600 : 500 } },
                    h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, group.name),
                    group.running > 0
                      ? h('span', { style: { marginLeft: 'auto', fontSize: '10px', color: T.brand } }, '运行中')
                      : null,
                  ),
                  h(
                    'span',
                    { style: { display: 'flex', alignItems: 'center', gap: '5px', fontSize: '11px', color: T.text3 } },
                    h('span', null, `${group.memberIds.length} 位成员`),
                    h('span', null, '·'),
                    h('span', null, group.messageCount ? fmtAgo(group.lastMessageAt) : '空群'),
                  ),
                );
              }),
        ),
      );

      let right;
      if (loading) {
        right = h('div', { style: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: T.text3, fontSize: '12px' } }, '加载中…');
      } else if (!activeId) {
        right = h(
          'div',
          { style: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px', color: T.text3 } },
          h('div', { style: { fontSize: '13px' } }, '还没有群'),
          h(Button, { kind: 'primary', onClick: () => setDialog({ mode: 'create' }) }, '新建一个群'),
        );
      } else {
        const current = groups.find((g) => g.id === activeId);
        right = h(
          'section',
          { style: { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, background: T.bg } },
          // 头部
          h(
            'header',
            { style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', borderBottom: `1px solid ${T.border}` } },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
              h('div', { style: { fontSize: '14px', fontWeight: 600, color: T.text } }, current?.name ?? detail?.group?.name ?? '群'),
              h('div', { style: { fontSize: '11px', color: T.text3 } },
                `${members.length} 位成员${runningCount > 0 ? ` · ${runningCount} 个任务运行中` : ''}`),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '3px', marginLeft: '8px', overflow: 'hidden' } },
              members.slice(0, 8).map((member) =>
                h(Avatar, { key: member.id, name: member.name, size: 22, title: member.role || member.name }),
              ),
              members.length > 8 ? h('span', { style: { fontSize: '11px', color: T.text3 } }, `+${members.length - 8}`) : null,
            ),
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: '6px' } },
              h(Button, { onClick: () => fileRef.current?.click(), title: '把 Word/txt 传进群，Bot 就能用 group_doc 读你的设定或旧稿' }, '资料'),
              h(Button, { onClick: archiveNow, title: '把现在的记录打包归档，后面的 Bot 不再重读它们（进度卡还在）' }, '归档'),
              h(Button, { onClick: () => setDialog({ mode: 'members' }), title: '增减成员' }, '成员'),
              h(Button, { onClick: clearGroup, title: '清空消息' }, '清空'),
              h(Button, { onClick: deleteGroup, title: '解散这个群' }, '解散'),
            ),
          ),
          // 进度卡：Bot 的「压缩版上下文」，人也能改
          h(CardStrip, { card: detail?.group?.card, onEdit: () => setDialog({ mode: 'card' }) }),
          // 资料条：作者传进来的 Word/txt（Bot 没有文件系统，只能从这里读）
          docs.length > 0
            ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                  padding: '6px 14px',
                  fontSize: '11px',
                  color: T.text3,
                  borderBottom: `1px solid ${T.border}`,
                  background: T.l1,
                },
              },
              h('span', null, `资料 ${docs.length} 份：`),
              docs.slice(0, 6).map((doc) =>
                h(
                  'span',
                  {
                    key: doc.id,
                    style: {
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '1px 6px',
                      borderRadius: T.radiusSm,
                      border: `1px solid ${T.border}`,
                      color: T.text2,
                    },
                    title: `${doc.chars} 字 · ${fmtTime(doc.createdAt)} 导入`,
                  },
                  `《${doc.name}》${doc.chars} 字`,
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => removeDoc(doc.id),
                      title: '从群里删掉这份资料（磁盘上的文件也删）',
                      style: { border: 'none', background: 'transparent', color: T.text3, cursor: 'pointer', fontSize: '11px', padding: '0 2px' },
                    },
                    '×',
                  ),
                ),
              ),
              docs.length > 6 ? h('span', null, `…等 ${docs.length} 份`) : null,
            )
            : null,
          // 隐藏的文件选择框（点「资料」按钮时弹出来）
          h('input', {
            ref: fileRef,
            type: 'file',
            multiple: true,
            accept: '.docx,.txt,.md,.markdown,.json,.csv,.doc',
            style: { display: 'none' },
            onChange: pickDocs,
          }),
          // 归档条：上一批（比如上一章）已经收起来了，不占 Bot 的上下文
          archives.length > 0
            ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '6px 14px',
                  fontSize: '11px',
                  color: T.text3,
                  borderBottom: `1px solid ${T.border}`,
                  background: T.l1,
                },
              },
              h('span', { style: { flex: 1 } }, `已归档 ${archives.length} 批 · ${archivedMessages.length} 条（最近：${archives[archives.length - 1]?.title ?? ''}）`),
              digestRecords.length > 0
                ? h(Button, { onClick: () => setShowDigests((value) => !value), title: '归档时提炼的关键点：伏笔、设定、人物状态 —— 之后每一棒都会带上它' }, showDigests ? '收起关键点' : `关键点 ${digestRecords.length}`)
                : digestPending > 0
                  ? h('span', { style: { color: T.text3 } }, '关键点提炼中…')
                  : h(Button, { onClick: () => digestNow(null), title: '让一个 Bot 读这批记录，提炼出伏笔、设定、人物状态' }, '提炼关键点'),
              h(Button, { onClick: () => setShowArchived((value) => !value), title: '归档只是不进上下文，原文还在' }, showArchived ? '收起归档' : '看一眼'),
              h(Button, { onClick: restoreArchives, title: '把归档取回来：Bot 又会读到它们（会多花上下文）' }, '取回来'),
            )
            : null,
          // 关键点面板：归档时提炼出来的短清单，展开就能看
          showDigests && archives.length > 0
            ? h(
              'div',
              {
                style: {
                  padding: '8px 14px',
                  borderBottom: `1px solid ${T.border}`,
                  background: T.l1,
                  maxHeight: '260px',
                  overflowY: 'auto',
                  fontSize: '12px',
                  color: T.text2,
                  lineHeight: 1.6,
                },
              },
              archives.slice(-6).map((item) =>
                h(
                  'div',
                  { key: item.id, style: { marginBottom: '10px' } },
                  h('div', { style: { color: T.text3, fontSize: '11px', marginBottom: '4px' } }, `【${item.title}】${item.digestBot ? ` 由 ${item.digestBot} 提炼` : ''}`),
                  item.digest
                    ? h('div', { style: { whiteSpace: 'pre-wrap' } }, item.digest)
                    : h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '8px', color: T.text3 } },
                      h('span', null, item.digestStatus === 'pending' ? '提炼中…' : item.digestError ? `没提炼成：${item.digestError}` : '这一批还没有关键点'),
                      item.digestStatus === 'pending'
                        ? null
                        : h(Button, { onClick: () => digestNow(item.id), title: '让一个 Bot 读这一批，提炼关键点' }, '提炼'),
                    ),
                ),
              ),
            )
            : null,
          // 消息区
          h(
            'div',
            {
              ref: listRef,
              style: { flex: 1, overflowY: 'auto', padding: '14px', display: 'flex', flexDirection: 'column', gap: '12px', minHeight: 0 },
            },
            messages.length === 0
              ? h(
                  'div',
                  { style: { margin: 'auto', maxWidth: '440px', textAlign: 'center', color: T.text3, fontSize: '12px', lineHeight: '1.8' } },
                  h('div', { style: { fontSize: '13px', color: T.text2, marginBottom: '6px' } }, '在这里派活'),
                  '写下要做什么，选中要 @ 的成员，点「派发」。被点名的 Bot 会真的执行一次任务，跑完把运行报告贴回群里。',
                )
              : messages.map((message) => h(MessageBubble, { key: message.id, message, members, onExpand: expandTask })),
          ),
          // 错误条
          error
            ? h(
                'div',
                { style: { padding: '6px 14px', fontSize: '12px', color: T.err, borderTop: `1px solid ${T.border}`, display: 'flex', gap: '8px', alignItems: 'center' } },
                h('span', { style: { flex: 1 } }, error),
                h(Button, { onClick: () => setError('') }, '知道了'),
              )
            : null,
          // 输入区
          h(
            'footer',
            { style: { borderTop: `1px solid ${T.border}`, padding: '10px 14px 12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
            notice
              ? h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '6px',
                      padding: '6px 8px',
                      borderRadius: T.radiusSm,
                      background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent)',
                      color: 'var(--dsw-alias-state-success-primary)',
                      fontSize: '11.5px',
                      lineHeight: '1.5',
                    },
                  },
                  h('span', { style: { flex: 1 } }, `✓ ${notice}`),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setNotice(''),
                      title: '收起',
                      style: {
                        appearance: 'none',
                        background: 'transparent',
                        border: 'none',
                        padding: 0,
                        color: 'inherit',
                        fontFamily: T.font,
                        fontSize: '11px',
                        cursor: 'pointer',
                        opacity: 0.7,
                      },
                    },
                    '✕',
                  ),
                )
              : null,
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              h(
                'span',
                {
                  style: {
                    fontSize: '11px',
                    color: selectedIds.length === 0 ? 'var(--dsw-alias-state-warn-primary)' : T.text2,
                  },
                },
                // 把「选了几个」直接写出来：光看按钮颜色还不够确定，这里给个 2/3 的硬数字。
                members.length === 0
                  ? '派发给'
                  : mode === 'plan'
                    ? managerName
                      ? `主编编排：@${managerName} 决定派给谁（你不用选人）`
                      : '主编编排：群里还没设主编'
                    : mode === 'pipeline'
                      ? `流水线：按下面成员顺序跑 ${members.length} 棒`
                      : selectedIds.length === 0
                        ? '派发给：还没选成员'
                        : `派发给 ${selectedIds.length}/${members.length} 位`,
              ),
              members.length === 0
                ? h('span', { style: { fontSize: '11px', color: T.err } }, '群里还没有成员，先点「成员」拉人进来')
                : members.map((member) => {
                    const on = Boolean(targets[member.id]);
                    return h(
                      'button',
                      {
                        key: member.id,
                        type: 'button',
                        'aria-pressed': on ? 'true' : 'false',
                        onClick: () => setTargets((prev) => ({ ...prev, [member.id]: !prev[member.id] })),
                        title: on
                          ? `已选中：${member.role || member.name}（再点一下取消）`
                          : `点一下选中 ${member.role || member.name}`,
                        style: {
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          height: '24px',
                          padding: '0 10px',
                          borderRadius: '999px',
                          // 选中态要安静：不填色、不白字、不发光 —— 只靠 ① 实线边 vs 虚线边
                          // ② 正文色 vs 次要色 ③ ✓ 前缀 三处小差别，既看得清又不刺眼。
                          border: on ? `1px solid ${T.border2}` : `1px dashed ${T.border}`,
                          background: on ? T.l2 : 'transparent',
                          color: on ? T.text : T.text3,
                          fontFamily: T.font,
                          fontSize: '11.5px',
                          fontWeight: on ? 500 : 400,
                          cursor: 'pointer',
                          transition: 'background 120ms ease, color 120ms ease',
                        },
                      },
                      `${on ? '✓ ' : ''}@${member.name}${member.name === managerName ? '（主编）' : ''}`,
                    );
                  }),
              members.length > 1
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => {
                        const all = selectedIds.length === members.length;
                        const next = {};
                        if (!all) for (const member of members) next[member.id] = true;
                        setTargets(next);
                      },
                      title: selectedIds.length === members.length ? '取消全部选中' : '把全群成员都选上',
                      style: {
                        appearance: 'none',
                        background: 'transparent',
                        border: 'none',
                        padding: '0 2px',
                        color: T.text3,
                        fontFamily: T.font,
                        fontSize: '11px',
                        textDecoration: 'underline',
                        textUnderlineOffset: '2px',
                        cursor: 'pointer',
                      },
                    },
                    selectedIds.length === members.length ? '清空选择' : '全选',
                  )
                : null,
              h('span', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '10px' } },
                h(
                  'label',
                  {
                    style: { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: T.text3 },
                    title: '主编编排＝只跟主编说话，它决定派给谁；流水线＝按成员顺序全员跑；只派选中的＝谁被点亮就给谁',
                  },
                  '方式',
                  h(
                    'select',
                    {
                      value: mode,
                      onChange: (event) => setModePref(event.target.value),
                      style: {
                        appearance: 'none',
                        height: '22px',
                        padding: '0 6px',
                        borderRadius: '6px',
                        border: `1px solid ${T.border}`,
                        background: 'transparent',
                        color: mode === 'plan' ? T.text : T.text2,
                        fontFamily: T.font,
                        fontSize: '11px',
                        fontWeight: mode === 'plan' ? 600 : 400,
                        cursor: 'pointer',
                      },
                    },
                    h('option', { value: 'plan' }, '主编编排'),
                    h('option', { value: 'pipeline' }, '全员流水线'),
                    h('option', { value: 'manual' }, '只派选中的'),
                  ),
                ),
                h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: T.text3, cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: dryRun,
                    onChange: (event) => setDryRun(event.target.checked),
                    style: { margin: 0 },
                  }),
                  '演习',
                ),
              ),
            ),
            h(
              'div',
              {
                // 宿主的语音插件按 [data-composer-card] 找"当前输入框"：面板开着时
                // 这里就是那一格，它的热键守卫和转写写回都会落到下面这个 textarea 上。
                'data-composer-card': 'true',
                style: { display: 'flex', alignItems: 'flex-end', gap: '8px' },
              },
              h(
                'button',
                {
                  type: 'button',
                  onClick: voiceMode === 'hold' ? undefined : toggleVoice,
                  onMouseDown: voiceMode === 'hold' ? holdVoiceStart : undefined,
                  onMouseUp: voiceMode === 'hold' ? holdVoiceEnd : undefined,
                  onMouseLeave: voiceMode === 'hold' ? holdVoiceEnd : undefined,
                  title:
                    voiceState === 'idle'
                      ? `语音输入：等同按 ${voiceHotkeyLabel()}（录音和识别都用 dsh-voice-scribe 自己的设置）`
                      : `再按一次 ${voiceHotkeyLabel()} 结束并转成文字`,
                  style: {
                    height: '34px',
                    minWidth: '34px',
                    padding: voiceState === 'idle' ? '0' : '0 10px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: T.radiusSm,
                    border: `1px solid ${voiceState === 'recording' ? 'var(--dsw-alias-state-error-primary)' : T.border}`,
                    background: 'transparent',
                    color: voiceState === 'recording' ? 'var(--dsw-alias-state-error-primary)' : T.text2,
                    fontFamily: T.font,
                    fontSize: '12px',
                    lineHeight: '1',
                    whiteSpace: 'nowrap',
                    cursor: sending ? 'not-allowed' : 'pointer',
                    opacity: sending ? 0.5 : 1,
                  },
                },
                voiceState === 'recording' ? '● 录音中' : voiceState === 'busy' ? '识别中…' : '🎤',
              ),
              h('textarea', {
                ref: draftRef,
                // 非受控输入框：宿主语音插件（dsh-voice-scribe）是直接改 textarea.value
                // 再派发 input 事件的。如果这里写成受控的 value={draft}，React 每次重渲染
                // （轮询 1.5s/6s、录音状态变化）都会把 state 里的旧值写回 DOM，
                // 语音刚写进来的文字就被覆盖掉了。所以 DOM 是唯一真相，draft 只做镜像。
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void send();
                  }
                },
                placeholder:
                  mode === 'plan'
                    ? '直接说要什么（比如「写第一章」）；主编会自己排人，Enter 发送'
                    : mode === 'pipeline'
                      ? '写一件事，一条消息让全群按成员顺序跑完：Enter 发送'
                      : '写下要派发的事；点成员名字选中（选中的会变实线边），Enter 发送',
                rows: 3,
                style: {
                  flex: 1,
                  resize: 'none',
                  boxSizing: 'border-box',
                  padding: '8px 10px',
                  border: `1px solid ${T.border}`,
                  borderRadius: T.radius,
                  background: T.l1,
                  color: T.text,
                  fontFamily: T.font,
                  fontSize: '13px',
                  lineHeight: '1.55',
                  outline: 'none',
                },
              }),
              h(Button, {
                kind: 'primary',
                onClick: send,
                disabled: sending || !draft.trim() || (mode === 'manual' && selectedIds.length === 0) || (mode === 'plan' && !managerName),
                style: { height: '34px', padding: '0 16px' },
                title:
                  mode === 'plan'
                    ? managerName
                      ? `主编编排：这句话交给 @${managerName}，它决定派给谁、按什么顺序，跑完自动把结果发回群`
                      : '这个群还没有主编：点「设置」把某个成员选成主编'
                    : mode === 'pipeline'
                      ? `全员流水线：按群成员顺序跑 ${members.length} 棒，上一棒的正文自动交给下一棒`
                      : dryRun
                        ? `演习：发给 ${selectedIds.length} 位成员，不会产生真实副作用`
                        : `真实执行：发给 ${selectedIds.length} 位成员`,
              }, sending
                ? '派发中…'
                : mode === 'plan'
                  ? `${dryRun ? '演习编排' : '交给主编'}`
                  : mode === 'pipeline'
                    ? `${dryRun ? '演习流水线' : '流水线'} · ${members.length}`
                    : `${dryRun ? '演习' : '派发'}${selectedIds.length ? ` · ${selectedIds.length}` : ''}`),
              h(Button, {
                onClick: sendRevise,
                disabled: sending || selectedIds.length === 0,
                style: { height: '34px', padding: '0 12px' },
                title:
                  selectedIds.length === 0
                    ? '改稿：先选中成员（比如 主编 → 码字），再点这里'
                    : `第 2 轮：让选中的 ${selectedIds.length} 位先读群里的意见，再交出完整第二稿`,
              }, '改稿'),
              runningCount > 0
                ? h(Button, {
                    onClick: stopAll,
                    style: {
                      height: '34px',
                      padding: '0 12px',
                      color: 'var(--dsw-alias-state-error-primary)',
                      borderColor: 'var(--dsw-alias-state-error-primary)',
                    },
                    title: '停止这个群正在跑的流水线：当前这一棒会跑完，但后面的棒不会再开始',
                  }, `停止 · ${runningCount}`)
                : null,
            ),
          ),
        );
      }

      return h(
        'div',
        {
          className: NS,
          style: {
            display: 'flex',
            height: '100%',
            minHeight: 0,
            fontFamily: T.font,
            color: T.text,
            background: T.bg,
            // 拖拽浮层要贴着面板落，所以这里必须是定位容器
            position: 'relative',
          },
          // 整个面板都能接文件：Word/txt 拖进来 = 收进群资料，Bot 用 group_doc 读。
          onDragOver: (event) => {
            if (!hasDraggedFiles(event)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            if (!dragging) setDragging(true);
          },
          onDragLeave: (event) => {
            if (event.currentTarget.contains(event.relatedTarget)) return;
            setDragging(false);
          },
          onDrop: (event) => {
            if (!hasDraggedFiles(event)) return;
            event.preventDefault();
            event.stopPropagation();
            setDragging(false);
            void ingestFiles(event.dataTransfer.files);
          },
        },
        left,
        right,
        dragging
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  inset: '0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'var(--dsw-alias-bg-base)',
                  opacity: 0.92,
                  border: '2px dashed var(--dsw-alias-brand-primary)',
                  borderRadius: T.radius,
                  color: 'var(--dsw-alias-brand-primary)',
                  fontSize: '13px',
                  fontWeight: 600,
                  pointerEvents: 'none',
                  zIndex: 20,
                },
              },
              h('div', { style: { textAlign: 'center', lineHeight: '1.7' } },
                h('div', null, '📄 松手就收进这个群'),
                h('div', { style: { fontWeight: 400, fontSize: '12px', color: T.text2 } },
                  'Word（.docx）/ txt / md 都行 —— 之后 Bot 用 group_doc 读它')),
            )
          : null,
        dialog
          ? dialog.mode === 'card'
            ? h(CardDialog, {
                group: current,
                card: detail?.group?.card,
                onClose: () => setDialog(null),
                onSubmit: saveCard,
              })
            : h(GroupDialog, {
                bots,
                initial: dialog.mode === 'members'
                  ? { name: groups.find((g) => g.id === activeId)?.name ?? '', memberIds: members.map((m) => m.id) }
                  : null,
                onClose: () => setDialog(null),
                onSubmit: dialog.mode === 'members' ? updateMembers : createGroup,
              })
          : null,
      );
    }

    // ------------------------------------------------ 侧边栏图标

    function SidebarIcon({ size = 16 }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M4 9.5A3.5 3.5 0 0 1 7.5 6h9A3.5 3.5 0 0 1 20 9.5v4a3.5 3.5 0 0 1-3.5 3.5H10l-3.6 2.7c-.4.3-.9 0-.9-.5V17A3.5 3.5 0 0 1 4 13.5z',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinejoin: 'round',
        }),
        h('circle', { cx: 9, cy: 11.5, r: 1.15, fill: 'currentColor' }),
        h('circle', { cx: 13, cy: 11.5, r: 1.15, fill: 'currentColor' }),
      );
    }

    // ------------------------------------------------ 注册

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: NS,
                order: 41,
                label: () => '群聊',
              },
              (props) =>
                h(
                  'span',
                  {
                    title: '群聊',
                    onClick: () => {
                      try {
                        ctx.layout?.selectPanel?.(NS);
                      } catch {
                        /* 旧宿主：点不动就靠宿主自己处理 */
                      }
                    },
                    style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' },
                  },
                  h(SidebarIcon, { size: props?.size ?? 16 }),
                ),
            ),
          );
        } catch (e) {
          ctx?.logger?.warn?.(`[bot-group-chat] 侧边栏入口注册失败: ${e?.message ?? e}`);
        }

        try {
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: NS }, () => {
              try {
                return h(GroupChatPage, null);
              } catch (e) {
                return h('div', { style: { padding: '16px', color: 'var(--dsw-alias-state-error-primary)', fontFamily: 'var(--dsw-font-family)', fontSize: '12px' } },
                  `群聊面板渲染失败：${e?.message ?? e}`);
              }
            }),
          );
        } catch (e) {
          ctx?.logger?.warn?.(`[bot-group-chat] 主面板注册失败: ${e?.message ?? e}`);
        }
      },
    };
  },
});
