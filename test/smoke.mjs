/**
 * smoke.mjs — 不启动宿主，直接把这套插件跑一遍：
 *   · Host 半：import → apply(假 ctx) → 9 条路由 → 用假 req/res 打一遍只读路由
 *   · Client 半：假 window.__ModuleLoader__ 装载 → factory(假 react) → apply(假 slots)
 *
 * 它证明的是「能装载、能注册、能出 JSON、渲染不崩在最外层」，
 * 不证明真实宿主里的视觉效果，也不发任何模型请求。
 *
 *   node test/smoke.mjs
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
/** 群数据写到临时目录，绝不碰用户真实的 ~/.dsh/bot-group-chat。 */
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'bot-group-chat-'));

let passed = 0;
function check(label, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`  ok   ${label}`);
    })
    .catch((error) => {
      console.error(`  FAIL ${label}\n       ${error?.message ?? error}`);
      process.exitCode = 1;
    });
}

// ------------------------------------------------------------ Host 半

const routes = [];
const logs = [];
const effects = [];
const fakeCtx = {
  logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  effect: (fn, label) => effects.push({ fn, label }),
  tools: {
    get: (name) => (name === 'bot_run' ? { name } : undefined),
    call: async () => '（假运行）',
  },
  webServer: {
    register(route) {
      routes.push(route);
      return () => {};
    },
  },
};

console.log('host:');
const host = await import(pathToFileURL(path.join(root, 'index.js')).href);
await check('导出 name / inject / apply', () => {
  assert.equal(host.name, 'bot-group-chat');
  assert.deepEqual(host.inject, ['tools', 'webServer']);
  assert.equal(typeof host.apply, 'function');
});
await check('apply() 注册 9 条路由', () => {
  host.apply(fakeCtx, { dataDir });
  assert.equal(routes.length, 9, `实际 ${routes.length}`);
  const paths = routes.map((r) => r.path);
  for (const wanted of ['/health', '/bots', '/groups', '/group/create', '/state', '/dispatch']) {
    assert.ok(paths.some((p) => p.endsWith(wanted)), `缺 ${wanted}`);
  }
});

function callRoute(suffix, { method = 'GET', host: hostHeader = '127.0.0.1:49792', url, body } = {}) {
  const route = routes.find((r) => r.path.endsWith(suffix));
  assert.ok(route, `没有路由 ${suffix}`);
  const req = {
    method,
    headers: { host: hostHeader },
    url: url ?? route.path,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    },
  };
  const res = {
    status: 0,
    headers: {},
    chunks: [],
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
    },
    end(chunk) {
      if (chunk) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    json() {
      return JSON.parse(Buffer.concat(this.chunks).toString('utf8'));
    },
  };
  return (async () => {
    await route.handler(req, res);
    return res;
  })();
}

await check('GET /health 返回 JSON 且报出 Bot 数量', async () => {
  const res = await callRoute('/health');
  assert.equal(res.status, 200);
  const payload = res.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.value.plugin, 'bot-group-chat');
  assert.equal(typeof payload.value.bots, 'number');
});

await check('GET /bots 列出本机已有 Bot', async () => {
  const res = await callRoute('/bots');
  assert.equal(res.status, 200);
  const list = res.json().value;
  assert.ok(Array.isArray(list));
  console.log(`       (发现 ${list.length} 个 Bot: ${list.map((b) => b.name).join(', ') || '无'})`);
});

await check('非本机 Host 被拒', async () => {
  const res = await callRoute('/health', { host: 'evil.example.com' });
  assert.equal(res.status, 403);
  assert.equal(res.json().code, 'FORBIDDEN');
});

await check('方法不对返回 405', async () => {
  const res = await callRoute('/health', { method: 'POST' });
  assert.equal(res.status, 405);
});

await check('读不存在的群返回 404', async () => {
  const res = await callRoute('/state', { url: '/_dsh-bot-group-chat/state?id=g_nope' });
  assert.equal(res.status, 404);
  assert.equal(res.json().code, 'NO_SUCH_GROUP');
});

await check('dispatch 拒绝空消息', async () => {
  const res = await callRoute('/dispatch', { method: 'POST', url: '/_dsh-bot-group-chat/dispatch', body: { groupId: 'g_nope', text: '   ' } });
  assert.equal(res.status, 400);
  assert.equal(res.json().code, 'EMPTY_TEXT');
});

// 下面几条真的写盘 —— 但写在临时目录里，跑完删掉。
let testGroupId = '';
const botsLoaded = (await callRoute('/bots')).json().value;
const memberIds = botsLoaded.slice(0, 2).map((bot) => bot.id);

await check('建群 → 列群 → 改成员 → 读 state（临时目录里真写盘）', async () => {
  assert.ok(memberIds.length > 0, '本机没有 Bot，后面的检查没法跑');
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '冒烟测试群', memberIds },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  testGroupId = created.value.id;
  assert.match(testGroupId, /^g_[a-z0-9]+$/);

  const groups = (await callRoute('/groups')).json().value;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '冒烟测试群');
  assert.deepEqual(groups[0].memberIds, [...new Set(memberIds)]);

  const updated = (await callRoute('/group/update', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/update',
    body: { groupId: testGroupId, name: '冒烟测试群（改名）', memberIds: memberIds.slice(0, 1) },
  })).json();
  assert.equal(updated.value.name, '冒烟测试群（改名）');
  assert.equal(updated.value.memberIds.length, 1);

  // 改回两个成员，方便下一步验证「@ 谁」
  await callRoute('/group/update', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/update',
    body: { groupId: testGroupId, memberIds },
  });

  const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${testGroupId}` })).json().value;
  assert.equal(state.group.name, '冒烟测试群（改名）');
  assert.equal(state.members.length, memberIds.length);
  assert.equal(state.messages.length, 0);
  assert.equal(state.tasks.length, 0);
});

await check('派发（演习）→ 后台跑完 → 每个成员回填一条、任务 done', async () => {
  assert.ok(testGroupId, '上一条没建出群');
  const res = await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId: testGroupId, text: '冒烟派发：说一句「收到」', targetIds: memberIds, dryRun: true },
  });
  const payload = res.json();
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(payload.value.taskIds.length, memberIds.length);
  // 前端靠这两个字段告诉用户「到底派给了谁、谁被跳过」。
  assert.equal(payload.value.targets.length, memberIds.length);
  assert.deepEqual(payload.value.targets.map((item) => item.id).sort(), [...memberIds].sort());
  assert.deepEqual(payload.value.skipped, []);

  // 派发是 fire-and-forget，轮询到任务都结束（假工具立刻返回，正常几十毫秒）
  let state = null;
  for (let i = 0; i < 40; i += 1) {
    state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${testGroupId}` })).json().value;
    const done = state.tasks.every((task) => task.status !== 'running');
    if (done && state.tasks.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(state.messages.length, 1 + memberIds.length, '应该有 1 条用户消息 + 每人 1 条回填');
  assert.equal(state.messages[0].role, 'user');
  assert.equal(state.tasks.length, memberIds.length);
  for (const task of state.tasks) {
    assert.equal(task.status, 'done', `任务没跑完：${task.status} ${task.error ?? ''}`);
    assert.equal(task.dryRun, true);
  }
  const botMessages = state.messages.filter((message) => message.role === 'bot');
  assert.equal(botMessages.length, memberIds.length);
  for (const message of botMessages) {
    assert.equal(message.pending, undefined, '回填后不该还挂着 pending');
    assert.ok(message.text.length > 0, '回填正文是空的');
  }
});

await check('清空 → 解散（临时目录里的群真被删掉）', async () => {
  const cleared = (await callRoute('/group/clear', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/clear',
    body: { groupId: testGroupId },
  })).json();
  assert.equal(cleared.ok, true);
  const afterClear = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${testGroupId}` })).json().value;
  assert.equal(afterClear.messages.length, 0);
  assert.equal(afterClear.tasks.length, 0);

  const deleted = (await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId: testGroupId },
  })).json();
  assert.equal(deleted.ok, true);
  const gone = await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${testGroupId}` });
  assert.equal(gone.status, 404);
});

// ------------------------------------------------------------ Client 半

console.log('client:');
let loaderConfig = null;
globalThis.window = {
  __ModuleLoader__: {
    load(config) {
      loaderConfig = config;
    },
  },
};

await check('client.js 通过 __ModuleLoader__ 自报 id', async () => {
  await import(pathToFileURL(path.join(root, 'client.js')).href);
  assert.ok(loaderConfig, 'loader 没被调用');
  assert.equal(loaderConfig.id, 'dsh-bot-group-chat');
  assert.equal(typeof loaderConfig.factory, 'function');
});

await check('factory 返回 inject / apply，并注册侧边栏与主面板', () => {
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useCallback: (fn) => fn,
  };
  const mod = loaderConfig.factory((name) => {
    assert.equal(name, 'react');
    return React;
  });
  assert.deepEqual(mod.inject, ['slots', 'layout']);
  assert.equal(typeof mod.apply, 'function');

  const registered = [];
  const injected = [];
  const ctx = {
    logger: { warn: (m) => logs.push(m) },
    layout: { selectPanel: () => {} },
    slots: {
      inject(slot, cb) {
        injected.push(slot);
        return cb();
      },
      register(options, component) {
        registered.push({ options, component });
        return () => {};
      },
    },
  };
  mod.apply(ctx);
  assert.deepEqual(injected.sort(), ['main', 'sidebar.panellist']);
  const sidebar = registered.find((r) => r.options.name === 'sidebar.panellist');
  const main = registered.find((r) => r.options.name === 'main');
  assert.ok(sidebar, '缺 sidebar.panellist');
  assert.ok(main, '缺 main');
  assert.equal(sidebar.options.id, 'dsh-bot-group-chat');
  assert.equal(main.options.key, 'dsh-bot-group-chat', 'sidebar id 与 main key 必须一致');
  assert.equal(typeof sidebar.options.label, 'function');
});

await check('两个注册的组件都能在无数据下渲染出元素树', () => {
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useCallback: (fn) => fn,
  };
  const mod = loaderConfig.factory(() => React);
  const registered = [];
  mod.apply({
    logger: { warn: () => {} },
    layout: { selectPanel: () => {} },
    slots: { inject: (slot, cb) => cb(), register: (options, component) => registered.push({ options, component }) },
  });
  for (const entry of registered) {
    const tree = entry.component({ size: 16 });
    assert.ok(tree, `${entry.options.name} 渲染出空`);
    assert.ok(tree.type, `${entry.options.name} 没有元素类型`);
    assert.ok(Array.isArray(tree.children) || typeof tree === 'object');
  }
});

await check('语音输入复用 dsh-voice-scribe（代按热键 + data-composer-card 接写回）', async () => {
  const source = await readFile(path.join(root, 'client.js'), 'utf8');
  const must = [
    ["const VOICE_HOTKEY_KEY = 'dsh-voice-input:hotkey';", '没读宿主的热键设置'],
    ["const VOICE_MODE_KEY = 'dsh-voice-input:mode';", '没读宿主的 tap/hold 模式'],
    ['function fireVoiceHotkey(', '没有代按宿主快捷键的入口'],
    ['new KeyboardEvent(type', '没构造 KeyboardEvent'],
    ["'data-composer-card': 'true'", '输入卡片没打宿主认的标记'],
    ['window.__voiceScribeRecording', '没读宿主的录音状态'],
    ['ref: draftRef', '输入框没挂 ref，热键没法把光标放回去'],
    ['toggleVoice', '缺输入框里的麦克风按钮'],
  ];
  for (const [needle, why] of must) assert.ok(source.includes(needle), why);
  // 反向断言：不再自己录音、不再自己调 ASR —— 那些是插件的活。
  for (const needle of ['new MediaRecorder(', 'local-transcribe', 'VOICE_ENDPOINT', 'f32ToBase64']) {
    assert.ok(!source.includes(needle), `不该自己实现：${needle}`);
  }
});

await check('输入框必须是非受控的（否则语音写回会被 React 重渲染覆盖）', async () => {
  const src = await readFile(path.join(root, 'client.js'), 'utf8');
  assert.ok(!src.includes('value: draft,'), 'textarea 不能写成受控的 value: draft');
  assert.ok(src.includes('ref: draftRef,'), 'textarea 要挂 draftRef');
  assert.ok(src.includes('const text = ((box ? box.value : draft) || \'\').trim();'), '派发要以 DOM 里的文字为准');
  assert.ok(src.includes('if (box) box.value = \'\';'), '派发成功后要清空 DOM');
});

await check('选中的成员看得清但不刺眼（实线边 + ✓ + 数字回显，不填色不发光）', async () => {
  const src = await readFile(path.join(root, 'client.js'), 'utf8');
  assert.ok(src.includes('border: on ? `1px solid ${T.border2}` : `1px dashed ${T.border}`'), '选中/未选中要靠实线边和虚线边区分');
  assert.ok(src.includes("background: on ? T.l2 : 'transparent'"), '选中态只允许一层中性底色');
  assert.ok(src.includes("color: on ? T.text : T.text3"), '选中态用正文色，不要白字');
  assert.ok(!src.includes("color: on ? '#fff'"), '成员按钮不许再用白字');
  assert.ok(!src.includes('boxShadow: on'), '不要外发光：谁被派到由下面的确认条说');
  assert.ok(src.includes("on ? `✓ @${member.name}` : `@${member.name}`"), '选中的按钮要有 ✓ 前缀');
  assert.ok(src.includes('派发给 ${selectedIds.length}/${members.length} 位'), '要回显「选了几位」');
  assert.ok(src.includes('已派发给'), '派发成功后要有确认条');
  assert.ok(src.includes('aria-pressed'), '选中态要带 aria-pressed');

  const host = await readFile(path.join(root, 'index.js'), 'utf8');
  assert.ok(host.includes('targets: dispatched'), '服务端要把真正执行的成员回给前端');
  assert.ok(host.includes('skipped'), '服务端要说明谁被跳过了');
});

await check('客户端用到的 ref 都声明了（少一个就是白屏）', async () => {
  const source = await readFile(path.join(root, 'client.js'), 'utf8');
  const used = new Set([...source.matchAll(/\b([A-Za-z_$][\w$]*Ref)\.current\b/g)].map((m) => m[1]));
  const declared = new Set(
    [...source.matchAll(/\bconst\s+([A-Za-z_$][\w$]*Ref)\s*=\s*React\.useRef\(/g)].map((m) => m[1]),
  );
  assert.ok(used.size >= 2, '没扫到 ref 用法，这条检查本身失效了');
  for (const name of used) assert.ok(declared.has(name), `${name} 被使用但没声明，渲染时会 ReferenceError 白屏`);
});

await check('有数据的群聊页能渲染且副作用不炸（防白屏回归）', async () => {
  const source = await readFile(path.join(root, 'client.js'), 'utf8');
  let cursor = 0;
  let hooks = [];
  const effects = [];
  const inject = {};
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useState: (init) => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = i in inject ? inject[i] : typeof init === 'function' ? init() : init;
      return [hooks[i], (v) => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; }];
    },
    useRef: (init) => {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useEffect: (fn) => { cursor++; effects.push(fn); },
    useLayoutEffect: (fn) => { cursor++; effects.push(fn); },
    useCallback: (fn) => { cursor++; return fn; },
    useMemo: (fn) => { cursor++; return fn(); },
    useContext: () => ({}),
    memo: (x) => x,
  };
  const store = new Map();
  const g = globalThis;
  // Node 的 navigator 是只读 getter，只能 defineProperty 覆盖（ESM 严格模式下直接赋值会抛）。
  const place = (name, value) => {
    const before = Object.getOwnPropertyDescriptor(g, name);
    try {
      Object.defineProperty(g, name, { value, configurable: true, writable: true });
    } catch {
      return () => {};
    }
    return () => {
      try {
        if (before) Object.defineProperty(g, name, before);
        else delete g[name];
      } catch {}
    };
  };
  const restore = [
    place('window', {
      localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      setInterval: () => 1,
      clearInterval: () => {},
    }),
    place('document', { querySelector: () => null, querySelectorAll: () => [], activeElement: null, addEventListener: () => {} }),
    place('navigator', { userAgent: 'node' }),
    place('fetch', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }) })),
  ];
  try {
    let loaderConfig = null;
    g.window.__ModuleLoader__ = { load: (def) => { loaderConfig = def; } };
    new Function('window', 'document', 'fetch', 'navigator', source)(g.window, g.document, g.fetch, g.navigator);
    const mod = loaderConfig.factory((name) => (name === 'react' ? React : {}));
    const registered = [];
    mod.apply({
      logger: { warn: () => {} },
      layout: { selectPanel: () => {} },
      slots: { inject: (slot, cb) => cb(), register: (options, component) => registered.push({ options, component }) },
    });
    const Page = registered.find((entry) => entry.options.name === 'main').component;
    const now = new Date().toISOString();
    inject[1] = [{ id: 'g1', name: '小说流水线', memberIds: ['b1', 'b2'], messageCount: 2, running: 1 }];
    inject[2] = [{ id: 'b1', name: '提纲' }, { id: 'b2', name: '作家' }];
    inject[3] = 'g1';
    inject[4] = {
      group: { id: 'g1', name: '小说流水线', memberIds: ['b1', 'b2'], createdAt: now, updatedAt: now },
      members: [{ id: 'b1', name: '提纲' }, { id: 'b2', name: '作家' }],
      messages: [
        { id: 'm1', role: 'user', text: '第一章写起来' },
        { id: 'm2', role: 'bot', botId: 'b2', botName: '作家', status: 'done', text: '正文', report: 'run_x 耗时 3s' },
        { id: 'm3', role: 'bot', botId: 'b1', botName: '提纲', status: 'running' },
      ],
      tasks: [{ id: 't1', botId: 'b1', botName: '提纲', status: 'running', dryRun: false, at: now }],
    };
    inject[6] = { b1: true };
    cursor = 0;
    hooks = [];
    const wrapper = Page({});
    cursor = 0;
    hooks = [];
    effects.length = 0;
    wrapper.type(wrapper.props || {});
    assert.ok(effects.length >= 3, '页面没挂上副作用，检查脚本可能失效');
    for (const [index, fn] of effects.entries()) {
      const cleanup = fn();
      assert.equal(typeof cleanup === 'function' || cleanup === undefined, true, `副作用 ${index} 返回了怪东西`);
      if (typeof cleanup === 'function') cleanup();
    }
  } finally {
    for (const undo of restore) undo();
  }
});

console.log(`\n${passed} 项通过${process.exitCode ? '，有失败' : ''}`);

// 临时数据目录用完就删，别在系统 temp 里堆垃圾。
await rm(dataDir, { recursive: true, force: true }).catch(() => {});
