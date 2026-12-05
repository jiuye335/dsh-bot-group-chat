/**
 * 真机联调：对着正在跑的 DSH 宿主打一遍完整流程。
 *
 * 前提：DSH 已重启，插件 host 半已加载（/_dsh-bot-group-chat/health 不是 404）。
 * 用法：node test/live.mjs [port] [--keep]
 *   默认端到端跑完把验证群删掉；加 --keep 保留群，方便去界面上看。
 */
const port = Number(process.argv[2]) || 49792;
const keep = process.argv.includes('--keep');
const base = `http://127.0.0.1:${port}/_dsh-bot-group-chat`;

/** 所有接口统一包在 { ok, value } 里，这里直接摊平出 value。 */
const call = async (method, path, body) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok === false) {
    throw new Error(`${method} ${path} → HTTP ${response.status} ${payload?.code ?? ''} ${payload?.message ?? ''}`);
  }
  return payload?.value ?? payload;
};

let failures = 0;
const check = (ok, text) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text}`);
  if (!ok) failures += 1;
};

const main = async () => {
  console.log('host:');

  const health = await call('GET', '/health');
  check(health?.plugin === 'bot-group-chat', `GET /health 通了（Bot ${health?.bots} 个 / 群 ${health?.groups} 个 / 可派发 ${health?.canDispatch}）`);

  const list = await call('GET', '/bots');
  check(Array.isArray(list) && list.length > 0, `GET /bots 读到 ${list?.length} 个：${(list ?? []).map((b) => b.name).join('、')}`);
  if (!Array.isArray(list) || list.length === 0) throw new Error('没有 Bot 可拉进群');

  const group = await call('POST', '/group/create', {
    name: `联调群-${new Date().toISOString().slice(11, 19)}`,
    memberIds: list.slice(0, 2).map((b) => b.id),
  });
  const groupId = group?.id;
  check(Boolean(groupId), `建群成功 groupId=${groupId}`);
  check((group?.memberIds ?? []).length === Math.min(2, list.length), `群成员 ${group?.memberIds?.length} 个`);

  const targets = list.slice(0, 2).map((b) => b.id);
  const dispatched = await call('POST', '/dispatch', {
    groupId,
    text: '各用一句话说明你负责什么，然后说“群聊通道正常”。',
    targetIds: targets,
    dryRun: true,
  });
  check((dispatched?.taskIds ?? []).length === targets.length, `派发成功，生成 ${dispatched?.taskIds?.length} 个任务`);

  const deadline = Date.now() + 180_000;
  let state = null;
  while (Date.now() < deadline) {
    state = await call('GET', `/state?id=${encodeURIComponent(groupId)}`);
    const running = (state?.tasks ?? []).filter((t) => t.status === 'running').length;
    const pending = (state?.messages ?? []).filter((m) => m.pending).length;
    if (running === 0 && pending === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  const tasks = state?.tasks ?? [];
  const messages = state?.messages ?? [];
  check(tasks.length === targets.length, `任务数对得上（${tasks.length}）`);
  check(tasks.every((t) => t.status !== 'running'), `所有任务已收尾：${tasks.map((t) => `${t.botName}=${t.status}`).join(' / ')}`);
  check(messages.some((m) => m.role === 'user'), '用户消息已落库');
  const botMessages = messages.filter((m) => m.role === 'bot');
  check(botMessages.length === targets.length && botMessages.every((m) => !m.pending), `${botMessages.length} 条 Bot 消息已回填、无挂起`);
  const answered = botMessages.filter((m) => m.text && !m.text.startsWith('⚠️'));
  check(answered.length === targets.length, `${answered.length} 条回复有正文`);

  console.log('\n会话内容：');
  for (const message of messages) {
    const who = message.role === 'user' ? '我' : message.botName || 'Bot';
    const head = message.text ? message.text.split('\n')[0].slice(0, 90) : '（空）';
    console.log(`  [${who}] ${head}`);
  }

  for (const task of tasks.filter((t) => t.status === 'failed')) {
    console.log(`  ! ${task.botName} 失败：${task.error}`);
  }

  if (!keep) {
    await call('POST', '/group/delete', { groupId });
    console.log('\n  （验证群已删除；加 --keep 可保留）');
  } else {
    console.log(`\n  验证群保留：${groupId}`);
  }

  console.log(`\n${failures === 0 ? '真机联调全部通过' : `${failures} 项失败`}`);
  process.exitCode = failures === 0 ? 0 : 1;
};

main().catch((e) => {
  console.error(`\n中断：${e?.message ?? e}`);
  console.error('若 health 是 404，说明宿主还没加载插件 —— 先重启 DSH。');
  process.exitCode = 1;
});
