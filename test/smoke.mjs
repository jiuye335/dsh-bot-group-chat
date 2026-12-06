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
import { readFile, writeFile, mkdir, mkdtemp, rm, readdir } from 'node:fs/promises';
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
const toolDefs = [];
const toolCalls = [];
// 主编编排的假回答：只有 plan 用例会设它，别的用例保持 null，免得影响「普通派发」的断言
let planSteps = null;
const fakeCtx = {
  logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  effect: (fn, label) => effects.push({ fn, label }),
  tools: {
    get: (name) => (name === 'bot_run' ? { name } : undefined),
    // 记下每次 bot_run 的真实任务文本，流水线测试要靠它证明「上一棒传给了下一棒」
    call: async (name, args) => {
      toolCalls.push({ name, args });
      // 主编编排那一轮要求「只输出 JSON」：用一次就消耗掉，免得后台线程和置空赛跑
      const task = String(args?.task ?? '');
      if (planSteps && task.includes('【主编编排】')) {
        const steps = planSteps;
        planSteps = null;
        return JSON.stringify({ reason: '冒烟编排', steps });
      }
      return `（假运行 ${toolCalls.length}）`;
    },
    register: (definition) => {
      toolDefs.push(definition);
      return () => {};
    },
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
await check('apply() 注册 13 条路由', () => {
  host.apply(fakeCtx, { dataDir });
  assert.equal(routes.length, 13, `实际 ${routes.length}`);
  const paths = routes.map((r) => r.path);
  for (const wanted of ['/health', '/bots', '/groups', '/group/create', '/group/card', '/group/archive', '/group/doc', '/state', '/dispatch', '/cancel']) {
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

await check('流水线：一条消息串起全群，上一棒正文喂给下一棒（不用再授权）', async () => {
  assert.ok(testGroupId, '上一条没建出群');
  const before = toolCalls.length;
  const res = await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId: testGroupId, text: '冒烟流水线：从设定一路写到正文', dryRun: true, pipeline: true },
  });
  const payload = res.json();
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(payload.value.pipeline, true, '响应要标出这是流水线');
  // 没点名时默认全群，按成员顺序接力
  assert.deepEqual(payload.value.targets.map((item) => item.id), memberIds);

  let state = null;
  for (let i = 0; i < 60; i += 1) {
    state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${testGroupId}` })).json().value;
    const stuck = state.tasks.some((task) => task.status === 'running' || task.status === 'queued');
    const allThere = payload.value.taskIds.every((id) => state.tasks.some((task) => task.id === id));
    if (allThere && !stuck) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const mine = state.tasks.filter((task) => payload.value.taskIds.includes(task.id));
  assert.equal(mine.length, memberIds.length);
  for (const task of mine) {
    assert.equal(task.status, 'done', `流水线某一棒没跑完：${task.status} ${task.error ?? ''}`);
    assert.ok(task.report, '每一棒都要留下运行报告');
  }
  const calls = toolCalls.slice(before);
  assert.equal(calls.length, memberIds.length, '每一棒只调一次 bot_run');
  // 第二棒的任务文本里必须出现第一棒的产出 —— 这才是「接力」而不是各跑各的
  const second = String(calls[1]?.args?.task ?? '');
  assert.ok(second.includes('【流水线】'), '流水线提示没写进任务');
  assert.ok(second.includes('（假运行 '), '上一棒的产出没有传给下一棒');
  assert.ok(second.includes('第 2/'), '没有标出这是第几棒');
  // 群里的气泡：用户 1 条 + 每棒 1 条，且都不再 pending
  const botMessages = state.messages.filter((message) => message.role === 'bot');
  assert.equal(botMessages.length, memberIds.length * 2, '两轮派发各有每成员一条回填');
  assert.ok(botMessages.every((message) => message.pending === undefined));
});

await check('改稿：第二轮派发带上「第 2 轮 · 改稿」和群里的意见', async () => {
  const before = toolCalls.length;
  const res = await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId: testGroupId, text: '按大家意见改第二版', dryRun: true, pipeline: true, mode: 'revise' },
  });
  const payload = res.json();
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(payload.value.round, 2, '响应要标出这是第二轮');

  let state = null;
  for (let i = 0; i < 60; i += 1) {
    state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${testGroupId}` })).json().value;
    const stuck = state.tasks.some(
      (task) => payload.value.taskIds.includes(task.id) && (task.status === 'running' || task.status === 'queued'),
    );
    if (!stuck) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const mine = state.tasks.filter((task) => payload.value.taskIds.includes(task.id));
  assert.ok(mine.length === memberIds.length, '改稿轮也要每棒一条任务');
  assert.ok(mine.every((task) => task.round === 2), '任务要记住这是第二轮');
  assert.ok(mine.every((task) => task.status === 'done'), '改稿轮每一棒都要跑完');

  const first = String(toolCalls.slice(before)[0]?.args?.task ?? '');
  assert.ok(first.includes('【第 2 轮 · 改稿】'), '改稿提示没写进任务');
  assert.ok(first.includes('整篇贴出来'), '没要求交完整第二稿');
  assert.ok(first.includes('（假运行 '), '上一版和意见没进上下文');
});

await check('主编编排：parsePlan 认得 JSON、能按名字兜底、丢掉不存在的成员', () => {
  const membersList = [
    { id: 'bot_a', name: '主编' },
    { id: 'bot_b', name: '码字' },
  ];
  const parsed = host.parsePlan(
    '好的，我来排：\n```json\n{"reason":"先设定后正文","steps":[{"botId":"bot_a","task":"定设定"},{"name":"码字","task":"写正文"},{"botId":"bot_zzz","task":"不在群里"}]}\n```',
    membersList,
  );
  assert.ok(parsed, '应该能抠出编排');
  assert.equal(parsed.reason, '先设定后正文');
  assert.deepEqual(parsed.steps.map((step) => step.botId), ['bot_a', 'bot_b'], '按名字也要能认出来，不存在的要丢掉');
  assert.equal(host.parsePlan('我觉得先写第一章比较好', membersList), null, '没有 JSON 就该退回流水线');
  assert.equal(host.parsePlan('{"steps":[]}', membersList), null, '空编排等于没编排');
});

await check('主编编排：一句话交给主编，它排出 2 棒，插件照单跑完', async () => {
  const created = (
    await callRoute('/group/create', {
      method: 'POST',
      url: '/_dsh-bot-group-chat/group/create',
      body: { name: '冒烟编排群', memberIds, managerId: memberIds[0] },
    })
  ).json().value;
  const groupId = created.id;

  // 让假 bot_run 在「只输出 JSON」那一轮回一份编排：第 3 棒指向不存在的 Bot，用来验证会被丢掉
  planSteps = [
    { botId: memberIds[0], task: '第一棒：先把设定定下来' },
    { botId: memberIds[1], task: '第二棒：基于上一棒写正文' },
    { botId: 'bot_nobody', task: '这一棒要被丢掉' },
  ];

  const before = toolCalls.length;
  const res = await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId, text: '写第一章', dryRun: true, plan: true },
  });
  const payload = res.json();
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(payload.value.plan, true, '响应要标出这是主编编排');
  assert.equal(payload.value.manager.id, memberIds[0], '主编要从群设置里取');
  assert.deepEqual(payload.value.targets.map((item) => item.id), [memberIds[0]], '这一轮只跑主编一个人');

  let state = null;
  for (let i = 0; i < 80; i += 1) {
    state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
    const stuck = state.tasks.some((task) => task.status === 'running' || task.status === 'queued');
    if (state.tasks.length >= 3 && !stuck) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const planTask = state.tasks.find((task) => task.id === payload.value.taskIds[0]);
  assert.equal(planTask.status, 'done', `主编那一轮没跑完：${planTask.status} ${planTask.error ?? ''}`);

  const stageTasks = state.tasks.filter((task) => task.id !== planTask.id);
  assert.equal(stageTasks.length, 2, '编排里有一棒指向不存在的 Bot，应该被丢掉');
  assert.deepEqual(stageTasks.map((task) => task.botId), [memberIds[0], memberIds[1]]);
  assert.ok(stageTasks.every((task) => task.status === 'done'), '编排排出来的每一棒都要跑完');

  const planMessage = state.messages.find((message) => String(message.text).includes('主编编排'));
  if (!planMessage) {
    console.error('DEBUG messages:', JSON.stringify(state.messages.map((m) => ({ bot: m.botName, taskId: m.taskId, pending: m.pending, text: String(m.text).slice(0, 60) })), null, 1));
  }
  assert.ok(planMessage, '群里要显示主编排了什么');
  assert.ok(String(planMessage.text).includes('第一棒'), '编排内容要贴出来');
  assert.ok(String(planMessage.text).includes('写第一章'), '用户原话要能追溯');

  const calls = toolCalls.slice(before);
  assert.equal(calls.length, 3, '主编 1 次 + 编排出来的 2 棒');
  assert.ok(String(calls[0].args.task).includes('【主编编排】'), '第一轮是让主编出编排');
  assert.ok(String(calls[1].args.task).includes('第一棒：先把设定定下来'), '第一棒要拿到主编写的具体任务');
  assert.ok(String(calls[2].args.task).includes('第二棒：基于上一棒写正文'), '第二棒要拿到自己的任务');
  assert.ok(String(calls[2].args.task).includes('（假运行 '), '第二棒要能看到第一棒的产出');

  assert.equal(state.group.managerId, memberIds[0], '/state 要带上主编');
  const managerName = state.group.managerName;
  assert.ok(managerName, '/state 要给主编名字');
  assert.ok(
    stageTasks.every((task) => task.via === managerName),
    `每一棒都要记下是主编（${managerName}）派的，实际 ${JSON.stringify(stageTasks.map((task) => task.via))}`,
  );

  // 用完就删，别干扰后面按 botId 反查群的用例
  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId },
  });
});

// 不管主编编排那条用例成没成，都把测试群清掉：留着它会让「按 botId 反查群」撞上 GROUP_AMBIGUOUS
for (const summary of (await callRoute('/groups')).json().value) {
  if (summary.name === '冒烟编排群') {
    await callRoute('/group/delete', {
      method: 'POST',
      url: '/_dsh-bot-group-chat/group/delete',
      body: { groupId: summary.id },
    });
  }
}

await check('停止：运行中立刻变「已停止」，排队中的直接跳过', async () => {  const created = (
    await callRoute('/group/create', {
      method: 'POST',
      url: '/_dsh-bot-group-chat/group/create',
      body: { name: '冒烟停止群', memberIds },
    })
  ).json().value;
  const groupId = created.id;

  // 直接改盘上的群文件，造出「正在跑 + 排队中」的状态
  const file = path.join(dataDir, 'groups', `${groupId}.json`);
  const group = JSON.parse(await readFile(file, 'utf8'));
  const at = new Date().toISOString();
  group.tasks = [
    { id: 't_cancel_running', botId: memberIds[0], botName: '甲', prompt: '跑一半', dryRun: true, status: 'running', at },
    { id: 't_cancel_queued', botId: memberIds[1], botName: '乙', prompt: '还没开始', dryRun: true, status: 'queued', at },
  ];
  group.messages = [
    { id: 'm_cancel_pending', role: 'bot', botId: memberIds[0], botName: '甲', taskId: 't_cancel_running', text: '', at, pending: true },
  ];
  await writeFile(file, JSON.stringify(group), 'utf8');

  const res = await callRoute('/cancel', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/cancel',
    body: { groupId },
  });
  const payload = res.json();
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(payload.value.marked, 1, '正在跑的那一棒要被标成已停止');
  assert.equal(payload.value.skipped, 1, '排队中的那一棒要直接跳过');

  const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
  const running = state.tasks.find((task) => task.id === 't_cancel_running');
  const queued = state.tasks.find((task) => task.id === 't_cancel_queued');
  assert.equal(running.status, 'cancelled');
  assert.equal(running.error, '用户点了停止');
  assert.equal(queued.status, 'skipped');
  assert.ok(String(queued.error).includes('被停止'), '要说明为什么跳过');
  const bubble = state.messages.find((message) => message.id === 'm_cancel_pending');
  assert.equal(bubble.pending, undefined, '停止后气泡不能再挂「正在执行…」');
  assert.equal(bubble.text, '（已停止）');

  // 用完就删，别让这个群干扰后面「按 botId 反查群」的用例
  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId },
  });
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
  assert.ok(src.includes("`${on ? '✓ ' : ''}@${member.name}"), '选中的按钮要有 ✓ 前缀');
  assert.ok(src.includes("member.name === managerName ? '（主编）'"), '主编要标出来');
  assert.ok(src.includes('派发给 ${selectedIds.length}/${members.length} 位'), '要回显「选了几位」');
  assert.ok(src.includes('已派发给'), '派发成功后要有确认条');
  assert.ok(src.includes('aria-pressed'), '选中态要带 aria-pressed');
  // 进群默认谁都不选（用户明确要求：别替人勾满，想派谁自己点）
  assert.ok(src.includes('setTargets({});'), '切群/进群后 @ 目标必须清空');
  assert.ok(!src.includes('for (const id of next.group.memberIds) map[id] = true'), '不许再默认全选');

  const host = await readFile(path.join(root, 'index.js'), 'utf8');
  assert.ok(host.includes('targets: dispatched'), '服务端要把真正执行的成员回给前端');
  assert.ok(host.includes('skipped'), '服务端要说明谁被跳过了');
});

await check('「改稿」「停止」两个按钮都在，且真的接了后端', async () => {
  const src = await readFile(path.join(root, 'client.js'), 'utf8');
  assert.ok(src.includes("api('/cancel'"), '停止要打 /cancel');
  assert.ok(src.includes("'改稿'"), '要有改稿按钮');
  assert.ok(src.includes("mode: 'revise'"), '改稿要按 revise 模式派发');
  assert.ok(src.includes('停止 · ${runningCount}'), '运行中要能看见「停止 · N」');
  assert.ok(src.includes('第 2 轮 · 改稿已开始'), '改稿要有确认条');
  const host = await readFile(path.join(root, 'index.js'), 'utf8');
  assert.ok(host.includes('${API_PREFIX}/cancel'), '服务端要有 /cancel 路由');
  assert.ok(host.includes('【第 2 轮 · 改稿】'), '改稿提示要写进任务');
  assert.ok(host.includes('async function cancelGroup('), '服务端要有 cancelGroup');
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
      group: {
        id: 'g1',
        name: '小说流水线',
        memberIds: ['b1', 'b2'],
        createdAt: now,
        updatedAt: now,
        docs: [{ id: 'd1', name: '我的设定.docx', chars: 1200, createdAt: now, addedBy: '作者' }],
      },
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

// 嵌套派发：管理型 Bot（主编）在自己 run 里调 bot_run 派活给下游，
// 这一步要能被认出来、下游 run id 要能抠出来，否则下游正文永远不会回流到群里。
await check('管理 Bot 的嵌套派发能被拆出来（下游正文才会回流到群里）', () => {
  const run = {
    id: 'run_aaaaaaaa',
    steps: [
      { kind: 'llm', result: { output: '我来安排：先让码字写第一章。' } },
      {
        kind: 'tool',
        name: 'bot_run',
        args: { botId: 'b2', task: '写第一章', dryRun: false },
        result: '已经开始执行 bot_run\nrun_id: run_bbbbbbbb\n状态：success',
      },
      {
        kind: 'tool',
        name: 'bot_run',
        args: JSON.stringify({ botId: 'b3', task: '写第二章' }),
        result: 'run_cccccccc 状态：success',
      },
      // 不是 bot_run 的工具步骤必须被忽略
      { kind: 'tool', name: 'bot_show', args: { botId: 'b2' }, result: 'run_dddddddd 不该被当成派发' },
      // 同一个 run 被派两次也只能算一条
      { kind: 'tool', name: 'bot_run', args: { botId: 'b2', task: '写第一章（重试）' }, result: 'run_bbbbbbbb' },
    ],
  };
  const calls = host.nestedCallsFromRun(run);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.botId), ['b2', 'b3']);
  assert.deepEqual(calls.map((c) => c.runId), ['run_bbbbbbbb', 'run_cccccccc']);
  assert.equal(calls[0].task, '写第一章');
  assert.equal(calls[0].dryRun, false);
  assert.equal(calls[1].task, '写第二章');
  assert.equal(calls[1].dryRun, false);

  assert.equal(host.nestedCallsFromRun(null).length, 0);
  assert.equal(host.nestedCallsFromRun({ steps: 'nope' }).length, 0);

  // 运行记录里最后一条 llm 输出才是这条 run 的回答正文
  assert.equal(
    host.lastLlmOutput({
      steps: [
        { kind: 'llm', result: { output: '开头' } },
        { kind: 'tool', result: { output: '工具输出不算回答' } },
        { kind: 'llm', result: { output: '最后的回答' } },
      ],
    }),
    '最后的回答',
  );
  assert.equal(host.lastLlmOutput({ steps: [] }), '');
  assert.equal(host.lastLlmOutput(null), '');
});

// 群总线：Bot 跑起来只拿得到「注册进工具表」的工具，所以这两个工具必须真的注册进去，
// 否则主编读不到下游的正文、码字也没法把稿子贴进群，流水线照样断。
await check('群总线工具 group_post / group_read / group_note / group_doc 已注册（注册即对模型可见）', () => {
  const names = toolDefs.map((definition) => definition.name);
  assert.deepEqual(names, ['group_post', 'group_read', 'group_note', 'group_doc']);
  for (const definition of toolDefs) {
    assert.equal(typeof definition.description, 'string');
    assert.equal(typeof definition.execute, 'function', `${definition.name} 没有 execute`);
    assert.equal(typeof definition.output?.render, 'function', `${definition.name} 没有 output.render`);
    assert.equal(definition.parameters?.type, 'object');
  }
});

// 真实故障（2026-12-06 12:20 那一轮）：有的模型把工具调用当成正文写出来
// （`<tool_code>{…}</tool_code>` 或 `<｜｜DSML｜｜ invoke …>`），群里看到的全是标记，
// 后面的 Bot 再用 group_read 读到还会跟着学。这里锁住三件事：正文要剥壳、
// 剥完没字也不能发空气泡、已经落盘的老消息读出来同样得是干净的。
await check('工具调用标记不会当成正文发进群（<tool_code> / ｜｜DSML｜｜ 要剥掉）', async () => {
  assert.equal(host.stripToolMarkup('<tool_code>\n{"tool":"group_read","args":{"limit":60}}\n</tool_code>'), '');
  assert.equal(
    host.stripToolMarkup(
      '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="group_read">\n<｜｜DSML｜｜ parameter name="args">{"limit":60}</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>',
    ),
    '',
  );
  assert.equal(
    host.stripToolMarkup('正文第一段。\n<tool_code>{"tool":"group_note"}</tool_code>\n\n正文第二段。'),
    '正文第一段。\n\n正文第二段。',
  );
  assert.equal(host.stripToolMarkup('   '), '');

  // 已经落盘的脏消息：/state 读出来也必须是剥过壳的
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '脏消息测试群', memberIds: memberIds.slice(0, 1) },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const dirtyGroupId = created.value.id;
  const file = path.join(dataDir, 'groups', `${dirtyGroupId}.json`);
  const group = JSON.parse(await readFile(file, 'utf8'));
  const at = new Date().toISOString();
  group.messages = [
    {
      id: 'm_dirty1',
      role: 'bot',
      botId: memberIds[0],
      botName: '某 Bot',
      text: '<tool_code>\n{"tool": "group_read", "args": {"limit": 60}}\n</tool_code>',
      at,
    },
    {
      id: 'm_dirty2',
      role: 'bot',
      botId: memberIds[0],
      botName: '某 Bot',
      text: '先说一句人话。\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="group_read">\n</｜｜DSML｜｜ calls>',
      at,
    },
  ];
  await writeFile(file, JSON.stringify(group, null, 2), 'utf8');

  const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${dirtyGroupId}` })).json().value;
  assert.equal(state.messages.length, 2);
  assert.equal(state.messages[0].text, '');
  assert.equal(state.messages[1].text, '先说一句人话。');

  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId: dirtyGroupId },
  });
});

await check('进度卡：group_note 写卡、卡被拼进任务提示、原始历史被压到 3 条', async () => {
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '进度卡测试群', memberIds },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const cardGroupId = created.value.id;

  // 先塞 6 条消息，证明「有卡时只带最近 3 条」
  for (let i = 1; i <= 6; i += 1) {
    await host.postToGroup({ groupId: cardGroupId, botId: memberIds[0], text: `第 ${i} 条旧消息` });
  }

  // 卡是空的时：没有任何卡片段落
  const before = await host.renderCard({});
  assert.equal(before, '');

  // 写两段卡（一段替换、一段追加）
  const wrote = await host.updateCard({
    groupId: cardGroupId,
    botId: memberIds[0],
    section: 'setting',
    text: '主角沈渊，邪神血脉，不能被人知道。',
  });
  assert.match(wrote, /已更新群/);
  await host.updateCard({
    groupId: cardGroupId,
    botId: memberIds[0],
    section: 'chapters',
    text: '第 1 章 雨夜 3200 字',
  });
  await host.updateCard({
    groupId: cardGroupId,
    botId: memberIds[0],
    section: 'chapters',
    text: '第 2 章 神音 3400 字',
    append: true,
  });

  const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${cardGroupId}` })).json().value;
  assert.match(state.group.card.setting, /邪神血脉/);
  assert.match(state.group.card.chapters, /第 1 章[\s\S]*第 2 章/, 'append 应该追加而不是覆盖');
  assert.ok(state.group.card.updatedAt, '卡要有更新时间');

  const rendered = host.renderCard(state.group.card);
  assert.match(rendered, /【群进度卡】/);
  assert.match(rendered, /【设定要点】/);
  assert.match(rendered, /【已完成章节】/);

  // 任务提示里要有卡、而且只带最近 3 条原始消息
  const beforeCalls = toolCalls.length;
  const prompt = (await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId: cardGroupId, text: '写第三章', dryRun: true, targetIds: [memberIds[0]] },
  })).json();
  assert.equal(prompt.ok, true, JSON.stringify(prompt));
  // 派发是后台跑的：轮询到这一棒不再是 running/queued
  let cardState = null;
  for (let i = 0; i < 60; i += 1) {
    cardState = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${cardGroupId}` })).json().value;
    if (!cardState.tasks.some((t) => t.status === 'running' || t.status === 'queued')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const built = String(toolCalls.slice(beforeCalls).find((c) => c.name === 'bot_run')?.args?.task ?? '');
  assert.ok(built, '没有抓到这次派发给 bot_run 的任务文本');
  assert.match(built, /【群进度卡】/, '任务提示里没有进度卡');
  assert.match(built, /邪神血脉/);
  assert.match(built, /最近的群聊记录（卡里没有的细节才看这里）/, '有卡时历史标题要换');
  assert.match(built, /第 6 条旧消息/);
  assert.doesNotMatch(built, /第 2 条旧消息/, '有卡时不应该再把 8 条历史全带上');
  assert.match(built, /group_note/);

  // 人也能改：/group/card 路由直接覆盖
  const saved = (await callRoute('/group/card', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/card',
    body: { groupId: cardGroupId, card: { toFix: '第三章开头太慢' } },
  })).json();
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.value.card.toFix, '第三章开头太慢');
  assert.match(saved.value.card.setting, /邪神血脉/, '没传的段不能被清掉');

  // 收尾：删掉这个测试群，别让后面的「按 botId 反查群」撞上 GROUP_AMBIGUOUS
  await host.waitIdle?.();
  const removed = (await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId: cardGroupId },
  })).json();
  assert.equal(removed.ok, true, JSON.stringify(removed));
});

await check('group_post 把正文写进群、group_read 读得回来（参数也校验）', async () => {
  // 前面那条「清空 → 解散」已经把测试群删了，这里另建一个专属的，别互相踩。
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '群总线测试群', memberIds },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const busGroupId = created.value.id;
  // 让 group_read 按 botId 反查：只有这一个群，不用给 groupId 也该找到
  const byBot = await host.readFromGroup({ botId: memberIds[0], limit: 5 });
  assert.match(byBot, /群总线测试群/);

  const posted = await host.postToGroup({
    groupId: busGroupId,
    botId: memberIds[0],
    text: '码字交稿：第一章正文，夜雨落在铁皮屋顶上。',
  });
  assert.match(posted, /已发进群/);

  const readBack = await host.readFromGroup({ groupId: busGroupId, limit: 10 });
  assert.match(readBack, /码字交稿：第一章正文/);

  // 写进去的必须是 bot 消息、并且带署名（群里要显示成「码字 说」）
  const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${busGroupId}` })).json().value;
  const busMessage = state.messages.find((message) => message.text.includes('码字交稿'));
  assert.ok(busMessage, '群消息里没找到刚贴进去的正文');
  assert.equal(busMessage.role, 'bot');
  assert.equal(busMessage.botId, memberIds[0]);
  assert.ok(busMessage.botName, '群总线消息必须带署名');

  // 空正文要拒绝（不然群里会多出一堆空气泡）
  await assert.rejects(() => host.postToGroup({ groupId: busGroupId, text: '   ' }), /不能为空/);
});

await check('归档：只在你按「归档」时才收，派发绝不自动归档', async () => {
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '归档测试群', memberIds },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const groupId = created.value.id;

  const waitDone = async () => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
      if (!state.tasks.some((task) => task.status === 'running' || task.status === 'queued')) return state;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
  };

  // 第一批：写第一章
  const first = (await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId, text: '写第一章', targetIds: memberIds, dryRun: true },
  })).json();
  assert.equal(first.ok, true, JSON.stringify(first));
  await waitDone();

  // 第二批：写第二章 —— 不许自动归档，作者没按按钮就别动他的记录
  const second = (await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId, text: '写第二章', targetIds: memberIds, dryRun: true },
  })).json();
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.value.archived ?? null, null, '派发不该顺手归档');

  const beforeManual = await waitDone();
  assert.equal(beforeManual.messages.filter((message) => message.archived).length, 0, '派发后不该有任何消息被归档');
  assert.equal(beforeManual.group.archives.length, 0, '派发后不该出现归档记录');
  assert.match(await host.readFromGroup({ groupId, limit: 50 }), /写第一章/, '归档前第一章必须还在上下文里');

  // 作者手动按「归档」：这时候才收起来
  const manual = (await callRoute('/group/archive', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/archive',
    body: { groupId, action: 'now', title: '写第一章' },
  })).json();
  assert.equal(manual.ok, true, JSON.stringify(manual));
  assert.ok(manual.value.archived, '手动归档应该有归档记录');
  assert.ok(manual.value.archived.messageCount >= 2, JSON.stringify(manual.value.archived));
  // 群成员是真实 Bot：应该挑出「设定库」（名字/职责里有"设定"）来提炼关键点
  assert.equal(manual.value.digest?.botName, '设定库', JSON.stringify(manual.value.digest));

  const state = await waitDone();
  assert.ok(state.messages.some((message) => message.archived), '归档后消息应该标记为已归档');
  assert.equal(state.group.archives.length, 1, JSON.stringify(state.group.archives));
  assert.ok(state.group.archivedCount >= 2);
  // 提炼任务用的是假 bot_run（没有 run id、没有正文）：必须老老实实标失败，不能一直挂着 pending
  assert.equal(state.group.archives[0].digestStatus, 'failed', JSON.stringify(state.group.archives[0]));
  assert.ok(state.tasks.every((task) => task.status !== 'running' && task.status !== 'queued'), '提炼任务不该还挂着');

  // group_read 默认读不到归档，但会说明「已归档」
  const recent = await host.readFromGroup({ groupId, limit: 50 });
  assert.ok(!recent.includes('写第一章'), `默认不该读归档：${recent}`);
  assert.match(recent, /已归档/);
  const full = await host.readFromGroup({ groupId, limit: 50, includeArchived: true });
  assert.match(full, /写第一章/);

  // 反悔：取消归档，消息重新回到上下文
  const restored = (await callRoute('/group/archive', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/archive',
    body: { groupId, action: 'restore' },
  })).json();
  assert.equal(restored.ok, true, JSON.stringify(restored));
  const afterRestore = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
  assert.equal(afterRestore.messages.filter((message) => message.archived).length, 0);
  assert.equal(afterRestore.group.archives.length, 0);

  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId },
  });
});

await check('归档会提炼关键点，之后每一棒都带着它', async () => {
  // 挑人：优先「设定库 / 大纲」，其次主编，最后第一个活着的
  assert.equal(
    host.pickDigestBot([
      { id: 'b1', name: '码字', role: '写正文' },
      { id: 'b2', name: '设定库', role: '世界观与设定' },
    ])?.name,
    '设定库',
  );
  assert.equal(host.pickDigestBot([]), null);

  // 提示词：四段 + 原文 + 署名
  const prompt = host.buildDigestPrompt({
    group: { name: '末世群' },
    bot: { name: '设定库' },
    batch: [
      { role: 'user', text: '写第一章' },
      { role: 'bot', botName: '码字', text: '沈渊听见了神音。' },
    ],
  });
  for (const section of ['【伏笔与谜团】', '【新定下的设定】', '【人物状态变化】', '【下一章要接的】']) {
    assert.match(prompt, new RegExp(section), `提示词缺 ${section}`);
  }
  assert.match(prompt, /沈渊听见了神音/);
  assert.match(prompt, /【作者】写第一章/);

  // 渲染：没摘要返回空串；有摘要要带标题和正文
  assert.equal(host.renderArchiveDigests({ archives: [] }), '');
  assert.equal(host.renderArchiveDigests({ archives: [{ id: 'a1', title: '空', digest: '' }] }), '');
  const rendered = host.renderArchiveDigests({
    archives: [{ id: 'a1', title: '写第一章', digest: '· 沈渊听见了神音\n· 陆川还不知情' }],
  });
  assert.match(rendered, /【已归档章节的关键点】/);
  assert.match(rendered, /沈渊听见了神音/);

  // 端到端：归档记录里的摘要，必须在下一棒的任务文本里
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '关键点测试群', memberIds: [memberIds[0]] },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const groupId = created.value.id;
  const file = path.join(dataDir, 'groups', `${groupId}.json`);
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const at = new Date().toISOString();
  raw.messages.push(
    { id: 'm_dg1', role: 'user', text: '写第一章', at },
    { id: 'm_dg2', role: 'bot', botId: memberIds[0], botName: '码字', text: '沈渊听见了神音。', at },
  );
  await writeFile(file, JSON.stringify(raw, null, 2));
  // digest: false —— 这一条用例自己造摘要，避免后台提炼任务和文件写入赛跑
  const archived = (await callRoute('/group/archive', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/archive',
    body: { groupId, action: 'now', title: '写第一章', digest: false },
  })).json();
  assert.equal(archived.ok, true, JSON.stringify(archived));
  assert.ok(archived.value.archived, '应该有归档记录');
  const withDigest = JSON.parse(await readFile(file, 'utf8'));
  withDigest.archives[withDigest.archives.length - 1].digest = '· 沈渊能听见神音，每次动用会掉理智\n· 陆川还不知情';
  await writeFile(file, JSON.stringify(withDigest, null, 2));

  const before = toolCalls.length;
  const dispatched = (await callRoute('/dispatch', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/dispatch',
    body: { groupId, text: '写第二章', targetIds: [memberIds[0]], dryRun: true },
  })).json();
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  for (let attempt = 0; attempt < 60 && toolCalls.length === before; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const task = String(toolCalls.slice(before).find((item) => item.name === 'bot_run')?.args?.task ?? '');
  assert.match(task, /【已归档章节的关键点】/, '归档摘要没有进任务提示');
  assert.match(task, /沈渊能听见神音/, `摘要正文没带进去：${task.slice(0, 200)}`);

  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId },
  });
});

await check('补提炼：给已经归档的批次重新生成关键点', async () => {
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '补提炼测试群', memberIds: [memberIds[0]] },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const groupId = created.value.id;
  const file = path.join(dataDir, 'groups', `${groupId}.json`);
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const at = new Date().toISOString();
  raw.messages.push(
    { id: 'm_bk1', role: 'user', text: '写第一章', at },
    { id: 'm_bk2', role: 'bot', botId: memberIds[0], botName: '码字', text: '沈渊听见了神音。', at },
  );
  await writeFile(file, JSON.stringify(raw, null, 2));
  const archived = (await callRoute('/group/archive', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/archive',
    body: { groupId, action: 'now', title: '写第一章', digest: false },
  })).json();
  assert.ok(archived.value.archived, JSON.stringify(archived.value));
  const archiveId = archived.value.archived.id;

  const again = (await callRoute('/group/archive', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/archive',
    body: { groupId, action: 'digest', archiveId },
  })).json();
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.ok(again.value.digest?.taskId, JSON.stringify(again.value));
  assert.equal(again.value.archiveId, archiveId);

  // 假 bot_run 没有正文：提炼必须落成 failed，不能一直挂着 pending
  let status = '';
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
    const record = (state.group.archives ?? []).find((item) => item.id === archiveId);
    status = record?.digestStatus ?? '';
    if (status && status !== 'pending') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(status, 'failed', `提炼状态不对：${status}`);

  const client = await readFile(path.join(root, 'client.js'), 'utf8');
  assert.match(client, /action: 'digest',/, '面板没有「补提炼」的调用');
  assert.match(client, /const digestNow = async/, '面板没有「提炼」入口');

  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId },
  });
});

await check('归档只由作者触发：派发路径里不许出现 archiveOld', async () => {
  const source = await readFile(path.join(root, 'index.js'), 'utf8');
  const start = source.indexOf('async function dispatch(');
  const end = source.indexOf('// ---------------------------------------------------------------- 中断');
  assert.ok(start > 0 && end > start, '找不到 dispatch 的边界');
  const body = source.slice(start, end);
  assert.ok(!body.includes('archiveOld('), '派发里还在调 archiveOld —— 这就是自动归档');
  assert.ok(!body.includes('archiveNext'), '派发里还留着 archiveNext');
  const client = await readFile(path.join(root, 'client.js'), 'utf8');
  assert.match(client, /const archiveNow = async/, '面板缺少手动归档入口');
  assert.match(client, /const restoreArchives = async/, '面板缺少「取回来」入口');
  assert.match(client, /把现在的 \$\{count\} 条记录收纳起来/, '归档前没有确认弹窗');
});

// 造一个最小的 docx：zip 里只放 word/document.xml（stored，不压缩），够验证「解 zip → 抽正文」。
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeDocx(paragraphs) {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
    .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
    .join('')}</w:body></w:document>`;
  const data = Buffer.from(xml, 'utf8');
  const entryName = Buffer.from('word/document.xml', 'utf8');
  const checksum = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // 文件名用 UTF-8
  local.writeUInt16LE(0, 8); // stored
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(entryName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(entryName.length, 28);
  central.writeUInt32LE(0, 42); // 本地头偏移
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + entryName.length, 12);
  end.writeUInt32LE(local.length + entryName.length + data.length, 16);
  return Buffer.concat([local, entryName, data, central, entryName, end]);
}

await check('资料：Word 文档传进群，Bot 用 group_doc 读得到（长文能分段）', async () => {
  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '资料测试群', memberIds },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const groupId = created.value.id;

  const docx = makeDocx(['第一章 · 夜雨', '沈渊推开铁门，听见了不属于人间的声音。']);
  const added = (await callRoute('/group/doc', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/doc',
    body: { groupId, action: 'add', name: '设定与旧稿.docx', base64: docx.toString('base64') },
  })).json();
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.value.doc.name, '设定与旧稿.docx');
  assert.ok(added.value.doc.chars >= 20, `chars=${added.value.doc.chars}`);

  // 文件真的落到群目录里了（群记录只存文件名，不存几万字副本）
  const files = await readdir(path.join(dataDir, 'files', groupId));
  assert.equal(files.length, 1, files.join(','));

  const state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
  assert.equal(state.group.docs.length, 1);
  assert.ok(state.messages.some((message) => message.role === 'system' && message.text.includes('已导入资料')));

  const listed = await host.listDocs({ groupId });
  assert.match(listed, /设定与旧稿\.docx/);
  const read = await host.readDoc({ groupId, name: '设定与旧稿', offset: 0 });
  assert.match(read, /沈渊推开铁门/);
  assert.match(read, /《设定与旧稿\.docx》第 1-\d+ 字/);

  // 长文分段：一次 6000 字，末尾告诉模型下一次的 offset
  const longDoc = makeDocx(['长'.repeat(7000), '尾巴在最后']);
  await host.addDoc({ groupId, name: '长文.docx', base64: longDoc.toString('base64') });
  const first = await host.readDoc({ groupId, name: '长文.docx' });
  assert.ok(first.length < 6200, `一次给太多了：${first.length}`);
  assert.match(first, /offset=\d+/);
  const tail = await host.readDoc({ groupId, name: '长文.docx', offset: 7000 });
  assert.match(tail, /尾巴在最后/);

  // 老的 .doc 读不了，要说清楚怎么办
  await assert.rejects(
    () => host.addDoc({ groupId, name: '旧格式.doc', base64: Buffer.from('x').toString('base64') }),
    /另存为 \.docx/,
  );

  // 删除：群记录和磁盘文件都要清掉
  const removed = (await callRoute('/group/doc', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/doc',
    body: { groupId, action: 'delete', docId: added.value.doc.id },
  })).json();
  assert.equal(removed.value.docs.length, 1);

  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId },
  });
  await rm(path.join(dataDir, 'files', groupId), { recursive: true, force: true });
});

await check('拖拽：文件拖进面板就收进群（松手即用，不用先点按钮）', async () => {
  const source = await readFile(path.join(root, 'client.js'), 'utf8');
  assert.match(source, /const ingestFiles = async \(files\) =>/, '缺少统一的收文件入口');
  assert.match(source, /onDragOver: \(event\) => \{/, '面板没接 dragover（不 preventDefault 的话浏览器会直接把文件当网页打开）');
  assert.match(source, /onDrop: \(event\) => \{/, '面板没接 drop');
  assert.match(source, /dataTransfer\.files/, 'drop 时没取文件');
  assert.match(source, /const hasDraggedFiles = \(event\) =>/, '缺少「拖的是不是文件」的判断');
  assert.match(source, /松手就收进这个群/, '拖拽时没有落点提示');
  // 提示层只是提示：不能拦住下面的点击/滚动
  assert.match(source, /pointerEvents: 'none'/, '拖拽浮层会挡住交互');
  // 拖文字不该被当成文件
  assert.match(source, /types\)\.indexOf\('Files'\) >= 0/, '拖选中的文字也会被当成文件');
  // 点「资料」和拖进来必须走同一条路
  assert.ok(source.includes('await ingestFiles(files);'), 'pickDocs 没有复用 ingestFiles');
});

await check('api() 只拆一层：调用方别再取 .value（否则 "reading \'doc\'" 这种报错）', async () => {
  const source = await readFile(path.join(root, 'client.js'), 'utf8');
  // api() 里 return payload?.value 是唯一允许出现的一次
  const occurrences = source.match(/(payload|result)\.value\b/g) ?? [];
  assert.equal(occurrences.length, 0, `还有 ${occurrences.length} 处在对 api() 的返回值再取 .value（api 已经拆过一层）`);
  // 资料导入的返回值形状写对：{ doc, docs, clipped }
  assert.match(source, /const result = await api\('\/group\/doc'/, '导入资料没有解 api 的返回值');
  assert.match(source, /if \(!result \|\| !result\.doc\)/, '导入资料没校验结果形状');
  // 归档同理：拿到的是 { archived, archives }
  assert.match(source, /const record = result\?\.archived;/, '归档还在按 { ok, value } 的旧形状取值');
});

await check('空回答判失败：只吐工具标记的那一棒标失败，后面的棒跳过', async () => {  // 先钉住判定规则本身：读得到运行记录、没正文、也没走 group_post → 算白跑
  assert.equal(host.isDryRunStage({ cancelled: false, error: '', reply: '', posted: false, runFound: true }), true);
  assert.equal(host.isDryRunStage({ cancelled: false, error: '', reply: '', posted: true, runFound: true }), false);
  assert.equal(host.isDryRunStage({ cancelled: false, error: '', reply: '有正文', posted: false, runFound: true }), false);
  assert.equal(host.isDryRunStage({ cancelled: false, error: '', reply: '', posted: false, runFound: false }), false);
  assert.equal(host.isDryRunStage({ cancelled: false, error: '炸了', reply: '', posted: false, runFound: true }), false);

  // 再造一个假 Bot 家目录：两个成员 + 一条「llm 只吐了工具标记」的运行记录
  const botHome = await mkdtemp(path.join(os.tmpdir(), 'bot-group-home-'));
  const runDir = path.join(botHome, 'runs', '2026', '12');
  await mkdir(runDir, { recursive: true });
  await writeFile(
    path.join(runDir, 'run_markup01.json'),
    JSON.stringify({
      id: 'run_markup01',
      status: 'success',
      steps: [
        { index: 0, kind: 'llm', durationMs: 900, result: { output: '<tool_code>\n{"tool": "group_read"}\n</tool_code>' } },
        { index: 1, kind: 'tool', name: 'group_read', args: {}, result: '', durationMs: 10 },
      ],
    }),
    'utf8',
  );
  const fakeMembers = [['bot_markup1', '假甲'], ['bot_markup2', '假乙']];
  for (const [id, name] of fakeMembers) {
    await mkdir(path.join(botHome, 'bots', id), { recursive: true });
    await writeFile(
      path.join(botHome, 'bots', id, 'identity.json'),
      JSON.stringify({ id, name, role: '测试用的假 Bot', workspace: '' }),
      'utf8',
    );
  }

  // 把 BOT_HOME 换到临时目录（最后一条用例了，不影响前面的真实 Bot 断言）
  host.apply(fakeCtx, { dataDir, botHome });
  await host.listBots(true);

  const created = (await callRoute('/group/create', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/create',
    body: { name: '空回答测试群', memberIds: fakeMembers.map(([id]) => id) },
  })).json();
  assert.equal(created.ok, true, JSON.stringify(created));
  const groupId = created.value.id;

  // 假 bot_run 回一份带 run id 的报告，那个 run 的正文只有工具标记
  const original = fakeCtx.tools.call;
  fakeCtx.tools.call = async () => 'run run_markup01 · success · 910ms · ¥0.0001';
  try {
    const dispatched = (await callRoute('/dispatch', {
      method: 'POST',
      url: '/_dsh-bot-group-chat/dispatch',
      body: {
        groupId,
        text: '写第一章',
        targetIds: fakeMembers.map(([id]) => id),
        dryRun: true,
        pipeline: true,
      },
    })).json();
    assert.equal(dispatched.ok, true, JSON.stringify(dispatched));

    // 等后台跑完（第一棒判失败后流水线会停，第二棒应停在「跳过」）
    let state = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      state = (await callRoute('/state', { url: `/_dsh-bot-group-chat/state?id=${groupId}` })).json().value;
      const busy = state.tasks.some((task) => task.status === 'running' || task.status === 'queued');
      if (!busy) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const [first, second] = state.tasks;
    assert.equal(first.status, 'failed', JSON.stringify(state.tasks));
    assert.match(String(first.error), /没有留下正文/);
    assert.equal(second.status, 'skipped', JSON.stringify(state.tasks));
    assert.match(String(second.error), /没有产出正文/);
    const bubble = state.messages.find((message) => message.taskId === first.id);
    assert.ok(bubble, '第一棒应该有气泡');
    assert.match(String(bubble.text), /这一棒没有留下正文/);
  } finally {
    fakeCtx.tools.call = original;
  }

  await callRoute('/group/delete', {
    method: 'POST',
    url: '/_dsh-bot-group-chat/group/delete',
    body: { groupId },
  });
  await rm(botHome, { recursive: true, force: true }).catch(() => {});
});

console.log(`\n${passed} 项通过${process.exitCode ? '，有失败' : ''}`);

// 临时数据目录用完就删，别在系统 temp 里堆垃圾。
await rm(dataDir, { recursive: true, force: true }).catch(() => {});
