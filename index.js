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
import zlib from 'node:zlib';

/** 与 package.json 的 name 保持一致（Client 侧用同一个 id 装载）。 */
export const name = 'bot-group-chat';

/**
 * webServer 用来挂路由；tools 用来调 bot_run。
 * llm 不注入：本插件自己不产生任何模型调用，花钱的只有各 Bot 自己那一次运行。
 */
export const inject = ['tools', 'webServer'];

/** Bot 原插件的家目录（只读身份，不改它）；配置里可以用 botHome 换掉（测试也用它）。 */
let BOT_HOME = path.join(os.homedir(), '.dsh', 'bot');
/** 本插件自己的数据目录；可以在插件配置里用 dataDir 换掉（测试也用它）。 */
let GROUP_HOME = path.join(os.homedir(), '.dsh', 'bot-group-chat');

const API_PREFIX = '/_dsh-bot-group-chat';

/** 每个群最多保留多少条消息（够翻，不无限长）。 */
const MAX_MESSAGES = 400;
/** 拼进任务提示的群历史条数与单条截断长度。 */
const CONTEXT_MESSAGES = 8;
/** 历史消息带进任务上下文时每条留多少字（小说交接要够看，别再按电报截断）。 */
const CONTEXT_CHARS = 2000;

/**
 * 群进度卡：给 Bot 的「压缩版上下文」。
 *
 * 为什么要它：一条消息派出六棒时，每棒都带「最近 8 条 × 2000 字」的原始记录，几万字反复
 * 喂进 6 个模型调用里，钱和时间都花在重复读同一段历史上。进度卡只留「已经定了什么、
 * 进度到哪、还差什么改」，原文留在群里给人看（Bot 要细节还能 group_read）。
 */
const CARD_FIELDS = ['setting', 'outline', 'chapters', 'toFix'];
/** 卡里每段最多多少字（注入时再收一次，防止一张卡把预算吃光）。 */
const CARD_FIELD_CHARS = 700;
/** 有进度卡时，原始历史只带最近几条（剩下的靠卡和 group_read）。 */
const CARD_MESSAGES = 3;
/** 一张卡渲染出来最多多少字。 */
const CARD_TOTAL_CHARS = 2400;

/**
 * 群资料：作者把自己的 Word/txt 丢进群，Bot 用 group_doc 读。
 *
 * 为什么要这个：Bot 跑起来只有 http_get 加插件注册的群总线工具，**没有文件系统** ——
 * 作者说「我把这段设定写在 Word 里」时，它既打不开也没有路径可给。所以由插件收文件、
 * 抽正文（.docx 就地解 zip 读 word/document.xml，不引第三方库），Bot 再按段来读。
 */
const DOC_MAX_BYTES = 8 * 1024 * 1024;
/** 单个资料抽出来的正文上限（超出截断，避免一份巨长的稿子吃光预算）。 */
const DOC_MAX_CHARS = 400000;
/** group_doc 一次返回多少字（要更多就带 offset 继续读）。 */
const DOC_READ_CHARS = 6000;
/** 认得的扩展名（.doc 是老的二进制格式，解不了，让作者另存为 .docx）。 */
const DOC_EXTS = ['.docx', '.txt', '.md', '.markdown', '.json', '.csv'];

/**
 * 归档摘要：归档的同时，让一个 Bot 把「以后不能忘的点」压成几行。
 *
 * 为什么要它：光把原文收起来，伏笔、刚定的设定、人物状态会跟着原文一起沉底 ——
 * 写到第十章就对不上第一章了。所以归档时挑一个 Bot 读一遍这批记录，输出四段短清单；
 * 之后每次派发都带上这几百字，等于「原文沉底、关键点浮上来」。
 */
const DIGEST_MAX_CHARS = 1200;
/** 喂给提炼 Bot 的原文上限（超长就截，宁可少喂也别把预算吃光）。 */
const DIGEST_PROMPT_CHARS = 20000;
/** 每批摘要拼进任务提示时留多少字。 */
const DIGEST_RENDER_CHARS = 500;
/** 任务提示里最多带最近几批摘要。 */
const DIGEST_RENDER_BATCHES = 3;
/** 提炼 Bot 一个字都没留时给作者看的说明。 */
const DIGEST_EMPTY_ERROR = '这一轮没有留下可用的关键点';

/**
 * 一棒跑完却没留下任何正文时用的错误说明。
 *
 * 真实故障（2026-12-06）：模型把工具调用当成正文写出来（`<tool_code>…</tool_code>`、
 * `<｜｜DSML｜｜ …>`），插件剥完壳就只剩空字符串 —— 这等于这一棒什么也没交。
 * 以前会当成成功、把空壳往下传，流水线看起来跑完了其实什么都没产出；现在判失败、停在这一棒。
 */
const EMPTY_REPLY_ERROR = '模型这一轮只输出了工具调用标记，没有留下正文';

/** 判断一棒算不算「白跑」：能读到运行记录、没正文、也没用 group_post 交过东西。 */
function isDryRunStage({ cancelled, error, reply, posted, runFound }) {
  if (cancelled || error) return false;
  if (!runFound) return false; // 读不到运行记录时不敢下结论，按原来的「回报告」处理
  return !str(reply) && !posted;
}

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

/** 「3 分钟前」这种粗粒度时间：进度卡的更新戳用，别在提示里塞 ISO 串。 */
function fmtAgo(iso) {
  const ms = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(ms)) return '';
  const diff = Date.now() - ms;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  return `${Math.floor(diff / 86400e3)} 天前`;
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
    if ((task.status === 'running' || task.status === 'queued') && task.bootId && task.bootId !== BOOT_ID) {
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
    // 主编：用户只说一句话时，由它判断该派给谁、按什么顺序。空串＝自动认（名字里带「主编」的那个）。
    managerId: str(raw.managerId),
    createdAt: str(raw.createdAt, nowIso()),
    updatedAt: str(raw.updatedAt, nowIso()),
    // 进度卡是「替 Bot 省上下文」的那张纸；老群没有就是四段空文本
    card: normalizeCard(raw.card),
    // 归档：写完一章就把它那批记录收起来，后面的 Bot 不再重读
    archives: Array.isArray(raw.archives)
      ? raw.archives.filter((item) => item && typeof item === 'object').map((item) => ({
        id: str(item.id, makeId('arc_')),
        title: str(item.title, '未命名批次'),
        createdAt: str(item.createdAt, nowIso()),
        messageCount: Number(item.messageCount) || 0,
        charCount: Number(item.charCount) || 0,
        // 归档摘要（关键点）：pending = 提炼中的、done = 已生成、failed/skipped = 没提炼出来
        ...(str(item.digest) ? { digest: clampText(str(item.digest), DIGEST_MAX_CHARS) } : {}),
        ...(str(item.digestStatus) ? { digestStatus: str(item.digestStatus) } : {}),
        ...(str(item.digestBot) ? { digestBot: str(item.digestBot) } : {}),
        ...(str(item.digestAt) ? { digestAt: str(item.digestAt) } : {}),
        ...(str(item.digestError) ? { digestError: str(item.digestError) } : {}),
      }))
      : [],
    // 群资料：作者丢进来的 Word/txt，Bot 用 group_doc 读（群记录只存文件名和字数）
    docs: Array.isArray(raw.docs) ? raw.docs.filter((doc) => doc && typeof doc === 'object').map(normalizeDoc) : [],
    messages: messages.filter((m) => m && typeof m === 'object').map(normalizeMessage),
    tasks: tasks.filter((t) => t && typeof t === 'object').map(normalizeTask),
  };
}

/**
 * 把「当前还没归档的消息」打包成一批归档。
 *
 * 目的：写完第一章、开始写第二章时，第一章那几万字没必要再喂给每个 Bot。
 * 归档不等于删除 —— 记录还在群里（面板上能翻），只是不再进任务上下文、group_read 默认也读不到。
 */
function archiveOld(group, { title } = {}) {
  const fresh = group.messages.filter((message) => !message.archived);
  if (fresh.length === 0) return null;
  const id = makeId('arc_');
  const charCount = fresh.reduce((sum, message) => sum + String(message.text ?? '').length, 0);
  for (const message of group.messages) {
    if (message.archived) continue;
    message.archived = true;
    message.archiveId = id;
  }
  // 已结束的任务一起归档；还在跑的不动
  for (const task of group.tasks) {
    if (task.archived) continue;
    if (!['done', 'failed', 'skipped', 'cancelled'].includes(task.status)) continue;
    task.archived = true;
    task.archiveId = id;
  }
  group.archives = Array.isArray(group.archives) ? group.archives : [];
  const record = {
    id,
    title: clampText(str(title).trim() || `第 ${group.archives.length + 1} 批`, 60),
    createdAt: nowIso(),
    messageCount: fresh.length,
    charCount,
  };
  group.archives.push(record);
  // 归档记录也不能无限涨
  if (group.archives.length > 40) group.archives.splice(0, group.archives.length - 40);
  return record;
}

/** 谁来提炼关键点：优先「设定库 / 大纲 / 资料库」，其次主编，最后第一个活着的成员。 */
function pickDigestBot(members) {
  const alive = (members ?? []).filter((member) => member && !member.missing);
  if (alive.length === 0) return null;
  const suited = alive.find((member) => /设定|大纲|年表|资料库/.test(`${member.name} ${member.role ?? ''}`));
  if (suited) return suited;
  const manager = alive.find((member) => /主编|管理者|总管|导演|协调/.test(member.name));
  return manager ?? alive[0];
}

/** 让提炼 Bot 读一批原文、只回四段短清单。 */
function buildDigestPrompt({ group, bot, batch }) {
  const body = (batch ?? [])
    .filter((message) => !message.pending)
    .map((message) => `【${message.role === 'user' ? '作者' : message.botName || 'Bot'}】${message.text}`)
    .join('\n');
  return [
    `【归档提关键点】你是「${bot.name}」。作者刚把「${group.name}」里的一批记录归档了。`,
    `这些原文之后不会再进任何人的上下文，所以你得把「以后写下去不能忘的东西」压成一份短清单。`,
    ``,
    `只输出下面四段，每段 2-4 条，每条一行、以 · 开头，总字数不超过 800：`,
    `【伏笔与谜团】埋了什么、还没揭的（谁在查什么、谁藏了什么、什么话没说透）`,
    `【新定下的设定】人物 / 能力 / 等级 / 势力 / 规则 —— 以后会和原文对上的那些`,
    `【人物状态变化】谁跟谁的关系变了、谁知道了什么、谁受伤或失去了什么`,
    `【下一章要接的】时间、地点、谁在等谁、正在发生什么`,
    ``,
    `规矩：只写这一批里写明的；拿不准的写成「疑似：…」；不要复述剧情、不要评论、不要写建议；`,
    `宁可少写，也别把没发生的事写进来。`,
    ``,
    `--- 本批记录 ---`,
    clampText(body, DIGEST_PROMPT_CHARS),
  ].join('\n');
}

/** 把最近几批的归档摘要拼成任务提示里的一段（没有摘要就返回空串）。 */
function renderArchiveDigests(group, limit = DIGEST_RENDER_BATCHES) {
  const done = (group.archives ?? []).filter((item) => str(item.digest).trim() !== '').slice(-limit);
  if (done.length === 0) return '';
  return [
    `【已归档章节的关键点】原文已经收起来了，但下面几行是不许忘的（写到后面要跟它对得上）：`,
    ...done.map((item) => `【${clampText(item.title, 24)}】\n${clampText(item.digest, DIGEST_RENDER_CHARS)}`),
  ].join('\n');
}

/**
 * 跑一次「归档提关键点」。
 *
 * 它是一次普通的 bot 运行（走 runBotTask，预算/锁/记忆都照旧），只是结果不回群、
 * 而是写进归档记录里；之后每次派发由 renderArchiveDigests 带上。
 */
async function runDigest(ctx, { groupId, archiveId, task, prompt }) {
  const { key, run } = beginRun(groupId, task.id);
  let cancelled = false;
  let error = '';
  let digest = '';
  try {
    const work = runBotTask(ctx, { botId: task.botId, task: prompt, dryRun: false }).then(
      (value) => ({ value }),
      (failure) => ({ error: failure }),
    );
    const outcome = await Promise.race([work, run.done]);
    if (outcome === CANCELLED || run.cancelled) {
      cancelled = true;
    } else if (outcome.error) {
      error = String(outcome.error?.message ?? outcome.error);
    } else {
      digest = clampText(await readRunReply(resultToText(outcome.value) || ''), DIGEST_MAX_CHARS);
      if (!digest) error = DIGEST_EMPTY_ERROR;
    }
  } finally {
    endRun(key);
  }
  await writeGroup(groupId, (group) => {
    const stored = group.tasks.find((item) => item.id === task.id);
    if (stored) {
      stored.status = cancelled ? 'cancelled' : error ? 'failed' : 'done';
      stored.endedAt = nowIso();
      if (error) stored.error = error;
      else if (!cancelled) stored.report = '归档关键点已生成';
    }
    const record = (group.archives ?? []).find((item) => item.id === archiveId);
    if (record) {
      record.digestStatus = cancelled ? 'skipped' : error ? 'failed' : 'done';
      record.digestAt = nowIso();
      if (error) record.digestError = error;
      else if (!cancelled) record.digest = digest;
    }
    return group;
  }).catch(() => null);
}

function normalizeCard(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const card = {};
  for (const field of CARD_FIELDS) card[field] = str(source[field]);
  card.updatedAt = str(source.updatedAt);
  card.updatedBy = str(source.updatedBy);
  return card;
}

/** 卡里有没有内容（全空就当没有卡，退回按原始历史走）。 */
function hasCardContent(card) {
  if (!card || typeof card !== 'object') return false;
  return CARD_FIELDS.some((field) => str(card[field]).trim() !== '');
}

/** 把进度卡渲染成提示里的一段（没内容就返回空串）。 */
function renderCard(card) {
  if (!hasCardContent(card)) return '';
  const labels = { setting: '设定要点', outline: '大纲进度', chapters: '已完成章节', toFix: '待改要点' };
  const parts = [];
  for (const field of CARD_FIELDS) {
    const value = str(card[field]).trim();
    if (!value) continue;
    parts.push(`【${labels[field]}】\n${clampText(value, CARD_FIELD_CHARS)}`);
  }
  const body = clampText(parts.join('\n'), CARD_TOTAL_CHARS);
  const stamp = card.updatedAt ? `（更新于 ${fmtAgo(card.updatedAt)}${card.updatedBy ? `，${card.updatedBy}` : ''}）` : '';
  return `【群进度卡】这是这个群目前的「已定事实」，比原始聊天记录更可信${stamp}：\n${body}`;
}

/**
 * 模型有时会把工具调用「写」进正文里 —— `<tool_code>{...}</tool_code>` 或
 * `<｜｜DSML｜｜ invoke ...>` 那一套。群里不该看到这些东西：一是难看，
 * 二是后面的 Bot 用 group_read 读到会当成范例跟着学，越传越脏。
 *
 * 这里只剥壳，不动真话：剥完还有字就是正文，剥完是空的说明它这一轮只调了工具。
 */
function stripToolMarkup(text) {
  const raw = String(text ?? '');
  if (!raw) return '';
  let out = raw.replace(/<tool_code>[\s\S]*?<\/tool_code>/gi, '\n');
  out = out
    .split('\n')
    .filter((line) => !line.includes('｜｜DSML｜｜') && !/^\s*<\/?tool_code>\s*$/i.test(line))
    .join('\n');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function normalizeMessage(raw) {
  return {
    id: str(raw.id, makeId('m_')),
    role: raw.role === 'user' ? 'user' : raw.role === 'system' ? 'system' : 'bot',
    text: stripToolMarkup(str(raw.text)),
    at: str(raw.at, nowIso()),
    ...(typeof raw.botId === 'string' ? { botId: raw.botId } : {}),
    ...(typeof raw.botName === 'string' ? { botName: raw.botName } : {}),
    ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}),
    ...(typeof raw.report === 'string' ? { report: raw.report } : {}),
    // via = 这条是「谁派下来的」（主编派给码字那种嵌套派发），面板上要标出来
    ...(typeof raw.via === 'string' ? { via: raw.via } : {}),
    ...(typeof raw.runId === 'string' ? { runId: raw.runId } : {}),
    ...(raw.pending === true ? { pending: true } : {}),
    // 归档标记：存着原文，但不再进任务上下文、group_read 默认也不读
    ...(raw.archived === true ? { archived: true, archiveId: str(raw.archiveId) } : {}),
  };
}

function normalizeTask(raw) {
  return {
    id: str(raw.id, makeId('t_')),
    botId: str(raw.botId),
    botName: str(raw.botName),
    prompt: str(raw.prompt),
    dryRun: raw.dryRun !== false,
    // queued = 流水线里还没轮到的棒；skipped = 前面某一棒失败/被停止后放弃的；cancelled = 用户点了停止
    status: ['queued', 'skipped', 'done', 'failed', 'cancelled'].includes(raw.status) ? raw.status : 'running',
    at: str(raw.at, nowIso()),
    ...(raw.round === 2 ? { round: 2 } : {}),
    ...(typeof raw.endedAt === 'string' ? { endedAt: raw.endedAt } : {}),
    ...(typeof raw.report === 'string' ? { report: raw.report } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    ...(typeof raw.bootId === 'string' ? { bootId: raw.bootId } : {}),
    ...(typeof raw.via === 'string' ? { via: raw.via } : {}),
    ...(typeof raw.runId === 'string' ? { runId: raw.runId } : {}),
    // 主编编排里，这一棒具体要干什么（不是用户原话，而是主编写的任务）
    ...(typeof raw.instruction === 'string' && raw.instruction ? { instruction: raw.instruction } : {}),
    ...(raw.archived === true ? { archived: true, archiveId: str(raw.archiveId) } : {}),
    // 归档摘要任务：digestFor 指向它是为哪一批归档提的关键点
    ...(typeof raw.digestFor === 'string' && raw.digestFor ? { digestFor: raw.digestFor } : {}),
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
async function findRunFile(runId) {
  if (!runId) return '';
  const root = path.join(BOT_HOME, 'runs');
  const fileName = `${runId}.json`;

  const walk = async (dir, depth) => {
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
      const found = await walk(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
    return '';
  };

  return walk(root, 0);
}

/** 读一条运行记录；读不到返回 null。 */
async function loadRun(runId) {
  const file = await findRunFile(runId);
  if (!file) return null;
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 运行记录里最后一条 llm 输出就是这条 run 的回答正文（工具调用标记要剥掉）。 */
function lastLlmOutput(run) {
  const outputs = (Array.isArray(run?.steps) ? run.steps : [])
    .filter((step) => step?.kind === 'llm' && typeof step?.result?.output === 'string')
    .map((step) => stripToolMarkup(step.result.output))
    .filter(Boolean);
  return outputs.length ? outputs[outputs.length - 1] : '';
}

async function readRunReply(report) {
  const run = await loadRun(extractRunId(report));
  return run ? lastLlmOutput(run) : '';
}

/** 从运行记录的花费里拿个数（不同版本字段名不一样，能拿就拿）。 */
function runCost(run) {
  const usage = run?.usage;
  const value = usage?.costCny ?? usage?.cost ?? usage?.totalCostCny;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 纯函数：从一条运行记录里抠出「它派给下游的 bot_run 调用」。
 *
 * 只负责认调用，不去读下游 run（读文件的事交给 readNestedDispatches），
 * 这样测试可以直接喂一个假的 run 对象进来。
 */
function nestedCallsFromRun(run) {
  if (!run || !Array.isArray(run.steps)) return [];
  const calls = [];
  for (const step of run.steps) {
    if (step?.kind !== 'tool' || step?.name !== 'bot_run') continue;
    let args = step.args;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    const botId = typeof args?.botId === 'string' ? args.botId : '';
    const runId = extractRunId(step?.result);
    if (!botId || !runId) continue;
    if (calls.some((item) => item.runId === runId)) continue;
    calls.push({
      runId,
      botId,
      task: clampText(typeof args?.task === 'string' ? args.task : '', 400),
      dryRun: args?.dryRun === true,
    });
  }
  return calls;
}

/**
 * 把「某个 Bot 在自己那一轮里又派给了谁」找出来。
 *
 * 主编这类管理型 Bot 会在自己的 run 里调 bot_run 派活给下游（大纲/码字/编辑…），
 * 这些下游 run 的正文读者在群里根本看不到（主编的 bot_run 只回运行状态）。
 * 这里顺着主编 run 的 tool 步骤把下游 run 一个个捞出来，交给调用方补成群消息。
 */
async function readNestedDispatches(runId) {
  if (!runId) return [];
  const run = await loadRun(runId);
  if (!run) return [];

  const found = [];
  for (const call of nestedCallsFromRun(run)) {
    const nested = await loadRun(call.runId);
    const text = nested ? lastLlmOutput(nested) : '';
    const cost = runCost(nested);
    found.push({
      ...call,
      status: nested?.status === 'success' ? 'done' : 'failed',
      at: nested?.startedAt || '',
      endedAt: nested?.endedAt || '',
      text,
      report: `run ${call.runId} · ${nested?.status ?? 'unknown'}${cost !== null ? ` · ¥${cost.toFixed(4)}` : ''}`,
    });
  }
  return found;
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

function renderContext(group, members, limit = CONTEXT_MESSAGES) {
  const nameOf = (botId) => members.find((m) => m.id === botId)?.name ?? botId;
  const lines = group.messages
    // 归档过的记录不再进上下文：这正是「写第二章时别再把第一章读一遍」的地方
    .filter((message) => !message.archived)
    .filter((message) => message.role === 'user' || (message.role === 'bot' && !message.pending))
    .slice(-limit)
    .map((message) => {
      const who = message.role === 'user' ? '用户' : nameOf(message.botId ?? '');
      return `[${who}] ${clampText(message.text, CONTEXT_CHARS)}`;
    });
  return lines.join('\n');
}

/** 把一条群消息 + 群上下文拼成该 Bot 的任务描述。 */
function buildTaskPrompt({ group, members, bot, botId, text, dryRun, targetNames, stage, round, instruction }) {
  const roster = members.map((m) => `· ${m.name}${m.missing ? '（已不存在）' : m.role ? ` — ${m.role}` : ''}`).join('\n');
  // 有进度卡就少喂原始历史：卡里是压缩过的「已定事实」，原文留给 group_read
  const card = renderCard(group.card);
  const history = renderContext(group, members, card ? CARD_MESSAGES : CONTEXT_MESSAGES);
  const docs = Array.isArray(group.docs) ? group.docs : [];
  const selfId = str(botId) || str(bot?.id);
  return [
    `你正在一个聊天群里工作。`,
    `群名：${group.name}（群 id：${group.id}；你的 bot id：${selfId || '（未知）'}）`,
    `群成员：`,
    roster,
    Array.isArray(targetNames) && targetNames.length > 1 ? `这次用户一起点名了：${targetNames.join('、')}（各做各的，不用替别人干）` : '',
    card ? `` : '',
    card,
    renderArchiveDigests(group),
    ``,
    history
      ? `${card ? '最近的群聊记录（卡里没有的细节才看这里）' : '最近的群聊记录（从旧到新）'}：\n${history}`
      : `（群里还没有别的消息）`,
    ``,
    docs.length > 0
      ? [
          `【群资料】作者传进群的文件（要正文用 group_doc，先 action="list" 或直接 action="read" 带 name）：`,
          ...docs.slice(0, 20).map((doc) => `- 《${doc.name}》${doc.chars} 字`),
        ].join('\n')
      : '',
    `【群总线】群里有专门的几个工具，成果一定要走它们，否则别人在群里看不到：`,
    `- group_post：参数 text 放完整内容（正文/大纲/审稿意见直接贴，最多 2 万字），会自动发进群并署名你；`,
    `- group_read：想看群里前面谁写了什么就用它（默认最近 20 条）。`,
    `- group_note：更新群进度卡（设定要点 setting / 大纲进度 outline / 已完成章节 chapters / 待改要点 toFix）。`,
    `  写完一章、定下新设定、或给出关键修改意见之后，**顺手更新对应那一段**，下一棒就不用重读几万字聊天记录。`,
    docs.length > 0
      ? `- group_doc：作者传进群的资料（Word/txt）可以用它读：先 action="list" 看有哪些，再 action="read" 带 name 读正文（一次 6000 字，长文用 offset 接着读）。`
      : '',
    `- 你派活给下游时，能在 task 里把上游正文贴过去就贴过去；贴不下就在 task 里写明「先用 group_read 看群里的最新正文」。`,
    `- 要调工具就直接调用；别把 <tool_code>{…}</tool_code> 或 <｜｜DSML｜｜ …> 这类调用标记写进回复正文（群里只放给人看的内容，写进去会被当成正文发出来）。`,
    round === 2
      ? [
          ``,
          `【第 2 轮 · 改稿】群里已经有第一版和各家的意见，这一轮不是推倒重写：`,
          `- 先把群记录读一遍：第一版正文是谁写的、编辑/校对/读者给了什么意见、你自己上一稿长什么样；`,
          `- 挑出真正要改的点，按「跟大纲不一致 > 读起来像 AI > 错别字」排优先级，别为了改而改；`,
          `- 该出正文的，就交出完整的第二稿：整篇贴出来（不要只给「改了什么」的说明），末尾附三行以内的关键改动清单；`,
          `- 该给意见的，就把建议落到具体句子，别只说「可以更好」；`,
          `- 已经拍板通过的段落不要动，改稿要能看出和第一版哪里不同。`,
        ].join('\n')
      : '',
    stage
      ? [
          ``,
          `【流水线】这是第 ${stage.index}/${stage.total} 棒，你是「${stage.name}」。`,
          stage.upstreamText
            ? `上一棒「${stage.upstreamName}」的产出（基于它继续干，别推倒重来）：\n"""\n${stage.upstreamText}\n"""`
            : `你是第一棒：按你在这个群里的职责把这一棒做出来。`,
          `流水线由插件负责接力 —— 下一棒会自动拿到你的成果，你不需要调用 bot_run 再派一遍活。`,
        ].join('\n')
      : '',
    instruction
      ? [``, `【这一棒的具体任务（来自主编的编排）】`, instruction].join('\n')
      : '',
    ``,
    `现在用户点名让你处理下面这条：`,
    `"""`,
    text,
    `"""`,
    ``,
    stage
      ? `请直接开始做。做完后先把成果用 group_post 发进群（下一棒和用户都靠它接续），再回一段简短汇报：你做了什么、关键产出是什么、有没有不确定的地方。`
      : `请直接开始做，做完之后用一段简短的话在群里汇报：你做了什么、产出在哪里（给相对路径）、还有什么没做完。`,
    dryRun ? `注意：本次是演习（dry-run），不要产生真实副作用，只说明你打算怎么做。` : ``,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

// ---------------------------------------------------------------- 主编编排

const PLAN_MAX_STEPS = 8;

/** 谁是这个群的主编：群设置里指定的优先，否则按名字认（主编 / 管理者 / 总管 / 导演 / 协调）。 */
function computeManager(group, members) {
  const byId = new Map(members.map((m) => [m.id, m]));
  const picked = group.managerId ? byId.get(group.managerId) : null;
  if (picked && !picked.missing) return picked;
  const guess = members.find((m) => !m.missing && /主编|管理者|总管|导演|协调/.test(m.name));
  return guess ?? null;
}

/** 让主编先出一份编排：谁、按什么顺序、每一棒要什么。只认 JSON。 */
function buildPlanPrompt({ group, members, text, dryRun }) {
  const roster = members
    .filter((m) => !m.missing)
    .map((m) => `- ${m.name}（botId：${m.id}）${m.role ? `：${clampText(m.role, 60)}` : ''}`)
    .join('\n');
  const card = renderCard(group.card);
  const history = renderContext(group, members, CARD_MESSAGES);
  return [
    `【主编编排】你是这个群的主编。用户只说了一句话，剩下由你编排：谁做、按什么顺序做、每一棒具体干什么。`,
    `群名：${group.name}`,
    `群成员（只能从这里面挑）：`,
    roster,
    card ? `${card}` : '',
    history ? `最近的群聊记录：\n${history}` : '',
    ``,
    `用户这句话是：`,
    `"""`,
    clampText(text, 4000),
    `"""`,
    ``,
    `编排规则：`,
    `- 只挑真正需要的人，别为了凑数把全群拉上；一句话能答完的就只排一个人。`,
    `- 顺序要接得上：谁先产出、谁基于谁的产出继续。最多 ${PLAN_MAX_STEPS} 棒。`,
    `- 每一棒的 task 要写成给那个 Bot 看的完整任务 —— 它看不到你和用户的对话，只能看到你写的这段 + 群记录。`,
    `- 需要上一棒产出时明确写「基于上一棒」，插件会自动把上一棒的正文贴给它。`,
    ``,
    `只输出下面这种 JSON，不要解释、不要 Markdown 代码块：`,
    `{"reason":"一句话说明为什么这么排","steps":[{"botId":"bot_xxx","task":"这一棒具体要它干什么"}]}`,
    dryRun ? `注意：这是演习（dry-run）。` : '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** 从主编的回答里抠出编排；抠不出来返回 null（调用方退回流水线）。 */
function parsePlan(text, members) {
  const source = String(text ?? '');
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let data;
  try {
    data = JSON.parse(source.slice(start, end + 1));
  } catch {
    return null;
  }
  const rawSteps = Array.isArray(data?.steps) ? data.steps : [];
  const byId = new Map(members.map((m) => [m.id, m]));
  const byName = new Map(members.map((m) => [m.name, m]));
  const steps = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== 'object') continue;
    const botId =
      str(item.botId) || str(byName.get(str(item.name))?.id) || str(byName.get(str(item.bot))?.id);
    const task = str(item.task) || str(item.instruction);
    const member = byId.get(botId);
    if (!member || member.missing || !task) continue;
    steps.push({ botId, name: member.name, task: clampText(task, 4000) });
    if (steps.length >= PLAN_MAX_STEPS) break;
  }
  if (steps.length === 0) return null;
  return { reason: str(data?.reason), steps };
}

/** 把编排拆成的几棒落库（排队状态），返回可交给 runPipeline 执行的任务列表。 */
async function appendStageTasks(groupId, steps, { managerName, prompt, dryRun, round }) {
  const tasks = steps.map((step) =>
    normalizeTask({
      id: makeId('t_'),
      botId: step.botId,
      botName: step.name,
      prompt,
      dryRun,
      status: 'queued',
      at: nowIso(),
      bootId: BOOT_ID,
      instruction: step.task,
      via: managerName,
      ...(round === 2 ? { round: 2 } : {}),
    }),
  );
  await writeGroup(groupId, (g) => {
    g.tasks.push(...tasks);
    return g;
  });
  return tasks;
}

/**
 * 主编编排：先问主编「这活怎么排」，拿到 JSON 之后由插件一棒一棒执行。
 * 好处是用户只说一句话；派单的判断交给主编，接力和上下文由插件保证（正文不会丢）。
 * 主编的回答不是 JSON（比如它又去派活了）时，退回「按群成员顺序跑一遍」的流水线。
 */
async function runPlan(ctx, { groupId, group, members, planTask, prompt, dryRun, round }) {
  const manager = computeManager(group, members);
  if (!manager) return;

  const planText = buildPlanPrompt({ group, members: members, text: prompt, dryRun });
  const { cancelled, error = '', report = '', reply = '', posted = false, runFound = false } = await runStage(ctx, {
    groupId,
    task: planTask,
    taskText: planText,
    dryRun,
  });
  // 主编这一轮白跑（只有工具标记、没正文也没交东西）：别拿空编排去跑全群，直接停在这里说清楚
  const planDry = isDryRunStage({ cancelled, error, reply, posted, runFound });

  const rawAnswer = `${reply}\n${report}`;
  const plan = cancelled || error || planDry ? null : parsePlan(rawAnswer, members);

  if (!plan) {
    // 编排失败：把主编这一轮的说明留在群里，然后按流水线兜底（白跑则不兜底，避免白花钱）
    await writeGroup(groupId, (g) => {
      const stored = g.tasks.find((t) => t.id === planTask.id);
      if (stored && stored.status !== 'cancelled') {
        stored.status = cancelled ? 'cancelled' : error || planDry ? 'failed' : 'done';
        stored.endedAt = nowIso();
        stored.report = error
          ? `⚠️ 执行失败：${error}`
          : planDry
            ? `⚠️ ${EMPTY_REPLY_ERROR}（主编没排出来，流水线没有启动）`
            : report || '（没有输出）';
        if (planDry) stored.error = EMPTY_REPLY_ERROR;
      }
      const message = g.messages.find((m) => m.taskId === planTask.id);
      if (message) {
        message.text = cancelled
          ? '（已停止）'
          : planDry
            ? `（主编这一轮没有留下正文：${EMPTY_REPLY_ERROR}。编排没出来，流水线没有启动 —— 重发一次通常就好）`
            : `（主编这一轮没有给出可执行的编排，按群成员顺序跑一遍）\n${clampText(reply || report, 1500)}`;
        delete message.pending;
      }
      return g;
    });
    if (cancelled || planDry) return;
    const fallback = await appendStageTasks(
      groupId,
      group.memberIds
        .filter((id) => !members.find((m) => m.id === id)?.missing)
        .map((id) => ({
          botId: id,
          name: members.find((m) => m.id === id)?.name ?? id,
          task: '',
        })),
      { managerName: manager.name, prompt, dryRun, round },
    );
    if (fallback.length === 0) return;
    void runPipeline(ctx, { groupId, group, members, tasks: fallback, prompt, round });
    return;
  }

  // 编排成功：把主编的安排写进群，再把几棒交给流水线执行
  await writeGroup(groupId, (g) => {
    const stored = g.tasks.find((t) => t.id === planTask.id);
    if (stored) {
      stored.status = 'done';
      stored.endedAt = nowIso();
      stored.report = report || '（主编已给出编排）';
    }
    const message = g.messages.find((m) => m.taskId === planTask.id);
    if (message) {
      message.text = [
        `📋 主编编排${plan.reason ? `：${plan.reason}` : ''}`,
        `接到的事：${clampText(prompt, 60)}`,
        ...plan.steps.map((step, index) => `${index + 1}. @${step.name} — ${clampText(step.task, 120)}`),
      ].join('\n');
      delete message.pending;
    }
    return g;
  });

  const tasks = await appendStageTasks(groupId, plan.steps, {
    managerName: manager.name,
    prompt,
    dryRun,
    round,
  });
  if (tasks.length === 0) return;
  void runPipeline(ctx, { groupId, group, members, tasks, prompt, round });
}

/**
 * 派发：立刻落库并返回，真正的执行在后台跑，跑完回填成群里的一条发言。
 */
async function dispatch(ctx, { groupId, text, targetIds, dryRun, pipeline, mode, plan }) {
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

  // 归档只由作者自己按（面板上的「归档」按钮，或 /group/archive 接口）。
  // 派发不做任何归档：谁来判「这一批结束了」？插件判不准，也不该替作者做主。

  // 主编编排：只把这句话交给主编，由它决定派给谁、按什么顺序。
  if (plan === true) {
    const manager = computeManager(group, members);
    if (!manager) {
      throw httpError(400, 'NO_MANAGER', '群里没有主编：先在群设置里指定一个，或者把名字里带「主编」的 Bot 拉进来');
    }
    const planTask = normalizeTask({
      id: makeId('t_'),
      botId: manager.id,
      botName: manager.name,
      prompt,
      dryRun: dryRun === true,
      status: 'running',
      at: nowIso(),
      bootId: BOOT_ID,
      ...(mode === 'revise' ? { round: 2 } : {}),
    });
    const userMessage = normalizeMessage({ id: makeId('m_'), role: 'user', text: prompt, at: nowIso() });
    const bubble = normalizeMessage({
      id: makeId('m_'),
      role: 'bot',
      botId: manager.id,
      botName: manager.name,
      taskId: planTask.id,
      text: '',
      at: nowIso(),
      pending: true,
    });
    const fresh = await writeGroup(groupId, (g) => {
      g.messages.push(userMessage, bubble);
      g.tasks.push(planTask);
      return g;
    });
    void runPlan(ctx, {
      groupId,
      group: fresh,
      members,
      planTask,
      prompt,
      dryRun: dryRun === true,
      round: mode === 'revise' ? 2 : 1,
    });
    return {
      messageId: userMessage.id,
      taskIds: [planTask.id],
      targets: [{ id: manager.id, name: manager.name }],
      skipped: [],
      pipeline: false,
      plan: true,
      manager: { id: manager.id, name: manager.name },
      round: mode === 'revise' ? 2 : 1,
    };
  }

  const targets = (Array.isArray(targetIds) && targetIds.length > 0 ? targetIds : group.memberIds).filter((id) =>
    group.memberIds.includes(id),
  );
  if (targets.length === 0) throw httpError(400, 'NO_TARGET', '群里没有可派发的成员');

  // 流水线：一条消息、一串成员，按群成员顺序接力跑完，中途不需要用户再点头。
  const pipelineMode = pipeline === true;
  // 改稿：第二轮，让成员读群里的意见后重做，而不是从零再跑一遍。
  const reviseMode = mode === 'revise';
  const round = reviseMode ? 2 : 1;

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
      status: pipelineMode ? 'queued' : 'running',
      at: nowIso(),
      bootId: BOOT_ID,
      ...(round === 2 ? { round: 2 } : {}),
    });
    tasks.push(task);
    // 流水线里气泡不预先建：轮到哪一棒才挂「正在执行…」，否则下面几棒会一起闪
    if (!pipelineMode) {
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
  if (pipelineMode) void runPipeline(ctx, { groupId, group: fresh, members, tasks, prompt, round });
  else void runAll(ctx, { groupId, group: fresh, members, tasks, prompt, round });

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

  return {
    messageId: userMessage.id,
    taskIds: tasks.map((t) => t.id),
    targets: dispatched,
    skipped,
    pipeline: pipelineMode,
    round,
  };
}

// ---------------------------------------------------------------- 中断

/**
 * 正在跑的那一棒。
 *
 * 先说清一件事：Bot 插件没有对外暴露取消接口，模型那一轮一旦发出去，外面掐不断
 * （llm.stream 的 signal 只活在它自己内部）。所以「停止」做的是：立刻把这一棒标成
 * 已停止、丢掉它的回填结果、后面的棒一个都不再启动。那一轮自己会跑完（费用照计），
 * 但从用户的角度，事情已经停住了。
 */
const activeRuns = new Map();
const CANCELLED = Symbol('cancelled');

function beginRun(groupId, taskId) {
  const key = `${groupId}|${taskId}`;
  let stop;
  const done = new Promise((resolve) => {
    stop = resolve;
  });
  const run = {
    cancelled: false,
    done,
    stop: () => {
      run.cancelled = true;
      stop(CANCELLED);
    },
  };
  activeRuns.set(key, run);
  return { key, run };
}

function endRun(key) {
  activeRuns.delete(key);
}

/** 把某个群里正在跑的棒全部叫停。 */
function requestCancel(groupId) {
  const stopped = [];
  for (const [key, run] of activeRuns) {
    const sep = key.lastIndexOf('|');
    if (key.slice(0, sep) !== groupId) continue;
    run.stop();
    stopped.push(key.slice(sep + 1));
  }
  return stopped;
}

/**
 * 面板上点「停止」：立刻改库（运行中 → 已停止、排队中 → 跳过），并叫停后台循环。
 * 这样即使那一轮模型还在跑，界面也马上停住，不会再往群里写东西。
 */
async function cancelGroup(groupId) {
  const stopped = requestCancel(groupId);
  const out = await writeGroup(groupId, (g) => {
    let marked = 0;
    let skipped = 0;
    for (const task of g.tasks) {
      if (task.status === 'running') {
        task.status = 'cancelled';
        task.endedAt = nowIso();
        task.error = '用户点了停止';
        marked += 1;
      }
    }
    for (const task of g.tasks) {
      if (task.status !== 'queued') continue;
      task.status = 'skipped';
      task.error = '前面的棒被停止，这一棒没有开始';
      task.endedAt = nowIso();
      skipped += 1;
    }
    for (const message of g.messages) {
      if (!message.pending) continue;
      delete message.pending;
      if (!message.text) message.text = '（已停止）';
    }
    return { marked, skipped };
  });
  return { stopped: stopped.length, ...out };
}

/**
 * 跑一棒，可被「停止」打断。
 * 打断后不再等它，也不再往群里写它 -- 这一轮的结果直接丢掉。
 */
async function runStage(ctx, { groupId, task, taskText, dryRun }) {
  const { key, run } = beginRun(groupId, task.id);
  try {
    const work = runBotTask(ctx, { botId: task.botId, task: taskText, dryRun }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const outcome = await Promise.race([work, run.done]);
    if (outcome === CANCELLED || run.cancelled) return { cancelled: true };
    if (outcome.error) {
      const message = String(outcome.error?.message ?? outcome.error);
      return { cancelled: false, error: message, report: `⚠️ 执行失败：${message}`, reply: '', nested: [] };
    }
    const report = resultToText(outcome.value) || '（运行结束，但没有输出）';
    const runId = extractRunId(report);
    const record = runId ? await loadRun(runId) : null;
    // Bot 也可能把正文直接 group_post 进群、自己不留一句话 —— 那也是真交付，不算空回答。
    const posted = Boolean(record?.steps?.some((step) => step?.kind === 'tool' && step?.name === 'group_post'));
    return {
      cancelled: false,
      report,
      reply: record ? lastLlmOutput(record) : '',
      runFound: Boolean(record),
      posted,
      nested: await readNestedDispatches(runId),
    };
  } finally {
    endRun(key);
  }
}

/**
 * 管理型 Bot 在自己那一轮里派出去的下游 run，正文要补进群。
 * 不补的话，读者只看到主编一句「已安排」，正文永远不露面。
 */function mirrorNested(g, nested, task, nameOf) {
  for (const item of nested) {
    const nestedTaskId = `nested:${item.runId}`;
    if (g.messages.some((m) => m.taskId === nestedTaskId)) continue;
    const botName = nameOf(item.botId);
    g.tasks.push(
      normalizeTask({
        id: makeId('n_'),
        botId: item.botId,
        botName,
        prompt: item.task,
        dryRun: item.dryRun,
        status: item.status,
        at: item.at || nowIso(),
        endedAt: item.endedAt || nowIso(),
        report: item.report,
        via: task.botName,
        runId: item.runId,
      }),
    );
    if (!item.text) continue;
    g.messages.push(
      normalizeMessage({
        id: makeId('m_'),
        role: 'bot',
        botId: item.botId,
        botName,
        taskId: nestedTaskId,
        text: item.text,
        report: item.report,
        via: task.botName,
        runId: item.runId,
        at: item.endedAt || nowIso(),
      }),
    );
  }
}

async function runAll(ctx, { groupId, group, members, tasks, prompt, round }) {
  // 把「这一批还点名了谁」也写进任务提示：流水线里下一棒的 Bot 才知道上一步是谁在写。
  const targetNames = tasks.map((task) => task.botName);
  // 下游 Bot 可能不在群里（主编临时派的），名字从这里补
  const allBots = await listBots(true).catch(() => []);
  const nameOf = (id) => members.find((m) => m.id === id)?.name ?? allBots.find((b) => b.id === id)?.name ?? id;

  await Promise.all(
    tasks.map(async (task) => {
      const bot = members.find((m) => m.id === task.botId);
      const taskText = buildTaskPrompt({
        group,
        members,
        bot: bot ?? { name: task.botName },
        botId: task.botId,
        text: prompt,
        dryRun: task.dryRun,
        targetNames,
        round,
      });
      // 管理型 Bot 会在自己这一轮里再派活给下游（bot_run 套 bot_run）：
      // 那些 run 的正文必须补进群，否则读者只看到主编一句「已安排」，正文永远不露面。
      const outcome = await runStage(ctx, { groupId, task, taskText, dryRun: task.dryRun });
      const { cancelled, error = '', report = '', reply = '', nested = [], posted = false, runFound = false } = outcome;
      // 跑完却没留下正文（只吐了工具调用标记、也没用 group_post 交东西）→ 这一棒什么也没交，判失败
      const failure = error || (isDryRunStage({ cancelled, error, reply, posted, runFound }) ? EMPTY_REPLY_ERROR : '');
      try {
        await writeGroup(groupId, (g) => {
          const stored = g.tasks.find((t) => t.id === task.id);
          if (stored && stored.status !== 'cancelled') {
            stored.status = cancelled ? 'cancelled' : failure ? 'failed' : 'done';
            stored.endedAt = nowIso();
            if (failure) stored.error = failure;
            else stored.report = report;
          }
          const message = g.messages.find((m) => m.taskId === task.id);
          if (message) {
            // 气泡主体放回答正文；执行报告收进「运行详情」里，别把群刷满
            message.text = cancelled
              ? '（已停止）'
              : reply || (failure ? `（这一棒没有留下正文：${failure}）` : report);
            if (!cancelled && report) message.report = report;
            else delete message.report;
            delete message.pending;
          }
          // 把下游那几轮补成群消息：显示成「码字」自己说的话，带上是谁派的
          if (!cancelled) mirrorNested(g, nested, task, nameOf);
        });
      } catch (e) {
        ctx?.logger?.error?.(`[bot-group-chat] 回填失败: ${e?.message ?? e}`);
      }
    }),
  );
}

/**
 * 流水线：一条消息、一串成员，按群成员顺序一棒一棒跑，上一棒的正文自动喂给下一棒。
 * 用户发完就可以走开 —— 中途不需要再点一次「继续」，也不需要逐个授权。
 */
async function runPipeline(ctx, { groupId, group, members, tasks, prompt, round }) {
  const total = tasks.length;
  const nameOf = (id) => members.find((m) => m.id === id)?.name ?? id;
  let upstreamText = '';
  let upstreamName = '';

  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];
    const member = members.find((m) => m.id === task.botId);

    // 轮到这一棒：任务转 running，气泡挂上「正在执行…」
    let aborted = false;
    try {
      await writeGroup(groupId, (g) => {
        const stored = g.tasks.find((t) => t.id === task.id);
        // 用户在等待期间点了停止：这一棒已经被标成跳过/已停止，别再把它拉起来
        if (stored && (stored.status === 'skipped' || stored.status === 'cancelled')) {
          aborted = true;
          return g;
        }
        if (stored) {
          stored.status = 'running';
          stored.startedAt = nowIso();
        }
        if (!g.messages.some((m) => m.taskId === task.id)) {
          g.messages.push(
            normalizeMessage({
              id: makeId('m_'),
              role: 'bot',
              botId: task.botId,
              botName: task.botName,
              taskId: task.id,
              text: '',
              at: nowIso(),
              pending: true,
            }),
          );
        }
        return g;
      });
    } catch (e) {
      ctx?.logger?.error?.(`[bot-group-chat] 流水线起棒失败: ${e?.message ?? e}`);
      return;
    }
    if (aborted) return;

    // 每一棒都重读一次群：上一棒刚贴进群的正文也要进这一棒的上下文
    const liveGroup = (await loadGroup(groupId).catch(() => null)) ?? group;
    const taskText = buildTaskPrompt({
      group: liveGroup,
      members,
      bot: member ?? { name: task.botName },
      botId: task.botId,
      text: prompt,
      dryRun: task.dryRun,
      round,
      instruction: task.instruction,
      stage: { index: index + 1, total, name: task.botName, upstreamName, upstreamText },
    });

    const { cancelled, error = '', report = '', reply = '', nested = [], posted = false, runFound = false } = await runStage(ctx, {
      groupId,
      task,
      taskText,
      dryRun: task.dryRun,
    });
    // 这一棒白跑了？没正文、也没用 group_post 交东西 → 停在这里，别拿空壳往下传
    const failure = error || (isDryRunStage({ cancelled, error, reply, posted, runFound }) ? EMPTY_REPLY_ERROR : '');

    let stopped = false;
    try {
      await writeGroup(groupId, (g) => {
        const stored = g.tasks.find((t) => t.id === task.id);
        if (stored && stored.status !== 'cancelled') {
          stored.status = cancelled ? 'cancelled' : failure ? 'failed' : 'done';
          stored.endedAt = nowIso();
          if (failure) stored.error = failure;
          else stored.report = report;
        }
        const message = g.messages.find((m) => m.taskId === task.id);
        if (message) {
          message.text = cancelled
            ? '（已停止）'
            : reply || (failure ? `（这一棒没有留下正文：${failure}）` : report);
          if (!cancelled && report) message.report = report;
          else delete message.report;
          delete message.pending;
        }
        if (!cancelled) mirrorNested(g, nested, task, nameOf);
        // 这一棒没跑成（失败 / 白跑 / 被停止）就别让后面的棒一直「排队中」
        if (failure || cancelled) {
          stopped = true;
          const why = cancelled
            ? `上一棒（${task.botName}）被停止`
            : failure === EMPTY_REPLY_ERROR
              ? `上一棒（${task.botName}）没有产出正文，流水线中止`
              : `上一棒（${task.botName}）失败，流水线中止`;
          for (const rest of g.tasks) {
            if (rest.status !== 'queued') continue;
            if (!tasks.some((t) => t.id === rest.id)) continue;
            rest.status = 'skipped';
            rest.error = why;
            rest.endedAt = nowIso();
          }
        }
      });
    } catch (e) {
      ctx?.logger?.error?.(`[bot-group-chat] 流水线回填失败: ${e?.message ?? e}`);
      return;
    }

    if (stopped) return;
    // 传给下一棒的素材：优先用回答正文，没有就用报告；上限按「一整章」给
    upstreamText = clampText(reply || report, 20000);
    upstreamName = task.botName;
  }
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
              managerId: group.managerId,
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
            managerId: typeof body.managerId === 'string' && valid.includes(body.managerId) ? body.managerId : '',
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
            if (typeof body.managerId === 'string') {
              g.managerId = g.memberIds.includes(body.managerId) ? body.managerId : '';
            }
            return g;
          });
          ok(res, { id: updated.id, name: updated.name, memberIds: updated.memberIds, managerId: updated.managerId });
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/group/card`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const groupId = str(body.groupId);
          if (!/^g_[a-z0-9]{4,40}$/.test(groupId)) throw httpError(400, 'INVALID_ARGS', 'groupId 不合法');
          const updated = await writeGroup(groupId, (g) => {
            const current = normalizeCard(g.card);
            const env = body.card && typeof body.card === 'object' ? body.card : {};
            for (const field of CARD_FIELDS) {
              if (env[field] !== undefined) current[field] = clampText(env[field], CARD_FIELD_CHARS * 4);
            }
            current.updatedAt = nowIso();
            current.updatedBy = '作者';
            g.card = current;
            return g;
          });
          ok(res, { id: updated.id, card: updated.card });
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/group/archive`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const groupId = str(body.groupId);
          if (!/^g_[a-z0-9]{4,40}$/.test(groupId)) throw httpError(400, 'INVALID_ARGS', 'groupId 不合法');
          const action = str(body.action) || 'now';
          if (action === 'restore') {
            // 反悔：把某一批（或全部）放回来，重新进上下文
            const archiveId = str(body.archiveId);
            const updated = await writeGroup(groupId, (g) => {
              for (const message of g.messages) {
                if (!message.archived) continue;
                if (archiveId && message.archiveId !== archiveId) continue;
                delete message.archived;
                delete message.archiveId;
              }
              for (const task of g.tasks) {
                if (!task.archived) continue;
                if (archiveId && task.archiveId !== archiveId) continue;
                delete task.archived;
                delete task.archiveId;
              }
              g.archives = (g.archives ?? []).filter((item) => (archiveId ? item.id !== archiveId : false));
              return g;
            });
            ok(res, { id: updated.id, restored: archiveId || 'all', archives: updated.archives });
            return;
          }
          if (action === 'digest') {
            // 给已经归档的一批补提炼关键点（升级前归档的、或者上次提炼失败的）
            const groupRef = await loadGroup(groupId);
            if (!groupRef) throw httpError(404, 'NO_SUCH_GROUP', '群不存在');
            const archives = groupRef.archives ?? [];
            const archiveId = str(body.archiveId);
            const target = archiveId ? archives.find((item) => item.id === archiveId) : archives[archives.length - 1];
            if (!target) throw httpError(404, 'NO_SUCH_ARCHIVE', '没有找到要提炼的归档批次');
            const batch = groupRef.messages.filter((message) => message.archiveId === target.id);
            if (batch.length === 0) throw httpError(400, 'EMPTY_BATCH', '这一批没有消息可提炼');
            const digestBots = await listBots(true).catch(() => []);
            const digestMembers = (groupRef.memberIds ?? [])
              .map((id) => digestBots.find((bot) => bot.id === id))
              .filter(Boolean);
            const digestBot = pickDigestBot(digestMembers);
            if (!digestBot) throw httpError(400, 'NO_DIGEST_BOT', '群里没有可用的 Bot 来提炼关键点');
            const digestTask = await writeGroup(groupId, (group) => {
              const task = normalizeTask({
                id: makeId('t_'),
                botId: digestBot.id,
                botName: digestBot.name,
                prompt: `归档提关键点：${target.title}`,
                dryRun: false,
                status: 'running',
                at: nowIso(),
                bootId: BOOT_ID,
                digestFor: target.id,
              });
              group.tasks.push(task);
              const record = (group.archives ?? []).find((item) => item.id === target.id);
              if (record) {
                record.digestStatus = 'pending';
                record.digestBot = digestBot.name;
                delete record.digestError;
              }
              return task;
            });
            void runDigest(ctx, {
              groupId,
              archiveId: target.id,
              task: digestTask,
              prompt: buildDigestPrompt({ group: groupRef, bot: digestBot, batch }),
            });
            ok(res, { id: groupId, archiveId: target.id, digest: { taskId: digestTask.id, botId: digestTask.botId, botName: digestTask.botName } });
            return;
          }
          if (action !== 'now') throw httpError(400, 'INVALID_ARGS', 'action 只能是 now / digest / restore');
          // 归档的同时把「以后不能忘的点」提炼出来：原文沉底，伏笔/设定/人物状态浮上来
          const wantDigest = body.digest !== false;
          const botList = wantDigest ? await listBots(true).catch(() => []) : [];
          let record = null;
          let digestTask = null;
          let digestPrompt = '';
          const updated = await writeGroup(groupId, (group) => {
            record = archiveOld(group, { title: str(body.title) });
            if (!record || !wantDigest) return group;
            const members = (Array.isArray(group.memberIds) ? group.memberIds : [])
              .map((id) => botList.find((bot) => bot.id === id))
              .filter(Boolean);
            const bot = pickDigestBot(members);
            if (!bot) {
              record.digestStatus = 'skipped';
              return group;
            }
            const batch = group.messages.filter((message) => message.archiveId === record.id);
            digestPrompt = buildDigestPrompt({ group, bot, batch });
            digestTask = normalizeTask({
              id: makeId('t_'),
              botId: bot.id,
              botName: bot.name,
              prompt: `归档提关键点：${record.title}`,
              dryRun: false,
              status: 'running',
              at: nowIso(),
              bootId: BOOT_ID,
              digestFor: record.id,
            });
            group.tasks.push(digestTask);
            record.digestStatus = 'pending';
            record.digestBot = bot.name;
            return group;
          });
          if (digestTask) {
            void runDigest(ctx, { groupId, archiveId: record.id, task: digestTask, prompt: digestPrompt });
          }
          ok(res, {
            id: updated.id,
            archived: record,
            archives: updated.archives,
            digest: digestTask ? { taskId: digestTask.id, botId: digestTask.botId, botName: digestTask.botName } : null,
          });
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/group/doc`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          // 上传 Word 走 base64，8 MB 的文件要 11 MB 左右，这里单独把上限抬高
          const body = await readJsonBody(req, 24 * 1024 * 1024);
          const action = str(body.action) || 'add';
          if (action === 'add') {
            const result = await addDoc({
              groupId: str(body.groupId) || str(body.id),
              name: str(body.name),
              base64: str(body.base64) || str(body.data),
            });
            ok(res, result);
            return;
          }
          if (action === 'delete') {
            const result = await deleteDoc({ groupId: str(body.groupId) || str(body.id), docId: str(body.docId) });
            ok(res, result);
            return;
          }
          if (action === 'list') {
            const group = await resolveGroupRef({ groupId: str(body.groupId) || str(body.id) });
            ok(res, { id: group.id, docs: group.docs ?? [] });
            return;
          }
          throw httpError(400, 'INVALID_ARGS', 'action 只能是 add / delete / list');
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
          const members = group.memberIds.map((id) => {
            const bot = bots.find((b) => b.id === id);
            return bot ?? { id, name: id, role: '', missing: true };
          });
          const manager = computeManager(group, members);
          ok(res, {
            group: {
              id: group.id,
              name: group.name,
              memberIds: group.memberIds,
              managerId: group.managerId,
              managerName: manager?.name ?? '',
              createdAt: group.createdAt,
              card: group.card,
              archives: group.archives.slice(-20),
              archivedCount: group.messages.filter((message) => message.archived).length,
              docs: group.docs ?? [],
            },
            members,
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
            pipeline: body.pipeline === true,
            plan: body.plan === true,
            mode: str(body.mode),
          });
          ok(res, value);
        } catch (e) {
          fail(res, e);
        }
      },
    },
    {
      kind: 'exact',
      path: `${API_PREFIX}/cancel`,
      handler: async (req, res) => {
        if (await guard(req, res, 'POST')) return;
        try {
          const body = await readJsonBody(req);
          const groupId = str(body.groupId);
          if (!/^g_[a-z0-9]{4,40}$/.test(groupId)) throw httpError(400, 'INVALID_ARGS', 'groupId 不合法');
          const value = await cancelGroup(groupId);
          ok(res, value);
        } catch (e) {
          fail(res, e);
        }
      },
    },
  ];
}

// ---------------------------------------------------------------- 群总线（给 Bot 用的两个工具）
//
// 为什么需要它：Bot 跑起来只拿得到「注册进工具注册表」的工具（DSH 原生的 read/write/pwsh 并不在里面），
// 所以主编读不到下游写的正文、码字也贴不出稿子，内容只能靠「运行报告」这根线传，链条必断。
// 这两个工具把群本身当成一条总线：group_post 把成果写进群，group_read 把最近的群聊读回来。

const BUS_MAX_TEXT = 20000;
const BUS_MAX_READ = 100;

/** 所有群（带消息），单个读失败就当没有。 */
async function loadAllGroups() {
  const files = await listGroupFiles();
  const groups = await Promise.all(files.map((file) => loadGroup(path.basename(file, '.json')).catch(() => null)));
  return groups.filter((group) => group && group.id);
}

/** 按「群 id / 群名 / Bot 所在的唯一群」定位一个群。 */
async function resolveGroupRef({ groupId, botId }) {
  const wanted = str(groupId).trim();
  const me = str(botId).trim();
  const groups = await loadAllGroups();
  if (wanted) {
    const hit = groups.find((group) => group.id === wanted) ?? groups.find((group) => group.name === wanted);
    if (hit) return hit;
    throw httpError(404, 'NO_SUCH_GROUP', `没有这个群：${wanted}`);
  }
  if (!me) throw httpError(400, 'GROUP_REQUIRED', '要么给 groupId，要么给 botId（这样我才知道你在哪个群）');
  const mine = groups.filter((group) => group.memberIds.includes(me));
  if (mine.length === 1) return mine[0];
  if (mine.length === 0) throw httpError(404, 'NO_SUCH_GROUP', `Bot ${me} 不在任何群里`);
  throw httpError(
    400,
    'GROUP_AMBIGUOUS',
    `Bot ${me} 在 ${mine.length} 个群里：${mine.map((group) => `${group.name}(${group.id})`).join('、')}，请指定 groupId`,
  );
}

/** group_post 的实现：把一段正文贴进群，返回一句给模型看的确认。 */
async function postToGroup({ groupId, botId, text }) {
  const body = str(text);
  if (!body.trim()) throw httpError(400, 'EMPTY_MESSAGE', 'text 不能为空');
  const group = await resolveGroupRef({ groupId, botId });
  const me = str(botId).trim();
  const bots = await listBots(true).catch(() => []);
  const botName = bots.find((bot) => bot.id === me)?.name ?? (me || '群里的 Bot');
  const clipped = body.length > BUS_MAX_TEXT;
  const message = normalizeMessage({
    role: 'bot',
    botId: me || undefined,
    botName,
    text: clampText(body, BUS_MAX_TEXT),
    at: nowIso(),
  });
  await writeGroup(group.id, (draft) => {
    draft.messages.push(message);
    return draft;
  });
  const head = clampText(body.trim().replace(/\s+/g, ' '), 40);
  return `已发进群「${group.name}」：${head}（${message.text.length} 字${clipped ? '，超出 2 万字的部分已截断' : ''}）`;
}

/**
 * group_note / 「编辑进度卡」的实现：改卡里的一段（或整张卡）。
 *
 * 只改传进来的字段，没传的保持原样 —— 六棒各写各的那一段，不会互相清空。
 */
async function updateCard({ groupId, botId, section, text, append, card }) {
  const group = await resolveGroupRef({ groupId, botId });
  const me = str(botId).trim();
  const bots = me ? await listBots(true).catch(() => []) : [];
  const author = me ? bots.find((bot) => bot.id === me)?.name ?? me : '';
  let changed = [];
  const next = await writeGroup(group.id, (draft) => {
    const current = draft.card && typeof draft.card === 'object' ? normalizeCard(draft.card) : normalizeCard();
    const applyOne = (field, value) => {
      const body = str(value).trim();
      if (!body) return;
      current[field] = append === true && str(current[field]).trim() ? `${current[field].trim()}\n${body}` : body;
      changed.push(field);
    };
    if (card && typeof card === 'object') {
      for (const field of CARD_FIELDS) if (card[field] !== undefined) applyOne(field, card[field]);
    } else {
      const field = str(section).trim() || 'toFix';
      if (!CARD_FIELDS.includes(field)) {
        throw httpError(400, 'INVALID_ARGS', `section 只能是 ${CARD_FIELDS.join(' / ')}`);
      }
      applyOne(field, text);
    }
    if (changed.length === 0) throw httpError(400, 'EMPTY_MESSAGE', '要更新的内容不能为空');
    current.updatedAt = nowIso();
    current.updatedBy = author || '作者';
    draft.card = current;
    return draft;
  });
  const labels = { setting: '设定要点', outline: '大纲进度', chapters: '已完成章节', toFix: '待改要点' };
  const names = [...new Set(changed)].map((field) => labels[field]).join('、');
  const body = next.card;
  const head = CARD_FIELDS.map((field) => `${labels[field]}：${clampText(body[field] || '（空）', 60)}`).join(' | ');
  return `已更新群「${group.name}」的进度卡（${names}，作者 ${author || '作者'}）。当前：${head}`;
}

/** group_read 的实现：把最近的群消息读成一段纯文本（归档的默认不读）。 */
async function readFromGroup({ groupId, botId, limit, includeArchived }) {
  const group = await resolveGroupRef({ groupId, botId });
  const wanted = Number(limit);
  const max = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.floor(wanted), BUS_MAX_READ) : 20;
  const bots = await listBots(true).catch(() => []);
  const nameOf = (id) => bots.find((bot) => bot.id === id)?.name ?? (id || '未知');
  const archivedCount = group.messages.filter((message) => message.archived).length;
  const pool = includeArchived === true ? group.messages : group.messages.filter((message) => !message.archived);
  const picked = pool.slice(-max);
  if (picked.length === 0) {
    return archivedCount > 0
      ? `群「${group.name}」最近的 ${archivedCount} 条消息都已归档（写下一章时不用再重读它们）。真要翻旧账，把 includeArchived 传 true。`
      : `群「${group.name}」还没有任何消息。`;
  }
  const lines = picked.map((message) => {
    const who = message.role === 'user' ? '作者' : message.botName || nameOf(message.botId);
    const via = message.via ? `（${message.via} 派）` : '';
    const body = message.pending ? '（还在跑…）' : message.text;
    return `【${who}${via}】${clampText(body, CONTEXT_CHARS)}`;
  });
  const footer = archivedCount > 0 && includeArchived !== true
    ? `\n（另有 ${archivedCount} 条更早的记录已归档，不用读；真要翻旧账再传 includeArchived）`
    : '';
  return `群「${group.name}」最近 ${lines.length} 条（从旧到新）：\n${lines.join('\n')}${footer}`;
}

// ---------------------------------------------------------------- 群资料（Word / txt）

/** 每个群的资料文件放在这个目录下（跟群记录分开，删群时可以一起清）。 */
function docsDirFor(groupId) {
  return path.join(GROUP_HOME, 'files', str(groupId));
}

function normalizeDoc(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    id: str(source.id, makeId('doc_')),
    name: str(source.name, '未命名资料'),
    file: str(source.file),
    chars: Number(source.chars) || 0,
    createdAt: str(source.createdAt, nowIso()),
    addedBy: str(source.addedBy, '作者'),
  };
}

/** 文件名只留最后一段，去掉控制字符；保留扩展名，长度收一下。 */
function safeDocName(name) {
  const base = path.basename(str(name, '资料').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')).trim();
  const cleaned = base || '资料.txt';
  const ext = path.extname(cleaned).toLowerCase();
  const stem = cleaned.slice(0, Math.max(1, cleaned.length - ext.length)).slice(0, 60);
  return `${stem}${ext}`;
}

/**
 * 从 zip 里读一个条目（docx 就是个 zip，里面 word/document.xml 是正文）。
 *
 * 只支持 stored(0) 和 deflate(8) —— Word/WPS 存出来的就是这两种。
 * 不引 jszip 是有意的：这个插件在 profile 里跑，多一个依赖就多一次「装不上」的机会。
 */
function zipEntry(buffer, wantedName) {
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 66000);
  for (let index = buffer.length - 22; index >= floor; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw httpError(400, 'BAD_DOCX', '这个文件不是标准的 docx（找不到 zip 目录）');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length) break;
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const entryName = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (entryName === wantedName) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const data = buffer.subarray(start, start + compressedSize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      throw httpError(400, 'BAD_DOCX', `docx 里的压缩方式不支持（${method}）`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

/** docx → 纯文本：段落换行、制表符、剥 XML、还原实体。表格里的字也在 w:p 里，能带出来。 */
function docxToText(buffer) {
  const xml = zipEntry(buffer, 'word/document.xml');
  if (!xml) throw httpError(400, 'BAD_DOCX', 'docx 里没有 word/document.xml（可能不是 Word 存的）');
  const raw = xml.toString('utf8');
  const text = raw
    .replace(/<w:tab[^>]*\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) throw httpError(400, 'EMPTY_DOC', '这个 docx 里没有正文文字（纯图片/扫描件读不出来，先另存成文字版）');
  return text;
}

/** 按扩展名抽正文。.doc 是老的二进制格式，这里明确拒绝并给出办法。 */
function extractDocText(name, buffer) {
  const ext = path.extname(str(name)).toLowerCase();
  if (ext === '.docx') return docxToText(buffer);
  if (ext === '.doc') throw httpError(400, 'UNSUPPORTED_DOC', '老式 .doc 读不了 —— 在 Word 里「另存为 .docx」再发一次');
  if (!DOC_EXTS.includes(ext)) throw httpError(400, 'UNSUPPORTED_DOC', `只认 ${DOC_EXTS.join(' / ')}`);
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) throw httpError(400, 'EMPTY_DOC', '这个文件里没有文字');
  return text;
}

/** 把某个资料读成正文（每次都从磁盘重新抽，群记录里只存路径，不存几万字副本）。 */
async function loadDocText(group, doc) {
  const file = path.join(docsDirFor(group.id), doc.file || doc.name);
  const buffer = await fs.readFile(file).catch(() => null);
  if (!buffer) throw httpError(404, 'NO_SUCH_DOC', `资料「${doc.name}」的文件不在磁盘上了（${file}）`);
  return extractDocText(doc.name, buffer);
}

/**
 * 导入一份资料：收文件 → 抽正文 → 记进群 → 在群里留一条系统消息。
 *
 * base64 由前端读文件得到（浏览器读不了宿主的磁盘，只能把字节传上来）。
 */
async function addDoc({ groupId, name, base64 }) {
  const group = await resolveGroupRef({ groupId });
  const cleanName = safeDocName(name);
  const ext = path.extname(cleanName).toLowerCase();
  if (!DOC_EXTS.includes(ext) && ext !== '.doc') {
    throw httpError(400, 'UNSUPPORTED_DOC', `只认 ${DOC_EXTS.join(' / ')}`);
  }
  const raw = str(base64).replace(/^data:[^,]*,/, '');
  if (!raw) throw httpError(400, 'EMPTY_DOC', '文件内容是空的');
  const buffer = Buffer.from(raw, 'base64');
  if (buffer.length === 0) throw httpError(400, 'EMPTY_DOC', '文件内容是空的');
  if (buffer.length > DOC_MAX_BYTES) {
    throw httpError(400, 'DOC_TOO_LARGE', `文件最多 8 MB（这个 ${(buffer.length / 1024 / 1024).toFixed(1)} MB）`);
  }
  const text = extractDocText(cleanName, buffer);
  const clipped = text.length > DOC_MAX_CHARS;
  const dir = docsDirFor(group.id);
  await fs.mkdir(dir, { recursive: true });
  const record = normalizeDoc({ name: cleanName, chars: Math.min(text.length, DOC_MAX_CHARS), addedBy: '作者' });
  // 落盘文件名用 record.id，避免同名覆盖（群记录里记着原始文件名）
  record.file = `${record.id}${ext}`;
  await fs.writeFile(path.join(dir, record.file), buffer);
  const message = normalizeMessage({
    role: 'system',
    text: `已导入资料《${cleanName}》：${record.chars} 字${clipped ? '（超出 40 万字的部分没算）' : ''}。Bot 需要时用 group_doc 读。`,
    at: nowIso(),
  });
  const updated = await writeGroup(group.id, (draft) => {
    draft.docs = [...(draft.docs ?? []).filter((doc) => doc.id !== record.id), record];
    draft.messages.push(message);
    return draft;
  });
  return {
    id: updated.id,
    doc: record,
    docs: updated.docs ?? [],
    clipped,
  };
}

/** 删掉一份资料（连磁盘上的文件）。 */
async function deleteDoc({ groupId, docId }) {
  const group = await resolveGroupRef({ groupId });
  const target = (group.docs ?? []).find((doc) => doc.id === str(docId)) ?? null;
  if (!target) throw httpError(404, 'NO_SUCH_DOC', '没有这个资料');
  await fs.rm(path.join(docsDirFor(group.id), target.file || target.name), { force: true });
  const updated = await writeGroup(group.id, (draft) => {
    draft.docs = (draft.docs ?? []).filter((doc) => doc.id !== target.id);
    return draft;
  });
  return { id: updated.id, deleted: target.id, docs: updated.docs ?? [] };
}

/** group_doc 的 list：列这个群有哪些资料。 */
async function listDocs({ groupId, botId }) {
  const group = await resolveGroupRef({ groupId, botId });
  const docs = group.docs ?? [];
  if (docs.length === 0) return `群「${group.name}」还没有资料（作者可以在面板上点「资料」把 Word/txt 传进来）。`;
  const lines = docs.map((doc, index) => `${index + 1}. 《${doc.name}》${doc.chars} 字（${fmtAgo(doc.createdAt)}导入）`);
  return `群「${group.name}」的资料（用 group_doc 带 name 读正文，一次最多 ${DOC_READ_CHARS} 字，长的用 offset 接着读）：\n${lines.join('\n')}`;
}

/** group_doc 的 read：按名字（或 id）找资料，读一段。 */
async function readDoc({ groupId, botId, name, offset }) {
  const group = await resolveGroupRef({ groupId, botId });
  const wanted = str(name).trim();
  if (!wanted) throw httpError(400, 'INVALID_ARGS', '要读哪个资料？传 name（就是 list 里书名号里那个）');
  const docs = group.docs ?? [];
  const found = docs.find((doc) => doc.name === wanted || doc.id === wanted)
    ?? docs.find((doc) => doc.name.includes(wanted) || wanted.includes(path.parse(doc.name).name));
  if (!found) {
    throw httpError(404, 'NO_SUCH_DOC', `群里没有叫「${wanted}」的资料。现有：${docs.map((doc) => doc.name).join('、') || '（没有）'}`);
  }
  const text = await loadDocText(group, found);
  const start = Math.max(0, Math.min(Math.floor(Number(offset) || 0), text.length));
  const chunk = text.slice(start, start + DOC_READ_CHARS);
  const end = start + chunk.length;
  const head = `《${found.name}》第 ${start + 1}-${end} 字，共 ${text.length} 字：`;
  const tail = end < text.length ? `\n（后面还有 ${text.length - end} 字，接着读就传 offset=${end}）` : '';
  return `${head}\n${chunk}${tail}`;
}


/**
 * 群总线工具的声明：group_post / group_read / group_note / group_doc。
 *
 * 用裸 JSON Schema 而不是 defineTool：defineTool 的 parameters 走的是「每属性声明」的 DSL，
 * 而 register() 只校验 output，参数按 JSON Schema 直接喂给模型更省事，也不用把 @deepseek-ai/dsh-tools
 * 拉进这个插件的依赖（profile 里解析不到 asar 内的包）。
 */
function groupBusTools() {
  return [
    {
      name: 'group_post',
      description:
        '把内容发到本 Bot 所在的聊天群（正文、大纲、审稿意见都可以）。群里的人和主控 Bot 都能看到。写完一章就用它交稿，不要只在回答里说「已完成」。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要发进群的完整内容，最多 2 万字' },
          groupId: { type: 'string', description: '群 id 或群名；不传就按 botId 反查（只在一个群里时）' },
          botId: { type: 'string', description: '发言的 Bot id，用来署名' },
        },
        required: ['text'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args) {
        return postToGroup({ groupId: str(args?.groupId), botId: str(args?.botId), text: str(args?.text) });
      },
    },
    {
      name: 'group_read',
      description:
        '读本 Bot 所在群最近的消息（谁说了什么、上一棒的产物）。派下一棒之前先看一眼，别重复劳动，也别编造没写过的东西。归档过的旧批次默认不读（写新一章时不用重读上一章），真要翻旧账再传 includeArchived。',
      parameters: {
        type: 'object',
        properties: {
          groupId: { type: 'string', description: '群 id 或群名；不传就按 botId 反查' },
          botId: { type: 'string', description: 'Bot id，用来反查它所在的群' },
          limit: { type: 'number', description: '读最近多少条，默认 20，最多 100' },
          includeArchived: { type: 'boolean', description: '连已归档的旧批次一起读（默认 false；写新一章时别传）' },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args) {
        return readFromGroup({
          groupId: str(args?.groupId),
          botId: str(args?.botId),
          limit: args?.limit,
          includeArchived: args?.includeArchived === true,
        });
      },
    },
    {
      name: 'group_note',
      description:
        '更新群进度卡（这张卡是下一棒 Bot 唯一的「已定事实」来源，比聊天记录更可信）。写完一章就更新 chapters，定下新设定就更新 setting，给出关键修改意见就更新 toFix。只改你传的那一段，没传的保持原样。',
      parameters: {
        type: 'object',
        properties: {
          section: {
            type: 'string',
            description: '要更新哪一段：setting（设定要点）/ outline（大纲进度）/ chapters（已完成章节）/ toFix（待改要点）',
          },
          text: { type: 'string', description: '这一段的新内容（最多 700 字，写要点不要写全文；append=true 时追加到末尾）' },
          append: { type: 'boolean', description: 'true = 追加到这一段末尾，默认 false = 整段替换' },
          groupId: { type: 'string', description: '群 id 或群名；不传就按 botId 反查' },
          botId: { type: 'string', description: '更新者的 Bot id，用来署名' },
        },
        required: ['section', 'text'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args) {
        return updateCard({
          groupId: str(args?.groupId),
          botId: str(args?.botId),
          section: str(args?.section),
          text: str(args?.text),
          append: args?.append === true,
        });
      },
    },
    {
      name: 'group_doc',
      description:
        '读作者传进群的资料（Word 文档、txt、md 等）。你没有文件系统工具，作者写在 Word 里的设定/大纲只能从这里读。先 action="list" 看有哪些资料，再 action="read" 带 name 读正文（一次 6000 字，文章长就用 offset 接着读）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'list（列出资料）或 read（读正文）' },
          name: { type: 'string', description: 'action="read" 时必填：资料名（list 里书名号里那个，也可以只给一部分）' },
          offset: { type: 'number', description: '从第几个字开始读，默认 0；上一段末尾会告诉你下一次该传多少' },
          groupId: { type: 'string', description: '群 id 或群名；不传就按 botId 反查' },
          botId: { type: 'string', description: 'Bot id，用来反查它所在的群' },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
      },
      async execute(args) {
        const action = str(args?.action).trim() || 'list';
        if (action === 'list') return listDocs({ groupId: str(args?.groupId), botId: str(args?.botId) });
        if (action === 'read') {
          return readDoc({
            groupId: str(args?.groupId),
            botId: str(args?.botId),
            name: str(args?.name),
            offset: args?.offset,
          });
        }
        throw httpError(400, 'INVALID_ARGS', 'action 只能是 list / read');
      },
    },
  ];
}

/** 把群总线工具注册进宿主的工具注册表（注册即对模型可见）。 */
function registerGroupBus(ctx) {
  const tools = ctx?.tools;
  if (!tools || typeof tools.register !== 'function') {
    ctx?.logger?.warn?.('[bot-group-chat] 宿主没有 tools.register，群总线工具（group_post/group_read）不可用');
    return;
  }
  for (const definition of groupBusTools()) {
    try {
      tools.register(definition);
      ctx?.logger?.info?.(`[bot-group-chat] 已注册工具 ${definition.name}`);
    } catch (e) {
      ctx?.logger?.error?.(`[bot-group-chat] 注册工具 ${definition.name} 失败: ${e?.message ?? e}`);
    }
  }
}

// ---------------------------------------------------------------- 入口

export function apply(ctx, config) {
  // 数据目录可配：dataDir（新名字）或 homeDir（旧名字）都认，相对路径按进程工作目录算。
  const custom = resolveDir(config?.dataDir) || resolveDir(config?.homeDir);
  if (custom) GROUP_HOME = custom;
  // Bot 家目录一般不用改；测试会把它指到临时目录，免得碰真实运行记录。
  const customBot = resolveDir(config?.botHome);
  if (customBot) BOT_HOME = customBot;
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

  // 群总线：Bot 之间靠这两个工具交换正文（否则下游写完的稿子在群里根本看不到）
  registerGroupBus(ctx);
}

// 冒烟测试/调试用：把运行记录的解析函数与群总线暴露出来（不影响宿主装载）
export {
  extractRunId,
  findRunFile,
  loadRun,
  lastLlmOutput,
  nestedCallsFromRun,
  readRunReply,
  readNestedDispatches,
  cancelGroup,
  requestCancel,
  runCost,
  resolveGroupRef,
  postToGroup,
  readFromGroup,
  updateCard,
  renderCard,
  hasCardContent,
  stripToolMarkup,
  isDryRunStage,
  archiveOld,
  pickDigestBot,
  buildDigestPrompt,
  renderArchiveDigests,
  runDigest,
  renderContext,
  addDoc,
  deleteDoc,
  listDocs,
  readDoc,
  docxToText,
  extractDocText,
  listBots,
  groupBusTools,
  computeManager,
  buildPlanPrompt,
  parsePlan,
  appendStageTasks,
  runPlan,
};
