/**
 * dsh-bot-group-chat — host half.
 *
 * 把 ~/.dsh/bot/bots 下已有的 Bot 拉进一个「群」，在群里发一条消息并 @ 某些成员，
 * 每个被 @ 的成员就**真实执行一次任务**（走 @zifeng1023/dsh-bot 注册的 bot_run 工具），
 * 运行报告回流成该成员在群里的一条发言。
 *
 * 为什么是「复用 bot_run」而不是自己跑一份 Runner：
 *   · 预算闸门、dry-run 拦截、快照、记忆、目标全在 RoutineRunner 里，只有这一条路径才
 *     保证群里的执行和 Bot 面板里的执行是同一套行为；
 *   · 不 fork 第三方包的代码，插件升级不会把这里改坏。
 *
 * 本文件只做三件事：群里那份文件的持久化、HTTP 路由、派发与回填。
 * 渲染在 ./client.js。
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 与 package.json 的 name 保持一致（Client 侧用同一个 id 装载）。 */
export const name = 'bot-group-chat';

/**
 * webServer 用来挂路由；tools 用来调 bot_run。
 * llm 不注入：本插件自己不产生任何模型调用，花钱的只有各 Bot 自己那一次运行。
 */
export const inject = ['tools', 'webServer'];

/** Bot 原插件的家目录（只读身份，不改它）。 */
const BOT_HOME = path.join(os.homedir(), '.dsh', 'bot');
/** 本插件自己的数据目录；可以在插件配置里用 dataDir 换掉（测试也用它）。 */
let GROUP_HOME = path.join(os.homedir(), '.dsh', 'bot-group-chat');

const API_PREFIX = '/_dsh-bot-group-chat';

/** 每个群最多保留多少条消息（够翻，不无限长）。 */
const MAX_MESSAGES = 400;
/** 拼进任务提示的群历史条数与单条截断长度。 */
const CONTEXT_MESSAGES = 8;
/** 历史消息带进任务上下文时每条留多少字（小说交接要够看，别再按电报截断）。 */
const CONTEXT_CHARS = 2000;

/** 本次宿主进程的标记：用来识别重启后残留的 running 任务。 */
const BOOT_ID = `boot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

// ---------------------------------------------------------------- 小工具

function makeId(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function nowIso() {
  return new Date().toISOString();
}

function str(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function clampText(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fs.rename(tmp, file);
}

/** 同一个群的所有写操作串行化，避免两个 Bot 同时回填时互相覆盖。 */
const locks = new Map();

function withLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

// ---------------------------------------------------------------- 持久化

/** 版本号从 package.json 读，别在代码里手抄一份（抄了必然过期）。 */
const PKG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'package.json');
let cachedVersion = '';

async function pluginVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    const pkg = JSON.parse(await fs.readFile(PKG_FILE, 'utf8'));
    cachedVersion = typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}

/** 把配置里的 ~ / 相对路径展开成绝对路径。 */
function resolveDir(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  const expanded = text === '~' ? os.homedir() : text.startsWith('~/') || text.startsWith('~\\')
    ? path.join(os.homedir(), text.slice(2))
    : text;
  return path.resolve(expanded);
}

const groupFile = (groupId) => path.join(GROUP_HOME, 'groups', `${groupId}.json`);

async function listGroupFiles() {
  try {
    const entries = await fs.readdir(path.join(GROUP_HOME, 'groups'), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => path.join(GROUP_HOME, 'groups', entry.name));
  } catch {
    return [];
  }
}

/** 读一个群，顺手把「上一个宿主进程留下的 running 任务」标成中断。 */
async function loadGroup(groupId) {
  if (!/^g_[a-z0-9]{4,40}$/.test(String(groupId))) return null;
  const data = await readJson(groupFile(groupId), null);
  if (!data || typeof data !== 'object') return null;
  const group = normalizeGroup(data);
  let dirty = false;
  for (const task of group.tasks) {
    if (task.status === 'running' && task.bootId && task.bootId !== BOOT_ID) {
      task.status = 'failed';
      task.error = task.error ?? '宿主重启，运行中断';
      task.endedAt = task.endedAt ?? nowIso();
      const message = group.messages.find((m) => m.taskId === task.id);
      if (message && message.pending) {
        message.pending = false;
        message.text = message.text || `（运行中断：宿主重启）`;
      }
      dirty = true;
    }
  }
  if (dirty) await writeJsonAtomic(groupFile(group.id), group);
  return group;
}

function normalizeGroup(raw) {
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  return {
    id: str(raw.id),
    name: str(raw.name, '未命名群'),
    memberIds: Array.isArray(raw.memberIds) ? raw.memberIds.filter((id) => typeof id === 'string') : [],
    createdAt: str(raw.createdAt, nowIso()),
    updatedAt: str(raw.updatedAt, nowIso()),
    messages: messages.filter((m) => m && typeof m === 'object').map(normalizeMessage),
    tasks: tasks.filter((t) => t && typeof t === 'object').map(normalizeTask),
  };
}

function normalizeMessage(raw) {
  return {
    id: str(raw.id, makeId('m_')),
    role: raw.role === 'user' ? 'user' : raw.role === 'system' ? 'system' : 'bot',
    text: str(raw.text),
    at: str(raw.at, nowIso()),
    ...(typeof raw.botId === 'string' ? { botId: raw.botId } : {}),
    ...(typeof raw.botName === 'string' ? { botName: raw.botName } : {}),
    ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}),
    ...(typeof raw.report === 'string' ? { report: raw.report } : {}),
    ...(raw.pending === true ? { pending: true } : {}),
  };
}

function normalizeTask(raw) {
  return {
    id: str(raw.id, makeId('t_')),
    botId: str(raw.botId),
    botName: str(raw.botName),
    prompt: str(raw.prompt),
    dryRun: raw.dryRun !== false,
    status: raw.status === 'done' || raw.status === 'failed' ? raw.status : 'running',
    at: str(raw.at, nowIso()),
    ...(typeof raw.endedAt === 'string' ? { endedAt: raw.endedAt } : {}),
    ...(typeof raw.report === 'string' ? { report: raw.report } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    ...(typeof raw.bootId === 'string' ? { bootId: raw.bootId } : {}),
  };
}

async function saveGroup(group) {
  group.updatedAt = nowIso();
  if (group.messages.length > MAX_MESSAGES) {
    const drop = group.messages.length - MAX_MESSAGES;
    group.messages.splice(0, drop);
  }
  // 任务表只保留最近若干条，避免文件无限涨
  if (group.tasks.length > 120) group.tasks.splice(0, group.tasks.length - 120);
  await writeJsonAtomic(groupFile(group.id), group);
  return group;
}

async function writeGroup(groupId, mutate) {
  return withLock(groupId, async () => {
    const group = await loadGroup(groupId);
    if (!group) throw httpError(404, 'NO_SUCH_GROUP', '群不存在');
    const result = await mutate(group);
    await saveGroup(group);
    return result ?? group;
  });
}

// ---------------------------------------------------------------- Bot 名册

let botCache = { at: 0, value: [] };

/** 读 ~/.dsh/bot/bots/*\/identity.json，得到「可以拉进群的人」。 */
async function listBots(force = false) {
  if (!force && Date.now() - botCache.at < 4000) return botCache.value;
  let dirs = [];
  try {
    dirs = (await fs.readdir(path.join(BOT_HOME, 'bots'), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('bot_'))
      .map((entry) => entry.name);
  } catch {
    dirs = [];
  }
  const bots = [];
  for (const dir of dirs) {
    const identity = await readJson(path.join(BOT_HOME, 'bots', dir, 'identity.json'), null);
    if (!identity || typeof identity !== 'object') continue;
    bots.push({
      id: str(identity.id, dir),
      name: str(identity.name, dir),
      role: str(identity.role),
      model: identity.model && typeof identity.model === 'object' ? {
        provider: str(identity.model.provider),
        model: str(identity.model.model),
      } : null,
      budget: identity.budget && typeof identity.budget === 'object' ? {
        dailyCny: Number(identity.budget.dailyCny) || 0,
        monthlyCny: Number(identity.budget.monthlyCny) || 0,
      } : null,
      createdAt: str(identity.createdAt),
    });
  }
  bots.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  botCache = { at: Date.now(), value: bots };
  return bots;
}

// ---------------------------------------------------------------- 调 bot_run

/** 工具返回可能是 { value } / { content } / { results:[{result}] }，尽量取出正文。 */
function unwrapToolResult(res) {
  if (res && typeof res === 'object') {
    if (Array.isArray(res.results) && res.results.length > 0) return unwrapToolResult(res.results[0]?.result);
    if ('value' in res && res.value !== undefined) return unwrapToolResult(res.value);
    if ('content' in res && res.content !== undefined) return res.content;
  }
  return res;
}

function resultToText(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text.trim();
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return value === undefined || value === null ? '' : String(value);
}

/** 取宿主监听端口（用来走 Bot 面板自己的 HTTP 接口做降级）。 */
function webPort(ctx) {
  try {
    const port = Number(ctx?.webServer?.port);
    return Number.isFinite(port) && port > 0 ? port : 0;
  } catch {
    return 0;
  }
}

/** 从运行报告里抠出 run_xxxxxxxx（bot_run 返回的报告带这个 id）。 */
function extractRunId(report) {
  const match = /run_[0-9a-z]{4,}/i.exec(String(report ?? ''));
  return match ? match[0] : '';
}

/**
 * 到 Bot 的运行记录里捞「Bot 实际回了什么」。
 *
 * bot_run 返回的是执行报告（run id / 耗时 / 花费 / 步骤），不含回答正文；
 * 正文在 ~/.dsh/bot/runs/<年>/<月>/<runId>.json 的 steps[].result.output 里。
 * 群里当然要看到回答，所以这里补一手；捞不到就退回收报告全文。
 */
async function readRunReply(report) {
  const runId = extractRunId(report);
  if (!runId) return '';
  const root = path.join(BOT_HOME, 'runs');
  const fileName = `${runId}.json`;

  const findFile = async (dir, depth) => {
    if (depth > 3) return '';
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return '';
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name === fileName) return path.join(dir, entry.name);
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const found = await findFile(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
    return '';
  };

  const file = await findFile(root, 0);
  if (!file) return '';
  try {
    const run = JSON.parse(await fs.readFile(file, 'utf8'));
    const outputs = (Array.isArray(run?.steps) ? run.steps : [])
      .filter((step) => step?.kind === 'llm' && typeof step?.result?.output === 'string')
      .map((step) => step.result.output.trim())
      .filter(Boolean);
    return outputs.length ? outputs[outputs.length - 1] : '';
  } catch {
    return '';
  }
}

/**
 * 让某个 Bot 真实执行一次任务。
 *
 * 主路径：bot_run 工具 —— 这就是 Bot 面板「执行」按钮走的那条，预算闸门、dry-run 拦截、
 * 快照、记忆全在 RoutineRunner 里，只有它才保证群里的执行和面板里一模一样。
 *
 * 退路：宿主不给「在工具调用之外调工具」时，直接打 Bot 插件自己的 HTTP 接口
 * POST /_dsh-bot/run（它同样落在 RoutineRunner.runTask 上，只是少了 dry-run 选项）。
 * 只有真跑才会走退路：演习必须走工具，否则就不是演习了。
 */
async function runBotTask(ctx, { botId, task, dryRun }) {
  const tools = ctx?.tools;
  const args = { botId, task, dryRun: dryRun === true };
  let toolError = '宿主没有可用的 tools 服务';

  if (tools && (typeof tools.call === 'function' || typeof tools.execute === 'function')) {
    try {
      if (typeof tools.call === 'function') return unwrapToolResult(await tools.call('bot_run', args));
      const controller = new AbortController();
      const batch = await tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: `bot-group-chat-${Date.now().toString(36)}`,
            name: 'bot_run',
            arguments: JSON.stringify(args),
          },
        ],
        signal: controller.signal,
      });
      return unwrapToolResult(batch);
    } catch (e) {
      toolError = String(e?.message ?? e);
    }
  }

  if (dryRun === true) {
    throw httpError(502, 'BOT_RUN_FAILED', `演习派发失败（演习只能走 bot_run 工具）：${toolError}`);
  }

  const port = webPort(ctx);
  if (!port) {
    throw httpError(502, 'BOT_RUN_FAILED', `bot_run 调用失败：${toolError}；也拿不到 webServer 端口，无法降级`);
  }
  const response = await fetch(`http://127.0.0.1:${port}/_dsh-bot/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ botId, task, confirm: true }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok === false) {
    throw httpError(
      502,
      'BOT_RUN_FAILED',
      `bot_run 调用失败：${toolError}；降级到 /_dsh-bot/run 也失败：${payload?.message ?? `HTTP ${response.status}`}`,
    );
  }
  return payload?.value;
}

// ---------------------------------------------------------------- 派发

function renderContext(group, members) {
  const nameOf = (botId) => members.find((m) => m.id === botId)?.name ?? botId;
  const lines = group.messages
    .filter((message) => message.role === 'user' || (message.role === 'bot' && !message.pending))
    .slice(-CONTEXT_MESSAGES)
    .map((message) => {
      const who = message.role === 'user' ? '用户' : nameOf(message.botId ?? '');
      return `[${who}] ${clampText(message.text, CONTEXT_CHARS)}`;
    });
  return lines.join('\n');
}

/** 把一条群消息 + 群上下文拼成该 Bot 的任务描述。 */
function buildTaskPrompt({ group, members, bot, text, dryRun, targetNames }) {
  const roster = members.map((m) => `· ${m.name}${m.missing ? '（已不存在）' : m.role ? ` — ${m.role}` : ''}`).join('\n');
  const history = renderContext(group, members);
  return [
    `你正在一个聊天群里工作。`,
    `群名：${group.name}`,
    `群成员：`,
    roster,
    Array.isArray(targetNames) && targetNames.length > 1 ? `这次用户一起点名了：${targetNames.join('、')}（各做各的，不用替别人干）` : '',
    ``,
    history ? `最近的群聊记录（从旧到新）：\n${history}` : `（群里还没有别的消息）`,
    ``,
    `现在用户点名让你处理下面这条：`,
    `"""`,
    text,
    `"""`,
    ``,
    `请直接开始做，做完之后用一段简短的话在群里汇报：你做了什么、产出在哪里（给相对路径）、还有什么没做完。`,
    dryRun ? `注意：本次是演习（dry-run），不要产生真实副作用，只说明你打算怎么做。` : ``,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

/**
 * 派发：立刻落库并返回，真正的执行在后台跑，跑完回填成群里的一条发言。
 */
async function dispatch(ctx, { groupId, text, targetIds, dryRun }) {
  // 派发正文的上限就按"一整章小说"来：正常章节 3000–10000 字，给到 2 万字足够，
  // 再长也不该在派发这一步被悄悄截断（截断会让 bot 拿到半截原文还照写）。
  const prompt = clampText(text, 20000);
  if (!prompt) throw httpError(400, 'EMPTY_TEXT', '消息不能为空');

  const bots = await listBots(true);
  const group = await loadGroup(groupId);
  if (!group) throw httpError(404, 'NO_SUCH_GROUP', '群不存在');

  const members = group.memberIds.map((id) => {
    const bot = bots.find((b) => b.id === id);
    return bot ? { ...bot, missing: false } : { id, name: id, role: '', missing: true };
  });

  const targets = (Array.isArray(targetIds) && targetIds.length > 0 ? targetIds : group.memberIds).filter((id) =>
    group.memberIds.includes(id),
  );
  if (targets.length === 0) throw httpError(400, 'NO_TARGET', '群里没有可派发的成员');

  const userMessage = normalizeMessage({ id: makeId('m_'), role: 'user', text: prompt, at: nowIso() });
  const tasks = [];
  const botMessages = [];

  for (const botId of targets) {
    const member = members.find((m) => m.id === botId);
    if (!member || member.missing) continue;
    const task = normalizeTask({
      id: makeId('t_'),
      botId,
      botName: member.name,
      prompt,
      dryRun: dryRun === true, // 默认真跑；面板上明确勾「演习」才 dryRun
      status: 'running',
      at: nowIso(),
      bootId: BOOT_ID,
    });
    tasks.push(task);
    botMessages.push(
      normalizeMessage({
        id: makeId('m_'),
        role: 'bot',
        botId,
        botName: member.name,
        taskId: task.id,
        text: '',
        at: nowIso(),
        pending: true,
      }),
    );
  }

  if (tasks.length === 0) throw httpError(400, 'NO_TARGET', '被点名的成员都不存在了，先把它们从群里移出去');

  // 注意：这里要拿 writeGroup 返回的「写过之后」的群，
  // 否则拼进任务提示的历史里会漏掉刚发出去的这条消息。
  const fresh = await writeGroup(groupId, (g) => {
    g.messages.push(userMessage, ...botMessages);
    g.tasks.push(...tasks);
    return g;
  });

  // 后台执行：不阻塞 HTTP 响应
  void runAll(ctx, { groupId, group: fresh, members, tasks, prompt });

  // 把「到底派给了谁、谁被跳过了」原样回给前端：选中了却没人执行时，面板要能说清原因。
  const requested = Array.isArray(targetIds) && targetIds.length > 0 ? targetIds : group.memberIds;
  const dispatched = tasks.map((task) => ({ id: task.botId, name: task.botName }));
  const dispatchedIds = new Set(dispatched.map((item) => item.id));
  const skipped = requested
    .filter((id) => !dispatchedIds.has(id))
    .map((id) => ({
      id,
      name: members.find((m) => m.id === id)?.name ?? id,
      reason: group.memberIds.includes(id) ? '这个 Bot 已经不存在了' : '不在群成员里',
    }));

  return { messageId: userMessage.id, taskIds: tasks.map((t) => t.id), targets: dispatched, skipped };
}

async function runAll(ctx, { groupId, group, members, tasks, prompt }) {
  // 把「这一批还点名了谁」也写进任务提示：流水线里下一棒的 Bot 才知道上一步是谁在写。
  const targetNames = tasks.map((task) => task.botName);
  await Promise.all(
    tasks.map(async (task) => {
      const bot = members.find((m) => m.id === task.botId);
      const taskText = buildTaskPrompt({
        group,
        members,
        bot: bot ?? { name: task.botName },
        text: prompt,
        dryRun: task.dryRun,
        targetNames,
      });
      let report = '';
      let reply = '';
      let error = '';
      try {
        const raw = await runBotTask(ctx, { botId: task.botId, task: taskText, dryRun: task.dryRun });
        report = resultToText(raw);
        if (!report) report = '（运行结束，但没有输出）';
        reply = await readRunReply(report);
      } catch (e) {
        error = String(e?.message ?? e);
        report = `⚠️ 执行失败：${error}`;
      }
      try {
        await writeGroup(groupId, (g) => {
          const stored = g.tasks.find((t) => t.id === task.id);
          if (stored) {
            stored.status = error ? 'failed' : 'done';
            stored.endedAt = nowIso();
            if (error) stored.error = error;
            else stored.report = report;
          }
          const message = g.messages.find((m) => m.taskId === task.id);
          if (message) {
            // 气泡主体放回答正文；执行报告收进「运行详情」里，别把群刷满
            message.text = reply || report;
            if (reply && report) message.report = report;
            else delete message.report;
            delete message.pending;
          }
        });
      } catch (e) {
        ctx?.logger?.error?.(`[bot-group-chat] 回填失败: ${e?.message ?? e}`);
      }
    }),
  );
}

// ---------------------------------------------------------------- HTTP

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function writeError(res, error) {
  const status = Number(error?.status) || 500;
  const code = typeof error?.code === 'string' ? error.code : 'INTERNAL';
  writeJson(res, status, { ok: false, code, message: String(error?.message ?? error) });
}

async function readJsonBody(req, limit = 512 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'BODY_TOO_LARGE', '请求体太大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw httpError(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
}

/** 只接受本机来源：这些路由能花真钱，不该被局域网里的页面调到。 */
function isLocalRequest(req) {
  const host = String(req.headers.host ?? '');
  const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

function makeRoutes(ctx) {
  /** 统一的「本机 + 方法」检查；通过返回 null，否则已写好响应并返回 true。 */
  const guard = async (req, res, method) => {
    if (!isLocalRequest(req)) {
      writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: '只接受本机请求' });
      return true;
    }
    if (req.method !== method) {
      writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
      return true;
    }
    return false;
  };

  const ok = (res, value) => writeJson(res, 200, { ok: true, value });
  const fail = (res, e) => writeError(res, e);

  return [
    {
      kind: 'exact',
      path: `${API_PREFIX}/health`,
      handler: async (req, res) => {
        if (await guard(req, res, 'GET')) return;
        const bots = await listBots(true).catch(() => []);
        const groups = await listGroupFiles();
        ok(res, {
          plugin: name,
          version: await pluginVersion(),
          botHome: BOT_HOME,
          groupHome: GROUP_HOME,
          bots: bots.length,
          groups: groups.length,
          canDispatch: Boolean(ctx?.tools && (typeof ctx.tools.call === 'function' || typeof ctx.tools.execute === 'function')),
        });
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/bots`,
      handler: async (req, res) => {
        if (await guard(req, res, 'GET')) return;
        try {
          ok(res, await listBots(true));
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/groups`,
      handler: async (req, res) => {
        if (await guard(req, res, 'GET')) return;
        try {
          const files = await listGroupFiles();
          // 并行读：群一多时别一个个排队（每个群一个文件，各自很小）。
          const loaded = await Promise.all(
            files.map(async (file) => {
              const group = await loadGroup(path.basename(file, '.json')).catch(() => null);
              return group ?? null;
            }),
          );
          const groups = [];
          for (const group of loaded) {
            if (!group) continue;
            groups.push({
              id: group.id,
              name: group.name,
              memberIds: group.memberIds,
              createdAt: group.createdAt,
              updatedAt: group.updatedAt,
              messageCount: group.messages.length,
              lastMessageAt: group.messages.length ? group.messages[group.messages.length - 1].at : group.createdAt,
              running: group.tasks.filter((t) => t.status === 'running').length,
            });
          }
          groups.sort((a, b) => (a.lastMessageAt < b.lastMessageAt ? 1 : -1));
          ok(res, groups);
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/group/create`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const groupName = clampText(body.name, 40) || '新群';
          const memberIds = Array.isArray(body.memberIds) ? body.memberIds.filter((id) => typeof id === 'string') : [];
          const bots = await listBots(true);
          const valid = memberIds.filter((id) => bots.some((b) => b.id === id));
          const group = normalizeGroup({
            id: makeId('g_'),
            name: groupName,
            memberIds: [...new Set(valid)],
            createdAt: nowIso(),
            messages: [],
            tasks: [],
          });
          await saveGroup(group);
          ok(res, group);
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/group/update`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const groupId = str(body.groupId);
          const updated = await writeGroup(groupId, (g) => {
            if (typeof body.name === 'string' && body.name.trim()) g.name = clampText(body.name, 40);
            if (Array.isArray(body.memberIds)) {
              g.memberIds = [...new Set(body.memberIds.filter((id) => typeof id === 'string'))];
            }
            return g;
          });
          ok(res, { id: updated.id, name: updated.name, memberIds: updated.memberIds });
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/group/delete`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const groupId = str(body.groupId);
          if (!/^g_[a-z0-9]{4,40}$/.test(groupId)) throw httpError(400, 'INVALID_ARGS', 'groupId 不合法');
          await fs.rm(groupFile(groupId), { force: true });
          ok(res, { deleted: groupId });
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/group/clear`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const updated = await writeGroup(str(body.groupId), (g) => {
            g.messages = [];
            g.tasks = [];
            return g;
          });
          ok(res, { id: updated.id, messages: 0 });
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/state`,
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
          return;
        }
        if (!isLocalRequest(req)) {
          writeJson(res, 403, { ok: false, code: 'FORBIDDEN' });
          return;
        }
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const groupId = url.searchParams.get('id') ?? '';
          const group = await loadGroup(groupId);
          if (!group) throw httpError(404, 'NO_SUCH_GROUP', '群不存在');
          const bots = await listBots().catch(() => []);
          ok(res, {
            group: { id: group.id, name: group.name, memberIds: group.memberIds, createdAt: group.createdAt },
            members: group.memberIds.map((id) => {
              const bot = bots.find((b) => b.id === id);
              return bot ?? { id, name: id, role: '', missing: true };
            }),
            messages: group.messages,
            tasks: group.tasks.slice(-40),
          });
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/dispatch`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const value = await dispatch(ctx, {
            groupId: str(body.groupId),
            text: str(body.text),
            targetIds: Array.isArray(body.targetIds) ? body.targetIds : undefined,
            dryRun: body.dryRun === true,
          });
          ok(res, value);
        } catch (e) {
          fail(res, e);
        }
      },
    },
  ];
}

// ---------------------------------------------------------------- 入口

export function apply(ctx, config) {
  // 数据目录可配：dataDir（新名字）或 homeDir（旧名字）都认，相对路径按进程工作目录算。
  const custom = resolveDir(config?.dataDir) || resolveDir(config?.homeDir);
  if (custom) GROUP_HOME = custom;
  ctx?.logger?.info?.(`[bot-group-chat] 装载：bots=${path.join(BOT_HOME, 'bots')}，数据=${GROUP_HOME}`);

  let webServer;
  try {
    webServer = ctx.webServer;
  } catch {
    webServer = undefined;
  }
  if (!webServer || typeof webServer.register !== 'function') {
    ctx?.logger?.error?.('[bot-group-chat] 没有 webServer，路由未注册：群聊界面会拿不到数据');
    return;
  }

  for (const route of makeRoutes(ctx)) {
    try {
      const dispose = webServer.register(route);
      if (typeof dispose === 'function') ctx.effect?.(() => dispose, `bot-group-chat: ${route.path}`);
    } catch (e) {
      ctx?.logger?.error?.(`[bot-group-chat] 注册 ${route.path} 失败: ${e?.message ?? e}`);
    }
  }
}
