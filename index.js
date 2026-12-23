// Cache Friendly — 让世界书和变量别把 prompt 缓存打碎
//
// 原理：缓存只认"从开头起一模一样"的前缀。世界书里会变的条目（绿灯这轮亮下轮灭、
// 内容里有 {{getvar}} / {{random}} / {{time}} / <% %> 模板的）如果放在角色卡前后，
// 每轮都会让后面整段聊天记录的缓存作废。
// 这个插件在酒馆挑条目之前，把这些"会变的"条目改派到聊天最末尾（深度 0），
// 不会变的常驻条目原地不动；带变量的常驻条目要看到它真的变了才挪。只改本轮的临时副本，不会写回你的世界书文件。
// 向量召回（聊天记录向量化 / 资料库）每轮捞的不同，也一并挪到末尾。

import { eventSource, event_types, saveSettingsDebounced, extension_prompts, extension_prompt_types } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';

const KEY = 'cacheFriendly';
const DEFAULTS = { enabled: true, strictMacro: false, depthToEnd: true, vectorsToEnd: true, extToEnd: true, claudeCache: true, cache1h: false, checkup: true, checkupToast: true, log: false, baibaiHistory: true, stableSlotsFront: false, keepAlive: false };

// world_info_position: before 0, after 1, ANTop 2, ANBottom 3, atDepth 4, EMTop 5, EMBottom 6, outlet 7
const STATIC_POSITIONS = [0, 1, 5, 6];
const AT_DEPTH = 4;
const ROLE_SYSTEM = 0;

const VOLATILE = /\{\{\s*(getvar|getglobalvar|var|globalvar|setvar|addvar|incvar|decvar|random|roll|pick|time|date|weekday|isotime|isodate|datetimeformat|idle_duration|lastmessage|lastusermessage|lastcharmessage|lastmessageid|currentswipeid|input|outlet)\b/i;
const BRIEF_HEAD = '〔记忆系统私密简报';

function settings() {
    extension_settings[KEY] = Object.assign({}, DEFAULTS, extension_settings[KEY] || {});
    return extension_settings[KEY];
}

// ── 判断哪些条目要挪 ───────────────────────────────────────────
// 绿灯（非常驻）：这轮亮下轮灭，一律挪。
// 带变量 / <% %> 的常驻条目：很多其实一整局都不变（开局设一次的世界观、名字……），
//   所以先留在原位，插件每轮记下它实际发出去的内容；只有看到它前后两轮真的变了，
//   才记成"会变的"，从下一轮起挪到末尾（记在这个聊天的元数据里，换聊天各算各的）。
// 手动：条目标题里写 [cf:end] 一律挪，写 [cf:keep] 一律不挪。
// 设置里勾"带变量的一律挪"就回到 1.3.0 以前的做法。
const ENTRY = new Map();      // id -> { name, raw, constant, macro }
const LAST = new Map();       // id -> 上一轮实际内容（只在内存里，刷新后重新记）

function entryId(e) { return `${e.world}.${e.uid}`; }
function hasMacro(text) { return VOLATILE.test(text) || text.includes('<%'); }

function volatileSet() {
    const ctx = SillyTavern.getContext();
    const meta = ctx.chatMetadata;
    if (!meta) return null;
    if (!Array.isArray(meta.cacheFriendlyVolatile)) meta.cacheFriendlyVolatile = [];
    return meta.cacheFriendlyVolatile;
}

function markVolatile(id, why) {
    const info = ENTRY.get(id);
    if (!info || !info.constant || !info.macro) return false;   // 只管"带变量的常驻条目"
    const list = volatileSet();
    if (!list || list.includes(id)) return false;
    list.push(id);
    SillyTavern.getContext().saveMetadataDebounced?.();
    if (settings().log) console.log(`[Cache Friendly] 「${info.name}」${why}，下一轮起挪到末尾`);
    return true;
}

function shouldMove(entry, s) {
    const name = String(entry.comment || '');
    if (name.includes('[cf:keep]')) return false;
    if (name.includes('[cf:end]')) return true;
    if (!entry.constant) return true;
    const text = String(entry.content ?? '');
    if (!hasMacro(text)) return false;
    if (s.strictMacro) return true;
    return (volatileSet() || []).includes(entryId(entry));
}

function onEntriesLoaded(lore) {
    const s = settings();
    STAT.wiEvents++;
    let moved = 0, flattened = 0;
    for (const list of [lore.globalLore, lore.characterLore, lore.chatLore, lore.personaLore]) {
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
            if (!entry || entry.disable) continue;
            const raw = String(entry.content ?? '');
            ENTRY.set(entryId(entry), { name: entry.comment || (Array.isArray(entry.key) ? entry.key.join(',') : '') || `#${entry.uid}`, raw, constant: !!entry.constant, macro: hasMacro(raw) });
            if (!s.enabled) continue;
            if (STATIC_POSITIONS.includes(Number(entry.position)) && shouldMove(entry, s)) {
                entry.position = AT_DEPTH;
                entry.depth = 0;
                entry.role = ROLE_SYSTEM;
                moved++;
            } else if (s.depthToEnd && Number(entry.position) === AT_DEPTH && Number(entry.depth) > 0) {
                // 按深度插在聊天中间的条目，深度跟着聊天长度"滑动"，也会打碎它后面的缓存
                entry.depth = 0;
                flattened++;
            }
        }
    }
    STAT.moved = moved; STAT.flattened = flattened;
    if (s.log) console.log(`[Cache Friendly] moved ${moved} entries to the end, flattened ${flattened} @depth entries`);
}

// ── 向量召回挪到末尾 ─────────────────────────────────────────────
// 酒馆自带的向量召回（聊天记录向量化 3_vectors、资料库 4_vectors_data_bank）每轮捞出来的
// 片段都不一样，默认却插在主提示词里（聊天记录前面），每轮都把后面整段缓存打碎。
// 它是在"生成拦截器"里把内容塞进 extension_prompts 的；本插件的拦截器排在它后面跑，
// 把这两项改成"聊天内 · 深度 0"。只改这一轮要用的位置，不改向量插件的设置。
const VECTOR_KEYS = ['3_vectors', '4_vectors_data_bank'];

// ── 其他插件的注入：变了才挪（1.6.0）─────────────────────────────
// 数据库/表格、总结、小白X、/inject……这些插件都往 extension_prompts 里塞东西，
// 很多塞在聊天记录前面（IN_PROMPT / BEFORE_PROMPT）或者聊天中间（深度 > 0）。
// 跟带变量的世界书一个办法：每轮记下每条注入的内容，看到前后两轮真的变了，
// 才记成"会变的"，从下一轮起改到聊天末尾（深度 0）。不变的原地不动，不改那些插件的设置。
// 酒馆自己的世界书深度条目、outlet、静默提示、故事串不归这里管。
const EXT_SKIP = /^(customDepthWI|customWIOutlet|QUIET_PROMPT|__STORY_STRING__)/;
const EXT_LAST = new Map();   // key -> 上一轮内容（只在内存里）

// ── 柏宝书记忆系统特判（1.7.0）────────────────────────────────
// 柏宝书每轮生成完都会 refreshInjection()，把四个槽重新 setExtensionPrompt：
//   history  D9999 贴聊天顶部，一旦有隐藏楼就每轮新增摘要 → 每轮变，它一变后面整段缓存全废
//   state    D1/D2 贴最新 AI 楼附近，时间/地点/计划/NPC/物品/变量快照 → 每轮变
//   timetag  D0 固定提示词，内容不变
//   recall   默认 D0，命中时每轮召回不同片段 → 每轮变
// 三个内容块共用「记忆系统私密简报」开头，只能靠块内子标题区分（柏宝书 src/memory/inject.ts、
// prompts.ts、vector/recall.ts 1.3.x），体检认错 key 会误导用户，所以这里特判。
// 历史摘要默认也挪到末尾（设置里可关）：它待在顶部时每轮变会把整段聊天记录的缓存全部打碎，
// 挪尾只牺牲一点时间线语序，换回接近 100% 的前缀命中。
const BAIBAI_HISTORY = 'baibai_book_memory_history';
const BAIBAI_BLOCKS = [
    { key: BAIBAI_HISTORY, tag: '[历史剧情摘要]', label: '柏宝书·历史摘要' },
    { key: 'baibai_book_memory_state', tag: '[当前状态]', label: '柏宝书·状态快照' },
    { key: 'baibai_book_vector_recall', tag: '[相关回忆]', label: '柏宝书·向量召回' },
];
const BAIBAI_KEYS = new Set(['baibai_book_memory', BAIBAI_HISTORY, 'baibai_book_memory_state', 'baibai_book_vector_recall', 'baibai_book_time_tag']);
const BAIBAI_STAT = { historyChanging: false };

// 副API等阶段元数据未挂载时,extVolatileSet 退回这个空名单(标记不持久,下轮元数据回来再记)
const EXT_VOLATILE_FALLBACK = [];
function extVolatileSet() {
    const meta = SillyTavern.getContext().chatMetadata;
    if (!meta) return EXT_VOLATILE_FALLBACK;
    if (!Array.isArray(meta.cacheFriendlyVolatileExt)) meta.cacheFriendlyVolatileExt = [];
    return meta.cacheFriendlyVolatileExt;
}

function markExtVolatile(key, why) {
    const list = extVolatileSet();
    if (!list || list.includes(key)) return false;
    list.push(key);
    // 元数据已挂载时同步写进聊天元数据(兜底名单里的标记不丢)
    const meta = SillyTavern.getContext().chatMetadata;
    if (meta && Array.isArray(meta.cacheFriendlyVolatileExt) && !meta.cacheFriendlyVolatileExt.includes(key)) meta.cacheFriendlyVolatileExt.push(key);
    SillyTavern.getContext().saveMetadataDebounced?.();
    if (settings().log) console.log(`[Cache Friendly] 插件注入「${key}」${why}，下一轮起挪到末尾`);
    return true;
}

function extAtEnd(p) { return p.position === extension_prompt_types.IN_CHAT && Number(p.depth) === 0; }

// ── 1.7.10:静态大世界书检测 ────────────────────────────────────
// 内容每轮不变、却以「深度(贴楼)」方式插在窗口后面的大条目,每轮跟着新消息整体平移、
// 全价计费,纯浪费。连续几轮签名不变就认定为静态,提示挪到「聊天前(常驻)」。
const WI_SIG = new Map();    // entryId -> 上一轮签名
const WI_STATIC = new Map(); // entryId -> { name, len, rounds }
const WI_SKIPPED = new Map(); // 1.7.13:entryId -> { len, why } 被宏等排除的大条目,报告里点名让人工判断
const CW_TRACK = new Map();  // 1.7.14:customDepthWI 大槽逐轮跟踪 { len, vol, same, diffAt, last }
const WI_MIN_LEN = 1500;

function trackStaticWI() {
    const ctx = SillyTavern.getContext();
    const entries = Array.isArray(ctx.worldInfo?.entries) ? ctx.worldInfo.entries : [];
    for (const e of entries) {
        if (!e || e.disable || e.disabled || e.constant) continue;
        if (Number(e.position) !== AT_DEPTH) continue;
        const text = String(e.content || '');
        if (text.length < WI_MIN_LEN) continue;
        if (hasMacro(text)) { WI_SKIPPED.set(entryId(e), { len: text.length, why: '含宏' }); continue; }   // 带变量的不参与,内容可能每轮展开不同
        const sig = `${text.length}:${text.slice(0, 100)}:${text.slice(-100)}`;
        const id = entryId(e);
        const before = WI_SIG.get(id);
        WI_SIG.set(id, sig);
        if (before === undefined) continue;
        if (before === sig) {
            const cur = WI_STATIC.get(id) || { name: e.comment || `#${e.uid}`, len: text.length, rounds: 0 };
            cur.rounds += 1;
            WI_STATIC.set(id, cur);
        } else {
            WI_STATIC.delete(id);
        }
    }
    // 1.7.11:「自定义深度世界书」条目不走 worldInfo.entries 的贴楼位置,
    // 而是以 customDepthWI 开头的扩展提示槽注入。同样按签名跟踪静态大条目。
    for (const key of Object.keys(extension_prompts)) {
        if (!/^customDepthWI/i.test(key)) continue;
        const text = String(extension_prompts[key]?.value || '');
        // 1.7.14:大槽逐轮跟踪——内容变没变、有没有挥发性宏,报告里直接亮出来
        if (text.length >= WI_MIN_LEN) {
            const rec = CW_TRACK.get(key) || { len: text.length, vol: false, same: 0, diffAt: null, last: null };
            rec.len = text.length;
            rec.vol = hasMacro(text);
            if (rec.last !== null) {
                if (text === rec.last) rec.same++;
                else {
                    let d = 0;
                    const a = rec.last, b = text;
                    while (d < a.length && d < b.length && a[d] === b[d]) d++;
                    rec.diffAt = d;
                    rec.same = 0;
                }
            }
            rec.last = text;
            CW_TRACK.set(key, rec);
        }
        if (text.length < WI_MIN_LEN) continue;
        if (hasMacro(text)) { WI_SKIPPED.set(key, { len: text.length, why: '含宏' }); continue; }
        const sig = `${text.length}:${text.slice(0, 100)}:${text.slice(-100)}`;
        const before = WI_SIG.get(key);
        WI_SIG.set(key, sig);
        if (before === undefined) continue;
        if (before === sig) {
            const cur = WI_STATIC.get(key) || { name: key, len: text.length, rounds: 0 };
            cur.rounds += 1;
            WI_STATIC.set(key, cur);
        } else {
            WI_STATIC.delete(key);
        }
    }
}

function staticWIHint() {
    const out = [...WI_STATIC.entries()].filter(([, v]) => v.rounds >= 2).map(([, v]) => `${v.name}(${v.len}字,已${v.rounds}轮不变)`);
    // 1.7.13:被宏排除的大槽也列出来,让人工判断是不是其实每轮不变(内容不变就该挪去角色定义前)
    for (const [name, v] of WI_SKIPPED) out.push(`${name}(${v.len}字,${v.why}自动判定跳过——请人工确认,每轮不变就挪「角色定义前」)`);
    // 1.7.14:customDepthWI 大槽逐轮跟踪:变没变、变在哪,直接亮出来
    // 1.7.22:已经在上面「已N轮不变」里列过的槽,这里不再重复
    for (const [name, v] of CW_TRACK) {
        if (WI_STATIC.has(name)) continue;
        out.push(`${name}(${v.len}字,宏=${v.vol ? '有' : '无'},${v.same >= 1 ? `已${v.same}轮不变` : v.diffAt !== null ? `本轮与上轮不同@第${v.diffAt}字` : '首轮'})`);
    }
    return out.length ? out.join('｜') : '无';
}

// ── 1.7.12:上游校验 ────────────────────────────────────────────
// 体检只能看到提示词事件里的数组,中转商拿到请求后改没改、走了哪个节点,这边都看不到。
// 这里钩住发往 custom 接口的 fetch:记下每轮「实际发出去」的消息体和上游响应里的缓存用量,
// 把「我们发的前缀没变」和「上游回 0 缓存」摆在一起,零缓存是谁的锅一目了然。
const UP = {
    calls: 0, pct: null, changedAt: null,
    hooked: false, stillHooked: false, wrapErr: '', ref: null,
    hosts: [], lastPath: '', seenPosts: [],
    replaced: 0, lastReplacedAt: '',
    hist: [],       // 1.7.17:最近10次捕获(闭包制用量归属)
    lastByTag: {},  // tag -> 上一次该类型请求的消息数组(主聊天跟主聊天比,手机跟手机比)
    lastAt: {},     // 1.7.20:tag -> 上一次捕获时间戳(算距上轮间隔,TTL 诊断)
    mainInFlight: 0, lastMain: null, lastStableCount: 0, lastUserAt: Date.now(),   // 1.7.21:保活续命用
};

// 两个字符串从开头数起相同的字符数(上游比对、体检、归一化共用)
function commonPrefix(a, b) {
    let pos = 0;
    while (pos < a.length && pos < b.length && a[pos] === b[pos]) pos++;
    return pos;
}

function upstreamCompare(msgs, tag) {
    const cur = msgs.map(m => `${m.role}|${m.content ?? ''}`);
    const prev = UP.lastByTag[tag];
    UP.lastByTag[tag] = cur;
    if (!prev) { UP.pct = null; UP.changedAt = null; return; }
    const total = cur.reduce((a, s) => a + s.length, 0) || 1;
    let same = 0, k = 0;
    for (; k < cur.length && k < prev.length; k++) {
        if (cur[k] === prev[k]) { same += cur[k].length; continue; }
        same += commonPrefix(prev[k], cur[k]);
        break;
    }
    UP.pct = Math.round(100 * same / total);
    UP.changedAt = k < cur.length ? k + 1 : null;
}

// 给请求分类:主聊天带简报块(1.7.12 起简报块被挪到末尾,不能再只看头部几条);
// 手机子请求带手机私聊协议;摘要子请求带摘要协议。带简报块的 quiet 请求判定为手机(子请求借用主槽)。
function requestTag(msgs, meta) {
    let brief = false, sum = false, phone = false;
    for (const m of msgs) {
        const t = String(m?.content ?? '');
        if (!t) continue;
        if (!brief && t.includes('〔记忆系统私密简报')) { brief = true; continue; }
        if (!sum && (/【摘要/.test(t) || t.includes('进行摘要') || t.includes('摘要请求'))) { sum = true; continue; }
        if (!phone && (/手机私聊/.test(t) || /手机聊天/.test(t) || t.includes('pocket_status'))) phone = true;
    }
    if (brief && String(meta?.type ?? '') !== 'quiet') return '主聊天';
    if (sum) return '摘要';
    if (phone || brief) return '手机';
    return '其他';
}

// 服务端(酒馆)转发时只带这些字段+custom_include_body/exclude_body 合并,其余内部字段(secret_id等)不上游。
// 前缀比对要排除酒馆内部字段的干扰,把它们单列出来,变了就单独亮出来。
const UP_META_KEYS = ['model', 'temperature', 'max_tokens', 'max_completion_tokens', 'stream', 'presence_penalty', 'frequency_penalty', 'top_p', 'top_k', 'logit_bias', 'seed', 'n', 'logprobs', 'top_logprobs', 'type', 'chat_completion_source', 'custom_url', 'custom_include_body', 'custom_exclude_body', 'custom_include_headers'];
function upMetaSig(data) {
    if (!data || typeof data !== 'object') return '';
    const out = [];
    for (const k of UP_META_KEYS) {
        if (data[k] === undefined) continue;
        out.push(`${k}=${typeof data[k] === 'string' ? data[k] : JSON.stringify(data[k])}`);
    }
    if (Array.isArray(data.stop)) out.push(`stop=${JSON.stringify(data.stop)}`);
    if (Array.isArray(data.tools)) out.push(`tools=${JSON.stringify(data.tools)}`);
    if (data.json_schema) out.push('json_schema=1');
    return out.join('|');
}
const UP_META_LAST = {};   // tag -> 上一次同类请求的 meta sig
function upMetaDiff(tag, sig) {
    const prev = UP_META_LAST[tag];
    UP_META_LAST[tag] = sig;
    if (prev === undefined) return '首';
    if (prev === sig) return '同';
    const toMap = (s) => { const m = {}; for (const seg of s.split('|')) { const i = seg.indexOf('='); if (i > 0) m[seg.slice(0, i)] = seg.slice(i + 1); } return m; };
    const a = toMap(prev), b = toMap(sig);
    const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => a[k] !== b[k]);
    return changed.length ? `变(${changed.slice(0, 4).join(',')})` : '同';
}

// 1.7.17:用量归属改为闭包制——每条捕获记录各自填自己响应的用量。
// 1.7.16 用「最后一条记录」接用量,主聊天(2-3分钟)和摘要子请求(几秒)并发时,
// 子请求响应先回来、用量写错对象,DeepSeek 的读值串台到 argon 主聊天上。
function fillUsage(rec, json) {
    if (!rec) return;
    const u = json?.usage;
    rec.usageSeen = u ? '有' : '无';
    if (!u) return;
    if (rec.read == null) rec.read = u.prompt_cache_hit_tokens ?? u.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? null;
    if (rec.write == null) rec.write = u.prompt_cache_write_tokens ?? u.prompt_tokens_details?.cache_creation_tokens ?? u.cache_creation_input_tokens ?? null;
    if (!rec.model && typeof json.model === 'string') rec.model = json.model;
    if (!rec.id3 && typeof json.id === 'string') rec.id3 = json.id.slice(0, 8);
}
function fillRecFromText(rec, t) {
    try { fillUsage(rec, JSON.parse(t)); return; } catch { /* 不是整段JSON,扫SSE */ }
    const lines = t.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try { fillUsage(rec, JSON.parse(payload)); return; } catch { /* 继续往前找 */ }
    }
    // 1.7.23:兜底——有些中转的用量字段位置不规范,直接扫全文找缓存命中数。
    // 找到字段就按实际值记(0=有用量但没缓存,>0=命中),找不到才算「无用量」。
    const re = /"prompt_cache_hit_tokens"\s*:\s*(\d+)|"cached_tokens"\s*:\s*(\d+)|"prompt_tokens_details"\s*:\s*\{[^{}]*?"cached_tokens"\s*:\s*(\d+)/g;
    let m, found = false;
    while ((m = re.exec(t))) { found = true; const hit = Number(m[1] ?? m[2] ?? m[3]); if (rec.read == null) rec.read = hit; }
    if (found) { rec.usageSeen = rec.usageSeen ?? '有'; return; }
    rec.usageSeen = rec.usageSeen ?? '无';
}

// 报告里不出现完整接口地址(会贴到群里),主机只留头尾,路径只留末段。
function maskHost(h) {
    if (!h) return '';
    const dot = h.lastIndexOf('.');
    return dot > 2 ? `${h.slice(0, 2)}***${h.slice(dot)}` : h.slice(0, 2) + '***';
}
function maskPath(p, brief) {
    if (!p) return '';
    const seg = p.split('/').filter(Boolean);
    const last = seg.slice(-1)[0] || '';
    if (brief) return seg.length > 2 ? `${seg.slice(0, 2).join('/')}/…/${last}` : seg.join('/');
    return seg.length > 1 ? `…/${last}` : `/${last}`;
}
function fmtGap(sec) {
    if (sec == null) return '首轮';
    if (sec < 60) return `${sec}秒`;
    const m = Math.floor(sec / 60), s = sec % 60;
    return s ? `${m}分${s}秒` : `${m}分`;
}

// 1.7.16:页面请求走酒馆本地代理路由(/api/backends/…),主机=页面宿主是正常架构,
// 之前拿它跟 custom_url 比、报「与custom_url不同!」是误报。这里改成说人话。
function upHostNote(customUrl) {
    const localHost = (typeof location !== 'undefined' && location.host) || '';
    if (!UP.hosts.length) return '';
    const allLocal = !!localHost && UP.hosts.every(h => h === localHost);
    if (allLocal) return `＝页面宿主(请求经酒馆本地代理转发上游,属正常)`;
    if (localHost) return `｜页面宿主 ${maskHost(localHost)}(有请求不经本地代理,注意)`;
    const host = String(customUrl || '').split('/')[2] || '';
    return host ? (UP.hosts.some(h => h === host) ? '｜与custom_url一致' : '｜与custom_url不同!') : '';
}

// 兼容 OpenAl 兼容接口(chat/completions、chat-completions 代理路径)、OpenAI Responses、Gemini 原生路径
const UP_PATH = /(chat[-_]?completions|responses|generateContent)/i;

function wrapFetch() {
    if (typeof globalThis.fetch !== 'function') { UP.wrapErr = 'globalThis.fetch 不是函数'; return false; }
    const realFetch = globalThis.fetch;   // 可能是真 fetch,也可能是别的插件的包装——接在后面就行,请求照样流经我们
    const wrapped = async function (input, init) {
        // 1.7.20:被别的插件换掉后,旧包装可能仍留在调用链里(新包装→对方→旧包装→真fetch),
        // 同一请求会被记两遍,第二遍永远显示「前缀100%」(它比的是自己刚存下的副本)。
        // 旧包装发现自己已不是最外层时,只透传不记录,消除重复行。
        if (globalThis.fetch !== wrapped) return realFetch.apply(this, arguments);
        // 1.7.21:保活续命请求(插件自己发的)不记录、不参与比对,原样放行
        if (init && init.__cfKeepAlive) return realFetch.apply(this, arguments);
        // 先记请求侧(失败也要留痕),再放行,最后读响应侧(用量写回本条记录自己的闭包,不串台)
        let url = '';
        let myRec = null;
        try {
            url = String(typeof input === 'string' ? input : (input?.url || '')).split('?')[0];
            const method = String((init && init.method) || (typeof input !== 'string' ? input?.method : '') || 'GET').toUpperCase();
            if (method === 'POST' && url) {
                const hostPath = `${url.split('/')[2] || ''}/${url.split('/').slice(3).join('/')}`;
                if (!UP.seenPosts.includes(hostPath) && UP.seenPosts.length < 12) UP.seenPosts.push(hostPath);
            }
            if (UP_PATH.test(url)) {
                const host = url.split('/')[2] || '';
                if (!UP.hosts.includes(host) && UP.hosts.length < 6) UP.hosts.push(host);
                UP.lastPath = maskHost(host) + maskPath(url.replace(/^https?:\/\/[^/]+/, ''));
                let body = init?.body;
                if (typeof body !== 'string' && typeof input !== 'string') body = input?.body;   // fetch(Request) 时 body 在 Request 上
                const pushRec = (data) => {
                    const msgs = data?.messages;
                    if (!Array.isArray(msgs) || !msgs.length) return;
                    const tag = requestTag(msgs, data);
                    upstreamCompare(msgs, tag);
                    UP.calls++;
                    // 1.7.20:记下距上轮同类型请求的间隔——隐式缓存 TTL 只有约4分钟,隔久了 0 缓存属正常过期
                    const t0 = Date.now();
                    const gap = UP.lastAt[tag] ? Math.round((t0 - UP.lastAt[tag]) / 1000) : null;
                    UP.lastAt[tag] = t0;
                    const rec = { t: new Date().toTimeString().slice(0, 8), n: msgs.length, tag, gap, pct: UP.pct, changedAt: UP.changedAt, read: null, write: null, usageSeen: '', model: '', id3: '', ty: String(data?.type ?? ''), mdl: String(data?.model ?? ''), meta: upMetaDiff(tag, upMetaSig(data)), path: maskPath(url.replace(/^https?:\/\/[^/]+/, '')) };
                    myRec = rec;
                    if (tag === '主聊天') {
                        // 1.7.21:保活续命的数据来源——最后一轮主聊天的消息体+稳定前缀长度
                        UP.mainInFlight = (UP.mainInFlight || 0) + 1;
                        UP.mainInFlightAt = t0;   // 1.7.27:计数清零超时自愈用
                        UP.lastUserAt = t0;
                        // 1.7.24:原请求的 headers 一并记下(可能带鉴权),保活重发必须原样带上,
                        // 否则直连网关的请求无头重发会被拒,保活永远失败
                        let lmHeaders = null;
                        try {
                            const h = (init && init.headers) || (typeof input !== 'string' && input && input.headers) || null;
                            if (h) lmHeaders = Object.fromEntries(new Headers(h).entries());
                        } catch { /* 拿不到就算了 */ }
                        UP.lastMain = { url, data, headers: lmHeaders };
                        UP.lastStableCount = UP.changedAt ? UP.changedAt - 1 : Math.max(0, msgs.length - 1);
                    }
                    UP.hist.unshift(rec);
                    while (UP.hist.length > 10) {
                        const i = UP.hist.findIndex(r => r.tag === '其他');
                        if (i > 0) UP.hist.splice(i, 1); else UP.hist.pop();
                    }
                };
                if (typeof body === 'string') {
                    try { pushRec(JSON.parse(body)); } catch { /* 非JSON不管 */ }
                } else if (body && typeof body.getReader === 'function') {
                    // body 是流:tee 出一份读,原流照发
                    try {
                        const [a, b] = body.tee();
                        if (init) init.body = a;
                        let chunks = '', done = false;
                        while (!done) {
                            const r = await b.getReader().read();
                            done = r.done;
                            if (r.value) chunks += new TextDecoder().decode(r.value);
                        }
                        try { pushRec(JSON.parse(chunks)); } catch { /* 读不了就算了 */ }
                    } catch { /* 观察失败不影响请求 */ }
                }
            }
        } catch { /* 观察失败不影响请求 */ }
        const res = await realFetch.apply(this, arguments);
        try {
            const url2 = String(typeof input === 'string' ? input : (input?.url || '')).split('?')[0];
            if (!UP_PATH.test(url2) || !myRec) return res;
            // 流式(SSE)和非流式都能读到用量:先按整段JSON,不行就扫最后的 data: 行
            // 1.7.26:clone 若被别的包装抢读而抛错,也要把 mainInFlight 减回去,否则保活会被「生成中」永久挡住
            try {
                // 1.7.27:读全文加5分钟超时——个别响应流对 clone 永不收尾(明细里表现是「读-」且无响应),
                // text() 会一直挂起,finally 减计数永不执行,保活被「生成中」永久挡死。超时兜底走catch减计数。
                const timed = Promise.race([
                    res.clone().text(),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('读响应超时')), 5 * 60 * 1000)),
                ]);
                timed.then((t) => fillRecFromText(myRec, t)).catch(() => { /* 观察失败不影响请求 */ })
                    .finally(() => { if (myRec && myRec.tag === '主聊天') UP.mainInFlight = Math.max(0, (UP.mainInFlight || 0) - 1); });
            } catch {
                if (myRec && myRec.tag === '主聊天') UP.mainInFlight = Math.max(0, (UP.mainInFlight || 0) - 1);
            }
        } catch { /* 观察失败不影响请求 */ }
        return res;
    };
    wrapped.__cfProbe = true;
    UP.ref = wrapped;
    UP.hooked = true;
    globalThis.fetch = wrapped;
    return true;
}

// 1.7.14:有的插件在启动后还会重挂 fetch(手里握着启动前保存的原始引用),
// 直接把我们的包装挤出调用链。定时检查,被挤掉就再接回去(接到当前 fetch 后面)。
function reassertProbe() {
    try {
        if (UP.hooked && globalThis.fetch !== UP.ref) {
            wrapFetch();
            UP.replaced++;
            UP.lastReplacedAt = new Date().toTimeString().slice(0, 8);
            if (settings().log) console.log(`[Cache Friendly] fetch 被别的插件换掉,已抢回(第${UP.replaced}次)`);
        }
    } catch { /* 抢回失败不影响业务 */ }
}

function hookUpstreamProbe() {
    wrapFetch();
    try { setInterval(reassertProbe, 2000); } catch { /* 定时器失败就算了,每轮体检时还会检查 */ }
    try { setInterval(keepAliveTick, 30000); } catch { /* 保活检查装不上就算了 */ }
}

// ── 1.7.21:保活续命 ─────────────────────────────────────────────
// 谷歌隐式缓存 TTL 实测只有约4分钟(从「请求发出后缓存写入那一刻」起算,不是从生成结束起算),
// 生成多久就吃掉多久TTL。开启后每3分钟把「上轮主聊天的稳定前缀」重发一次续期(1.7.32起生成
// 吃TTL≥2.5分钟的轮次会在生成结束瞬间补发),结尾附系统指令压思维token,前缀太小时跳过。
// 1小时内没发消息自动关闭,人走了不继续烧钱。只对主聊天接口生效,不碰副API/摘要。
const KA = { count: 0, lastAt: 0, lastRead: null, miss: 0, unknown: 0, lastDetail: '', lastSkip: '', lastKeys: '', lastBodyKeys: '', repeated: false, lastSig: '', skipNote: '', wasInFlight: false, lastPingMsgs: null, probeResult: '' };
function sendKeepAlive() {
    const lm = UP.lastMain;
    if (!lm || !Array.isArray(lm.data?.messages)) { KA.lastSkip = '还没有主聊天请求可续'; return; }
    const msgs = lm.data.messages;
    const n0 = UP.lastStableCount > 0 ? UP.lastStableCount : Math.max(0, msgs.length - 1);
    if (n0 <= 0 || n0 >= msgs.length) { KA.lastSkip = '稳定前缀条数异常,不发'; return; }
    // 1.7.33:只续「与上次完全相同的共同前缀」——实测稳定前缀每轮微漂移(±200token),每条ping都读0全价写¥0.16;
    // 相同前缀的ping只花命中价¥0.02(账单01:58:06写33,333→02:01:34读31,284铁证)。逐条签名找共同前缀
    const sigMsg = (m) => {
        const c = typeof m?.content === 'string' ? m.content : '';
        return `${m?.role || ''}|${c.length}|${c.slice(0, 16)}|${c.slice(-16)}`;
    };
    let n = n0;
    if (KA.lastPingMsgs) {
        n = 0;
        const cap = Math.min(n0, KA.lastPingMsgs.length);
        while (n < cap && sigMsg(msgs[n]) === sigMsg(KA.lastPingMsgs[n])) n++;
    }
    // 1.7.31:前缀太小时ping不但续不上下一轮,还会把上游唯一缓存槽挤掉、害真请求全价——跳过
    const preChars = msgs.slice(0, n).reduce((a, m) => a + (typeof m?.content === 'string' ? m.content.length : 0), 0);
    if (preChars < 3000) { KA.skipNote = `共同前缀太小(${preChars}字)未发,避免挤掉上游缓存`; return; }
    // 1.7.31:结尾加系统指令,让模型别再认真「回话」——实测前缀末尾是你的真实消息,模型真在思考+续写,
    // 每次烧满2,048思维token(账单¥0.08/次,是保活贵的元凶)。指令式结尾把思考量压下来
    const tailMsg = [{ role: 'system', content: '（系统指令:本请求仅用于缓存续期。忽略以上对话,不要思考,只回复一个空格。）' }];
    // 1.7.31:签名用于判断两次ping提示词是否相同——只有连续相同还读0才说明通道不给缓存
    KA.repeated = (KA.lastPingMsgs !== null && n === KA.lastPingMsgs.length);
    KA.skipNote = '';
    // stream改false拿整段JSON响应,用量解析不用扫SSE;max_tokens提到16(思维模型下限过小会被拒);
    // 剔除stream_options/tools/tool_choice,避免非流式+16token下触发工具调用或参数冲突
    const body = Object.assign({}, lm.data, { messages: msgs.slice(0, n).concat(tailMsg), max_tokens: 16, max_completion_tokens: 16, stream: false });
    delete body.stream_options; delete body.tools; delete body.tool_choice;
    // 1.7.30:实测保活响应输出2,048字(账单¥0.08/次,是「1毛多」的元凶)——服务端重建请求时
    // include_body 的附加参数最后合并、能覆盖顶层 max_tokens,所以顶层和 include_body 里的
    // max_tokens/max_completion_tokens 全压到16,输出成本从¥0.08压到≈¥0.0006
    if (typeof body.custom_include_body === 'string' && /\bmax_(completion_)?tokens\b/i.test(body.custom_include_body)) {
        body.custom_include_body = body.custom_include_body
            .replace(/"max_tokens"\s*:\s*\d+/gi, '"max_tokens": 16')
            .replace(/"max_completion_tokens"\s*:\s*\d+/gi, '"max_completion_tokens": 16')
            .replace(/\b(max_tokens|max_completion_tokens)\s*:\s*["']?\d+["']?/gi, '$1: 16');
    }
    // 1.7.30:请求体字段名留进报告——若输出还是压不住,字段名直接暴露是哪个配置在覆盖(只记键名,不带值)
    KA.lastKeys = String(Object.keys(lm.data).slice(0, 30).join('、')).slice(0, 200);
    KA.lastBodyKeys = '';
    try {
        const ib = lm.data.custom_include_body;
        if (typeof ib === 'string' && ib.trim()) {
            try { KA.lastBodyKeys = Object.keys(JSON.parse(ib)).join('、'); }
            catch {
                const ks = [...ib.matchAll(/^[\s-]*["']?([A-Za-z_][\w.]*)["']?\s*:/gm)].map(m => m[1]);
                KA.lastBodyKeys = [...new Set(ks)].join('、');
            }
        }
    } catch { /* 键名提取失败不影响 */ }
    KA.lastBodyKeys = String(KA.lastBodyKeys).slice(0, 200);
    // 1.7.24:带上原始请求的 headers(可能含鉴权),只覆盖 Content-Type——无头重发会被网关拒收
    // 1.7.28:必须用 Headers.set 替换(大小写不敏感)。之前 Object.assign 把原请求的小写 content-type
    // 和大写 Content-Type 都留了下来,fetch 会合并成 "application/json, application/json",
    // express 解析不出 body → 酒馆服务端走到「不支持的接口类型」分支 → 400 {"error":true}(已读源码+本地实测确认)
    const hdrs = new Headers(lm.headers || {});
    hdrs.set('Content-Type', 'application/json');
    const init = { method: 'POST', headers: hdrs, body: JSON.stringify(body), __cfKeepAlive: true };
    // 1.7.33:记下本次实际发送的消息(共同前缀),下次ping只续与它完全相同的部分,避免前缀漂移导致每条全价写
    KA.lastPingMsgs = msgs.slice(0, n);
    globalThis.fetch(lm.url, init).then((res) => {
        KA.count++;
        KA.lastAt = Date.now();
        const r = res && typeof res.clone === 'function' ? res.clone() : res;   // 防别的包装抢读 body
        r.text().then((t) => {
            if (!res || !res.ok) {
                // 1.7.24:失败也留痕,报告里能看到具体原因(之前只记「无用量」,没法排查)
                KA.lastRead = null;
                KA.lastDetail = `HTTP ${res ? res.status : '网络失败'}｜${String(t || '').slice(0, 100)}`;
                KA.unknown = (KA.unknown || 0) + 1;
                if (settings().log) console.log('[Cache Friendly] 保活请求失败:', KA.lastDetail);
                return;
            }
            const tmp = { read: null };
            fillRecFromText(tmp, t);
            KA.lastRead = tmp.read;
            KA.lastDetail = (tmp.usageSeen === '无') ? `200但用量不可见｜${String(t || '').slice(0, 100)}` : '';
            if (settings().log) console.log('[Cache Friendly] 保活响应:', tmp.usageSeen, '读', tmp.read);
            // 1.7.23:区分两种证据——「空手」(响应里明说缓存读=0,通道真没给缓存,
            // 3次自关)和「无用量」(响应里解析不到用量,可能只是格式问题,6次才自关)
            if (tmp.read > 0) { KA.miss = 0; KA.unknown = 0; }
            else if (tmp.read === 0) {
                // 1.7.31:只有连续两次ping提示词相同仍读0才算「通道不给缓存」;提示词变了读0=正常重写缓存,
                // 不计空手(布局变动/新话题都会触发重写,否则会被误判3次自关)
                if (KA.repeated) KA.miss = (KA.miss || 0) + 1; else { KA.miss = 0; }
            }
            else KA.unknown = (KA.unknown || 0) + 1;
        }).catch(() => { KA.lastRead = null; KA.unknown = (KA.unknown || 0) + 1; });
    }).catch((e) => {
        // 1.7.26:fetch 直接抛错(拒绝/断网/CORS)也留痕,之前这里静默,报告里只看到「已发0次」没法排查
        KA.lastDetail = `fetch异常:${String((e && e.message) || e).slice(0, 80)}`;
        KA.unknown = (KA.unknown || 0) + 1;
    });
}
function keepAliveTick() {
    const s = settings();
    if (!s.keepAlive) return;
    const now = Date.now();
    if (now - UP.lastUserAt >= 60 * 60 * 1000) {
        // 1小时没发消息:自动关闭,防后台空烧钱
        settings().keepAlive = false;
        saveSettingsDebounced();
        const el = document.getElementById('cf_keepalive');
        if (el) el.checked = false;
        if (typeof toastr !== 'undefined') toastr.info('1小时没发消息,保活续命已自动关闭(可再手动打开)', '缓存友好');
        if (s.log) console.log('[Cache Friendly] 保活续命:1小时无消息,自动关闭');
        return;
    }
    // 1.7.23:空手(响应明说缓存读=0)3次自关——通道没给缓存,再发就是全价白烧;
    // 无用量(解析不到)6次才自关——可能只是格式问题,给多点耐心
    if ((KA.miss || 0) >= 3) {
        settings().keepAlive = false;
        saveSettingsDebounced();
        const el = document.getElementById('cf_keepalive');
        if (el) el.checked = false;
        if (typeof toastr !== 'undefined') toastr.warning('连续3次保活都拿到「缓存读=0」,该通道没给缓存,保活续命已自动关闭', '缓存友好');
        if (s.log) console.log('[Cache Friendly] 保活续命:连续3次缓存读=0,自动关闭');
        return;
    }
    if ((KA.unknown || 0) >= 6) {
        settings().keepAlive = false;
        saveSettingsDebounced();
        const el = document.getElementById('cf_keepalive');
        if (el) el.checked = false;
        if (typeof toastr !== 'undefined') toastr.warning('连续6次保活响应读不到用量,保活续命已自动关闭', '缓存友好');
        if (s.log) console.log('[Cache Friendly] 保活续命:连续6次无用量,自动关闭');
        return;
    }
    // 1.7.32:生成刚结束且这轮生成吃掉了≥2.5分钟TTL(缓存只剩<1.5分钟)→立即补发续命,
    // 别等3分钟节奏——不然缓存死在等待里,第一发又得全价重写(生成>4分钟的轮次救不了,但早写早续命)
    const inFlight = (UP.mainInFlight || 0) > 0;
    const justEnded = KA.wasInFlight && !inFlight;
    KA.wasInFlight = inFlight;
    if (justEnded && now - UP.lastUserAt >= 150000 && now - KA.lastAt >= 180000) {
        KA.lastSkip = '生成刚结束,立即补发续命';
        sendKeepAlive();
        if (!KA.skipNote) KA.skipNote = '生成结束立即补发(生成吃了≥2.5分钟TTL)';
        return;
    }
    if (now - UP.lastUserAt < 180000) { KA.lastSkip = `上一轮真请求未满3分钟,缓存还活着(${Math.round((180000 - (now - UP.lastUserAt)) / 1000)}秒后可续)`; return; }
    // 1.7.27:生成中计数若6分钟还没归零(个别响应流对clone永不收尾),强制复位,别让保活永久让路
    if ((UP.mainInFlight || 0) > 0 && now - (UP.mainInFlightAt || 0) > 6 * 60 * 1000) { UP.mainInFlight = 0; KA.lastSkip = '生成中计数超时,已强制复位'; }
    if ((UP.mainInFlight || 0) > 0) { KA.lastSkip = '生成中,让路'; return; }
    if (now - KA.lastAt < 180000) { KA.lastSkip = '距上次续命未满3分钟'; return; }
    KA.lastSkip = '已放行(发出中)';
    sendKeepAlive();
}

function upJudge() {
    // 1.7.17:先要「用量已回到本条记录」的(闭包制,不会串台);其次任意主聊天记录;再其次最新一条
    const withUsage = UP.hist.find(r => r.tag === '主聊天' && r.usageSeen);
    const rec = withUsage || UP.hist.find(r => r.tag === '主聊天') || UP.hist[0];
    if (!rec) return '还没捕获到发往本接口的请求';
    if (rec.tag !== '主聊天') return `只捕获到「${rec.tag}」子请求,还没见到主聊天请求`;
    if (rec.usageSeen === '无') return '主聊天响应里没有缓存用量字段(中转没透传),拿账单对照';
    if (!rec.usageSeen) return '主聊天响应还没读全(流未结束或未捕获完整),继续聊几轮再看';
    if (rec.read > 0) return `上游给了缓存(读${rec.read}),命中正常`;
    // 1.7.22:先扫最近几条——只要有「间隔很短+前缀一半以上没变+读0」,就是上游的锅,
    // 别让最新一条的「正常过期」结论把实锤盖住(实测:距上轮30秒+前缀80%仍读0)
    const fresh0 = UP.hist.find(r => r.tag === '主聊天' && r.usageSeen && r.read === 0 && r.gap != null && r.gap < 240 && (r.pct ?? 0) >= 50);
    if (fresh0) {
        // 1.7.29:上一轮必须完整读完且有用量,它的缓存写入才算数。上一轮若被中止/出错/无用量,
        // 缓存大概率没写上,短间隔+0缓存只是假象——连续重新生成最容易触发,别冤枉上游。
        const i = UP.hist.indexOf(fresh0);
        const prev = UP.hist[i + 1];
        if (!prev || prev.tag !== '主聊天' || prev.usageSeen !== '有') {
            return `0缓存疑似假象:${fresh0.t} 那轮距上轮仅${fmtGap(fresh0.gap)}、前缀${fresh0.pct}%,但上一轮(${prev ? prev.t : '?'})没读全(被中止/出错/无用量),缓存大概率没写上,短间隔不算数。等连续两轮都完整读完仍0缓存,再判上游问题`;
        }
        return `上游问题:${fresh0.t} 那轮距上轮仅${fmtGap(fresh0.gap)}、前缀${fresh0.pct}%仍0缓存 → 该通道/节点没给缓存(不是提示词也不是TTL)。同供应商其他模型若正常命中(见捕获明细),基本坐实`;
    }
    // 1.7.20:0 缓存时先看距上轮多久——隐式缓存 TTL 实测只有约4分钟(≤3.5分钟全命中、≥4分钟全零),
    // 隔久了过期是正常的,不能怪上游节点。
    if (rec.gap != null && rec.gap >= 240) return `0缓存属正常过期:距上轮同类型请求 ${fmtGap(rec.gap)},超过隐式缓存TTL(实测≈4分钟)。想保缓存就4分钟内连聊,或问中转是否支持显式缓存(cachedContent)`;
    if ((rec.pct ?? 0) >= 50) return '实发前缀一半以上没变,上游却 0 缓存 → 上游问题(节点轮换/中转改写),不是提示词的锅';
    return '本轮实发内容本身有变(见断点),0 缓存是提示词变化所致';
}

function moveVolatileExt() {
    const list = extVolatileSet() || [];
    BAIBAI_STAT.historyChanging = false;
    let moved = 0;
    for (const key of Object.keys(extension_prompts)) {
        if (EXT_SKIP.test(key) || VECTOR_KEYS.includes(key)) continue;
        const p = extension_prompts[key];
        if (!p || !p.value || p.position === extension_prompt_types.NONE) continue;
        const val = String(p.value);
        const before = EXT_LAST.get(key);
        EXT_LAST.set(key, val);
        if (list.includes(key)) {
            p.position = extension_prompt_types.IN_CHAT;
            p.depth = 0;
            moved++;
            continue;
        }
        if (extAtEnd(p)) continue;
        if (before !== undefined && before !== val) {
            // 柏宝书历史摘要关闭挪尾时：不挪也不进「已挪走」名单，只在体检里单独提示
            if (key === BAIBAI_HISTORY && !settings().baibaiHistory) { BAIBAI_STAT.historyChanging = true; continue; }
            markExtVolatile(key, '这轮内容跟上轮不一样');
        }
    }
    return moved;
}

// ── 1.7.18:贴楼静态槽挪前 ──────────────────────────────────────
// 酒馆把 IN_CHAT 深度0 的多条注入槽拼成一条消息(实测:状态快照+时间锚点+口袋手机+新状态栏规则
// ≈14,530字拼成一条)。只有状态快照每轮在变,其余几条内容稳定却陪着它每轮全价重付。
// 这里逐槽记内容:连续2轮不变的贴楼槽(≥500字)改到 IN_PROMPT(主提示词区),并入前缀吃缓存;
// 每轮在变的槽(状态快照)留在末尾。柏宝书每轮会重置槽位,本插件每轮重新挪。
// 槽内容之后若又变了,计数器清零、位置保持 IN_PROMPT(新内容并入前缀,一轮后重新稳定)。
const EXT_STABLE = new Map();   // key -> 连续不变的轮数
function moveStableSlotsFront() {
    const s = settings();
    if (!s.stableSlotsFront) return { n: 0, names: [] };
    const moved = [];
    for (const key of Object.keys(extension_prompts)) {
        // 1.7.22:pocket_phone_* 是半静态(手机聊天推进时联系人内容会更新),挪进前缀后一变
        // 会把整段前缀砸到10%(实测),它只配待在末尾,不参与挪前
        if (/^(customWIOutlet|QUIET_PROMPT|__STORY_STRING__|pocket_phone_)/.test(key)) continue;
        if (VECTOR_KEYS.includes(key)) continue;
        if (BAIBAI_KEYS.has(key) && key !== 'baibai_book_time_tag') continue;   // 状态快照/历史摘要/召回每轮在变,留在末尾
        if ((extVolatileSet() || []).includes(key)) continue;                  // 已知每轮变的
        const p = extension_prompts[key];
        if (!p || !p.value) continue;
        if (p.position !== extension_prompt_types.IN_CHAT || Number(p.depth) !== 0) continue;
        const val = String(p.value);
        if (val.length < 500) continue;
        const before = EXT_LAST.get(key);
        EXT_LAST.set(key, val);
        const rounds = (before !== undefined && before === val) ? (EXT_STABLE.get(key) || 0) + 1 : 0;
        EXT_STABLE.set(key, rounds);
        if (rounds >= 2) {
            p.position = extension_prompt_types.IN_PROMPT;
            moved.push(key);
        }
    }
    return { n: moved.length, names: moved };
}

// 把以「记忆系统私密简报」开头的消息从原位挪到数组末尾(拦截器与提示词事件共用)。
// 只重排数组元素顺序,不换数组引用、不改任何一条的内容 —— 酒馆若发送同一引用,重排便生效。
function moveBriefToEnd(chat) {
    if (!Array.isArray(chat) || chat.length <= 1) return 0;
    let moved = 0;
    const last = msgText(chat[chat.length - 1]) || '';
    const stopAt = last.startsWith(BRIEF_HEAD) ? 1 : 0;
    for (let i = chat.length - 1 - stopAt; i >= 0; i--) {
        const t = msgText(chat[i]) || '';
        if (t.startsWith(BRIEF_HEAD)) {
            const [m] = chat.splice(i, 1);
            chat.push(m);
            moved++;
        }
    }
    return moved;
}

globalThis.cacheFriendly_interceptor = async function (chat) {
    const s = settings();
    // 1.7.6:记录拦截器执行轨迹——柏宝书副API也可能触发拦截器,挪了 0 条的原因要能看到
    STAT.runs++;
    STAT.trace.push(`run${STAT.runs}:ext=${STAT.ext},stateDepth=${extension_prompts['baibai_book_memory_state']?.depth},listHasState=${(extVolatileSet() || []).includes('baibai_book_memory_state')}`);
    if (STAT.trace.length > 6) STAT.trace.shift();
    // 1.7.4:拦截器收到的 chat 是酒馆过滤后的副本数组。柏宝书(或它的新版)把「记忆系统私密简报」
    // 插在聊天中段、且内容每轮都变，会打碎它后面整段缓存。这里把简报块从原位挪到数组末尾：
    // 只动这份副本(酒馆对这份数组做的过滤本来就产生了新数组),不碰真实聊天数据。
    STAT.briefMoved = moveBriefToEnd(chat);
    if (STAT.briefMoved && s.log) console.log(`[Cache Friendly] moved ${STAT.briefMoved} 简报块 to the end`);
    // 1.7.4 调试:记下拦截器运行时的注入槽深度(挪动之前的样子)
    STAT.preSlots = Object.entries(extension_prompts)
        .filter(([, p]) => p && p.position === extension_prompt_types.IN_CHAT && String(p.value || '').length > 8)
        .map(([k, p]) => `${k.replace('baibai_book_', 'bbs_')}@${p.depth}:${String(p.value).length}`)
        .join(' ');
    STAT.ext = s.extToEnd ? moveVolatileExt() : 0;
    // 1.7.18:贴楼静态槽挪前——要在 moveVolatileExt 之后跑(它会把变了的槽标记进 volatile 名单)
    const sf = moveStableSlotsFront();
    STAT.stableFront = sf.n; STAT.stableFrontList = sf.names;
    try { trackStaticWI(); } catch (e) { console.warn('[Cache Friendly] trackStaticWI failed', e); }
    if (!s.vectorsToEnd) return;
    let moved = 0;
    for (const key of VECTOR_KEYS) {
        const p = extension_prompts[key];
        if (!p || !p.value) continue;
        const atEnd = p.position === extension_prompt_types.IN_CHAT && Number(p.depth) === 0;
        if (atEnd) continue;
        p.position = extension_prompt_types.IN_CHAT;
        p.depth = 0;
        moved++;
    }
    STAT.vectors = moved;
    if (s.log && moved) console.log(`[Cache Friendly] moved ${moved} vector recall block(s) to the end`);
};

// ── 缓存体检 ─────────────────────────────────────────────────────
// 每轮把要发出去的消息跟上一轮比：从开头起有多少字一模一样（= 理论上能命中缓存的部分）。
// 掉下来时指出从哪儿开始变的，尽量认出是哪条世界书 / 角色卡哪一栏 / 向量召回。
// 只在本地比，不发任何请求；只看文字，不看缓存标记。
const CHECK = { chatId: null, prev: null, wiNow: [], wiPrev: [], history: [] };
const STAT = { moved: 0, flattened: 0, vectors: 0, ext: 0, briefMoved: 0, briefTail: 0, stableFront: 0, stableFrontList: [], preSlots: '', runs: 0, trace: [], bootAt: new Date().toLocaleTimeString(), readyAt: '', wiEvents: 0, actEvents: 0, promptEvents: 0, dryEvents: 0, subEvents: 0, lenTrace: [] };   // 最近一轮挪了多少，给测试报告用

function msgText(m) {
    if (!m) return '';
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return m.content.map(p => (p && typeof p.text === 'string') ? p.text : '').join('');
    return '';
}

function onWorldInfoActivated(entries) {
    STAT.actEvents++;
    CHECK.wiPrev = CHECK.wiNow;   // 上一轮亮过、这一轮灭了的条目，也要认得出来
    CHECK.wiNow = Array.isArray(entries) ? entries.map(e => ({ id: entryId(e), name: e.comment || (Array.isArray(e.key) ? e.key.join(',') : '') || `#${e.uid}`, text: String(e.content || '') })) : [];
    // 宏在激活时已经替换好了：跟上一轮比，真变了就记下来
    for (const e of CHECK.wiNow) {
        const before = LAST.get(e.id);
        if (before !== undefined && before !== e.text) markVolatile(e.id, '这轮内容跟上轮不一样');
        LAST.set(e.id, e.text);
    }
}

// 在 text 的第 pos 个字附近，认一认这是谁的内容
function whoIsAt(text, pos) {
    const covers = (needle) => {
        if (!needle || needle.length < 8) return false;
        const head = needle.slice(0, 60);
        let i = text.indexOf(head);
        while (i >= 0) {
            if (pos >= i - 2 && pos <= i + needle.length + 2) return true;
            i = text.indexOf(head, i + 1);
        }
        return false;
    };
    for (const e of [...CHECK.wiNow, ...CHECK.wiPrev]) if (covers(e.text)) { CHECK.hitId = e.id; return `世界书「${e.name}」`; }
    // <% %> 模板是发送前才渲染的，激活时的内容对不上，用模板里固定的文字片段去认
    for (const [id, info] of ENTRY) {
        if (!info.macro) continue;
        const parts = info.raw.split(/<%[\s\S]*?%>|\{\{[\s\S]*?\}\}/).map(x => x.trim()).filter(x => x.length >= 12);
        if (parts.some(covers)) { CHECK.hitId = id; return `世界书「${info.name}」`; }
    }
    for (const key of VECTOR_KEYS) if (covers(String(extension_prompts[key]?.value || ''))) return '向量召回';
    // 柏宝书的历史摘要/状态快照/向量召回共用「私密简报」开头，按 key 顺序认会把历史摘要误报成状态快照；
    // 先用块内子标题（[历史剧情摘要]/[当前状态]/[相关回忆]）精确定位
    for (const b of BAIBAI_BLOCKS) {
        const raw = String(extension_prompts[b.key]?.value || '');
        if (!raw || raw.length < 8) continue;
        const head = raw.slice(0, 60);
        let i = text.indexOf(head);
        while (i >= 0) {
            if (pos >= i - 2 && pos <= i + raw.length + 2) {
                const tagAt = text.indexOf(b.tag, i);
                if (tagAt > i && tagAt < i + raw.length) { CHECK.extHit = b.key; return `插件注入「${b.label}」`; }
            }
            i = text.indexOf(head, i + 1);
        }
    }
    for (const key of Object.keys(extension_prompts)) {
        if (EXT_SKIP.test(key) || VECTOR_KEYS.includes(key) || BAIBAI_KEYS.has(key)) continue;
        const raw = String(extension_prompts[key]?.value || '');
        const parts = [raw, ...raw.split(/\{\{[\s\S]*?\}\}/).map(x => x.trim()).filter(x => x.length >= 12)];
        if (parts.some(covers)) { CHECK.extHit = key; return `插件注入「${key}」`; }
    }
    const ctx = SillyTavern.getContext();
    const ch = ctx.characters?.[ctx.characterId];
    if (ch) {
        const f = { description: '角色描述', personality: '角色性格', scenario: '场景', mes_example: '对话示例' };
        for (const k in f) if (covers(String(ch[k] || ''))) return `角色卡·${f[k]}`;
    }
    return '';
}

function snippet(t, pos) {
    return t.slice(Math.max(0, pos - 6), pos + 24).replace(/\s+/g, ' ');
}

function runCheckup(chat) {
    const s = settings();
    if (!s.checkup) return;
    reassertProbe();   // 1.7.14:每轮体检时顺手检查 fetch 包装还在不在
    const ctx = SillyTavern.getContext();
    const chatId = ctx.getCurrentChatId?.() ?? null;
    // 1.7.3:与酒馆 coreChat 同口径——隐藏楼(is_system)不发给模型,体检只比「真正会发出去的」消息。
    const raw = chat.map((m, i) => ({ i, role: m.role, isSys: !!m.is_system, extra: m.extra || {}, text: msgText(m) }));
    const hidden = raw.filter(m => m.isSys && !Array.isArray(m.extra?.tool_invocations));
    const now = raw.filter(m => !m.isSys || Array.isArray(m.extra?.tool_invocations));
    const prev = (CHECK.chatId === chatId) ? CHECK.prev : null;
    CHECK.chatId = chatId; CHECK.prev = now;
    if (!prev) { CHECK.history = []; showCheckup('等下一轮再比（第一轮没东西可比）', null); return; }

    const total = now.reduce((a, m) => a + m.text.length, 0) || 1;
    let same = 0, k = 0, pos = 0;
    for (; k < now.length && k < prev.length; k++) {
        if (now[k].role === prev[k].role && now[k].text === prev[k].text) { same += now[k].text.length; continue; }
        if (now[k].role === prev[k].role) pos = commonPrefix(prev[k].text, now[k].text);
        same += pos;
        break;
    }
    const pct = Math.round(100 * same / total);
    // 1.7.6:把 <user_input> 包裹归一化后再比一遍——预设正则每轮包的/没包的差异
    // 会把同一条消息判成"变了"。标签换成空格再压平空白,去掉包裹+其后空格的影响。
    const strip = (t) => t.replace(/<\s*\/?\s*user_input\s*>/gi, ' ').replace(/\s+/g, ' ').trim();
    let sameN = 0, kN = 0;
    for (; kN < now.length && kN < prev.length; kN++) {
        if (now[kN].role !== prev[kN].role) break;
        const a = strip(prev[kN].text), b = strip(now[kN].text);
        if (a === b) { sameN += now[kN].text.length; continue; }
        sameN += commonPrefix(a, b);
        break;
    }
    const pctN = Math.round(100 * sameN / total);
    const tail = now.length - k;   // 变化点后面还剩几条(按实际发出去的口径)
    let where = '';
    // 调试:把变化点现场和柏宝书槽位状态记下来,写进测试报告(1.7.3)
    const dbgItem = (list, kk) => {
        const m = list && list[kk];
        if (!m) return '';
        const ex = m.extra || {};
        const tag = ex.bbs_hidden ? '柏宝书隐藏标记' : (ex.type ? `type=${ex.type}` : '普通消息');
        return `raw第${m.i + 1}条 role=${m.role} is_system=${m.isSys ? 1 : 0} ${tag}`;
    };
    // 1.7.9:断点周边结构地图——把中间这段提示词长什么样直接拍下来,不用再猜
    const structMap = (() => {
        const lo = Math.max(0, k - 3), hi = Math.min(now.length - 1, k + 8);
        const one = (m) => `${m.i + 1}${m.role[0]}${m.text.length}:${snippet(m.text, 0).slice(0, 8)}`;
        const out = [];
        for (let x = lo; x <= hi; x++) out.push(one(now[x]));
        return out.join('｜');
    })();
    CHECK.dbg = {
        at: k < now.length ? k + 1 : null,
        n: now.length,
        atN: kN < now.length ? kN + 1 : null,
        pctN,
        itemNow: dbgItem(now, k),
        itemPrev: dbgItem(prev, k),
        headNow: k < now.length ? snippet(now[k].text, 0).slice(0, 50) : '',
        headPrev: k < prev.length ? snippet(prev[k]?.text || '', 0).slice(0, 50) : '',
        headNowLong: k < now.length ? String(now[k].text || '').slice(0, 150).replace(/\s+/g, ' ') : '',
        headPrevLong: k < prev.length ? String(prev[k]?.text || '').slice(0, 150).replace(/\s+/g, ' ') : '',
        itemNowN: dbgItem(now, kN),
        itemPrevN: dbgItem(prev, kN),
        headNowN: kN < now.length ? String(now[kN].text || '').slice(0, 100).replace(/\s+/g, ' ') : '',
        headPrevN: kN < prev.length ? String(prev[kN]?.text || '').slice(0, 100).replace(/\s+/g, ' ') : '',
        structMap,
        // 1.7.16:贴楼槽位换位检测——深度0的注入槽(时间锚点/状态栏/口袋手机/简报)顺序轮次间会翻转,
        // 一翻转前缀从那里就断了。1.7.17:按「距结尾的距离」记位置——对话尾部每轮新增消息会
        // 推着绝对序号整体后移,按绝对序号报「换位」是误报(简报块永远在最后,序号却在涨)。
        slotMoves: (() => {
            const heads = [['时间锚点', '【时间锚点要求'], ['状态栏', '【状态栏开始】'], ['简报块', BRIEF_HEAD]];
            const ppKey = Object.keys(extension_prompts).find(k => /^pocket_phone_v1_memory_pp_.*_contact$/.test(k));
            const ppHead = ppKey ? String(extension_prompts[ppKey]?.value || '').slice(0, 40) : '';
            if (ppHead.length >= 8) heads.push(['口袋手机', ppHead]);
            const posOf = (list) => {
                const pos = {};
                list.forEach((m, i) => {
                    const t = String(m.text || '');
                    for (const [name, head] of heads) {
                        if (head && head.length >= 8 && t.startsWith(head)) pos[name] = (pos[name] || []).concat(list.length - i - 1);
                    }
                });
                return pos;
            };
            const a = posOf(now), b = posOf(prev);
            const moves = [];
            for (const name of Object.keys(a)) {
                const pa = a[name].join('+'), pb = (b[name] || []).join('+');
                if (pb && pa !== pb) moves.push(`${name} 距尾${pb}→${pa}`);
            }
            for (const name of Object.keys(b)) if (!a[name]) moves.push(`${name} 本轮没认出(上轮距尾${b[name].join('+')})`);
            return moves.length ? moves.join('｜') : '无换位';
        })(),
        hidden: hidden.length ? `剔除隐藏楼${hidden.length}条：raw第${hidden.map(h => h.i + 1).join(',')}条` : '无隐藏楼',
        stateSlot: (() => { const p = extension_prompts['baibai_book_memory_state']; return p ? `位置${p.position}/深度${p.depth}/字数${String(p.value || '').length}` : '槽不存在'; })(),
        timeTagSlot: (() => { const p = extension_prompts['baibai_book_time_tag']; const v = String(p?.value || ''); return p ? `位置${p.position}/深度${p.depth}/字数${v.length}${v ? `/开头「${v.slice(0, 24).replace(/\s+/g, ' ')}」` : '/空'}` : '槽不存在'; })(),
        histLen: String(extension_prompts[BAIBAI_HISTORY]?.value || '').length,
        recallLen: String(extension_prompts['baibai_book_vector_recall']?.value || '').length,
        stateIdx: (() => {
            const head = String(extension_prompts['baibai_book_memory_state']?.value || '').slice(0, 60);
            if (head.length < 8) return '无状态文本';
            const out = [];
            raw.forEach((m) => { if (m.text.includes(head)) out.push(`raw第${m.i + 1}条(role=${m.role},is_system=${m.isSys ? 1 : 0},${m.extra?.bbs_hidden ? 'bbs隐藏' : (m.extra?.type || '无type')},开头「${snippet(m.text, 0).slice(0, 25)}」)`); });
            return out.length ? out.join('｜') : '任何条目里都没有';
        })(),
        uiTags: (() => {
            const out = [];
            raw.forEach((m) => { if (m.text.includes('<user_input>')) out.push(`raw第${m.i + 1}条(role=${m.role},is_system=${m.isSys ? 1 : 0})`); });
            return out.length ? out.join('｜') : '无';
        })(),
        firstLast: (() => {
            const f = now.slice(0, 3).map(m => `${m.role}:${snippet(m.text, 0).slice(0, 16)}`).join('｜');
            const l = now.slice(-3).map(m => `${m.role}:${snippet(m.text, 0).slice(0, 16)}`).join('｜');
            return `头「${f}」尾「${l}」`;
        })(),
        sysIdx: (() => { const out = []; now.forEach((m, i) => { if (m.role === 'system') out.push(i + 1); }); return out.slice(0, 25).join(',') || '无'; })(),
        briefPos: (() => {
            const out = [];
            now.forEach((m, i) => { const t = String(m.text || ''); if (t.startsWith(BRIEF_HEAD)) out.push(`第${i + 1}条role=${m.role}开头「${t.slice(0, 20)}」`); });
            return out.length ? out.join('｜') : '提示词里没有简报块';
        })(),
        preSlots: STAT.preSlots || '无',
    };
    if (k < now.length) {
        CHECK.hitId = null; CHECK.extHit = null;
        const who = whoIsAt(now[k].text, pos) || (k < prev.length ? whoIsAt(prev[k].text, pos) : '');
        CHECK.lastWho = who;
        if (CHECK.hitId && tail > 3 && markVolatile(CHECK.hitId, '体检发现它在变')) where = '（已记下，下一轮起挪到末尾）';
        if (CHECK.extHit && tail > 3 && settings().extToEnd) {
            const alreadyMoved = (extVolatileSet() || []).includes(CHECK.extHit);
            if (CHECK.extHit === BAIBAI_HISTORY && !settings().baibaiHistory) {
                where = '（柏宝书历史摘要每轮在变，会打碎它后面整段缓存；它必须待在顶部，建议把「保留最近AI消息数」调到≥整局楼层，或在本插件勾选「柏宝书历史摘要也挪到末尾」）';
            } else if (markExtVolatile(CHECK.extHit, '体检发现它在变')) {
                where = '（已记下，下一轮起挪到末尾）';
            } else if (alreadyMoved) {
                where = '（上一轮已挪到末尾，但本轮被柏宝书写回了原位；它每次刷新注入都会重置深度，本插件下轮会再挪）';
            }
        }
        where = `从第 ${k + 1} 条（共 ${now.length} 条）开始变` + (who ? `，是 ${who}` : '') + `：「${snippet(now[k].text, pos)}」` + where;
    }
    const ok = pct >= 70 || tail <= 3;   // 只在最后两三条变 = 正常的新对话
    let lead = 0;
    while (lead < now.length && now[lead].role === 'system') lead++;
    CHECK.history.push({ pct, at: k < now.length ? k + 1 : null, n: now.length, lead, who: k < now.length ? (CHECK.lastWho || '') : '', ok });
    if (CHECK.history.length > 10) CHECK.history.shift();
    const dx = diagnose();
    if (dx) where += `\n诊断：${dx}`;
    showCheckup(`本轮前缀不变 ${pct}%` + (where ? `｜${where}` : ''), ok);
    if (!ok && s.checkupToast && typeof toastr !== 'undefined') {
        toastr.warning(`前面只有 ${pct}% 没变，缓存大半作废。\n${where}`, '缓存体检', { timeOut: 8000 });
    }
    if (s.log) console.log('[Cache Friendly] checkup', pct, where);
}

// ── 诊断：从最近几轮的"在哪儿变"认出常见病因（1.6.0）──────────────────────
// 1) 每轮都在"离结尾固定第 N 条"变 → 记忆/摘要插件每轮隐藏一层旧楼层
// 2) 总条数不涨、从聊天第一条就变 → 上下文满了，酒馆每轮砍最老的消息
// 3) 从第 1 条（最顶上）就变 → 有东西把会变的内容塞在了最前面
function diagnose() {
    const h = CHECK.history.filter(x => !x.ok && x.at);
    const last = CHECK.history[CHECK.history.length - 1];
    if (!last || last.ok || !last.at) return '';
    if (last.who) return '';   // 已经认出是哪条了，不用猜
    if (last.at === 1) return '从最顶上第 1 条就在变：有插件或预设把会变的内容放在了所有东西最前面（状态表、总结、骰子、时间之类）。找到它，改成插在聊天末尾 / 深度 0。';
    const r = h.slice(-3);
    if (r.length >= 3) {
        const tails = r.map(x => x.n - x.at);
        const grow = r[r.length - 1].n - r[0].n;
        if (Math.max(...tails) - Math.min(...tails) <= 2 && grow >= 2) {
            // 1.7.13:断点稳定在离结尾不远时,先看它是不是落在「尾部注入区」——
            // 最新楼+回显/越狱锁+简报块等每轮必变的内容本来就是尾部的正常成员,
            // 别急着怪隐藏楼。判断依据:断点之后有贴楼注入(system且is_system=0)或简报块。
            const arr = CHECK.prev || [];
            const seg = arr.slice(Math.max(0, (last.at || 1) - 1));
            const isTailZone = seg.some(m => (m.role === 'system' && !m.isSys)) || seg.some(m => String(m.text || '').startsWith(BRIEF_HEAD));
            if (isTailZone)
                return '断点稳定落在尾部注入区（最新楼＋回显/越狱锁＋简报块等每轮必变的内容），属正常：前缀稳定就是缓存健康。想再压缩就看尾部还有没有每轮不变的静态大块（customDepthWI / 时间锚点提示词之类），把它挪去「角色定义前」并入前缀。';
            return `每轮都在离结尾约 ${tails[tails.length - 1]} 条的地方变：多半是记忆 / 摘要插件在每轮自动隐藏旧楼层。这个修不了，建议把它设成"攒够一批再隐藏"。`;
        }
        if (Math.abs(grow) <= 1 && r.every(x => x.at <= x.lead + 2))
            return '聊天条数不再增加、每轮从聊天记录开头就变：上下文满了，酒馆每轮在砍最老的消息。把上下文长度（Context Size）调大就好。';
    }
    return '';
}

// ── 测试报告 ─────────────────────────────────────────────────────
// 一键生成一段纯文字，测试的人贴到群里就行。不含接口地址、钥匙、聊天内容；
// 模型名前面 [xxx] 这种通道前缀也去掉。
async function buildReport() {
    const s = settings();
    const ctx = SillyTavern.getContext();
    const oai = ctx.chatCompletionSettings || {};
    let ver = '?', st = '?';
    try { ver = (await (await fetch(new URL('./manifest.json', import.meta.url))).json()).version; } catch { /* 拿不到就算了 */ }
    try { st = (await (await fetch('/version')).json()).pkgVersion || '?'; } catch { /* 同上 */ }
    const src = oai.chat_completion_source || '?';
    const rawModel = String((src === 'custom' ? oai.custom_model : oai[`${src}_model`]) || oai.openai_model || '?');
    const model = rawModel.replace(/^\s*\[[^\]]*\]\s*/, '');
    const on = (b) => (b ? '开' : '关');
    const vol = (volatileSet() || []).map(id => ENTRY.get(id)?.name || id);
    const lines = [
        '【Cache Friendly 测试报告】',
        `插件 ${ver} ｜ 酒馆 ${st}`,
        `接口来源：${src} ｜ 模型：${model}`,
        `开关：挪世界书 ${on(s.enabled)}｜带变量一律挪 ${on(s.strictMacro)}｜深度条目收尾 ${on(s.depthToEnd)}｜向量召回 ${on(s.vectorsToEnd)}｜插件注入 ${on(s.extToEnd)}｜自动Claude缓存 ${on(s.claudeCache)}｜1小时 ${on(s.cache1h)}｜柏宝书历史摘要挪尾 ${on(s.baibaiHistory)}｜贴楼静态槽挪前 ${on(s.stableSlotsFront)}｜保活续命 ${on(s.keepAlive)}`,
        `最近一轮：挪了 ${STAT.moved} 条世界书，收尾 ${STAT.flattened} 条深度条目，向量召回 ${STAT.vectors ? '已挪' : '无/未挪'}，插件注入挪了 ${STAT.ext} 条，简报块挪尾 ${STAT.briefMoved} 条，最终提示词重排 ${STAT.briefTail} 条，贴楼静态槽挪前 ${STAT.stableFront} 条${STAT.stableFrontList.length ? `(${STAT.stableFrontList.map(k => k.replace('baibai_book_', 'bbs_')).join('、')})` : ''}`,
        `拦截器时注入槽：${STAT.preSlots || '无'}`,
        `拦截器轨迹（本次会话）：${STAT.trace.length ? STAT.trace.join('｜') : '无'}`,
        `事件自检：模块启动=${STAT.bootAt}｜就绪=${STAT.readyAt || '未'}｜世界书加载事件 ${STAT.wiEvents} 次｜世界书激活 ${STAT.actEvents} 次｜提示词事件 ${STAT.promptEvents} 次（dryRun ${STAT.dryEvents}｜副API ${STAT.subEvents}｜有效 ${STAT.promptEvents - STAT.dryEvents - STAT.subEvents}）｜有效事件长度：${STAT.lenTrace.join(',')}｜拦截器函数 ${typeof globalThis.cacheFriendly_interceptor === 'function' ? '在' : '丢'}｜拦截器调用 ${STAT.runs} 次｜缓存体检开关 ${on(settings().checkup)}`,
        `检测到在变、已挪走的插件注入：${(extVolatileSet() || []).join('、') || '无'}`,
        `柏宝书特判：历史摘要 ${s.baibaiHistory ? '变了就挪尾' : '保留顶部'}｜状态快照 / 向量召回 变了就挪尾｜历史摘要本轮在变：${BAIBAI_STAT.historyChanging ? '是' : '无/未检测'}`,
        `本聊天里检测到在变、已挪走的常驻条目：${vol.length ? vol.join('、') : '无'}`,
        `建议挪到聊天前的大世界书（内容几轮不变却贴楼、每轮白付全价）：${staticWIHint()}`,
        `上游校验：探针${UP.hooked ? (globalThis.fetch === UP.ref ? '在' : '被别的插件换掉了(下次检查会抢回)') : '未装上' + (UP.wrapErr ? `(${UP.wrapErr})` : '')}${UP.replaced ? `｜被换掉过${UP.replaced}次,最近${UP.lastReplacedAt}` : ''}｜捕获请求 ${UP.calls} 次｜主机 ${UP.hosts.map(maskHost).join(',') || '无'}${upHostNote(oai.custom_url)}｜最近路径 ${UP.lastPath || '无'}｜POST请求 ${UP.seenPosts.map(x => maskHost(x.split('/')[0]) + '/' + maskPath(x.split('/').slice(1).join('/'), true)).join(' ') || '无'}｜判定：${upJudge()}`,
        `保活续命：${s.keepAlive ? `开｜已发 ${KA.count} 次｜上次 ${KA.lastAt ? new Date(KA.lastAt).toTimeString().slice(0, 8) : '-'}｜上次读 ${KA.lastRead ?? '-'}${KA.miss ? `(空手${KA.miss}/3次自关)` : ''}${KA.unknown ? `(无用量${KA.unknown}/6次自关)` : ''}${KA.count === 0 ? `｜上次检查:${KA.lastSkip || '尚未检查'}` : ''}${KA.skipNote ? `｜${KA.skipNote}` : ''}｜每3分钟一次,1小时无消息自动关` : `关${(KA.miss || KA.unknown) ? `(空手${KA.miss}次/无用量${KA.unknown}次)` : ''}`}${KA.count > 0 ? `｜请求字段:${KA.lastKeys}${KA.lastBodyKeys ? `｜include_body键:${KA.lastBodyKeys}` : ''}` : ''}${KA.lastDetail ? `｜上次保活异常:${KA.lastDetail}` : ''}${KA.probeResult ? `｜显式缓存探测:${KA.probeResult}` : ''}`,
        `捕获明细：${UP.hist.length ? UP.hist.map(r => `${r.t} ${r.tag} ${r.n}条 前缀${r.pct === null ? '-' : r.pct + '%'} 距上轮${fmtGap(r.gap)} 读${r.read ?? '-'} 写${r.write ?? '-'}${r.usageSeen === '无' ? ' 无用量' : ''}${r.ty ? ` ty=${r.ty}` : ''}${r.mdl ? ` 请求模型:${r.mdl}` : ''}${r.meta && r.meta !== '同' ? ` 字段${r.meta}` : ''}${r.model ? ` 响应:${r.model}` : ''}${r.id3 ? ` ${r.id3}` : ''}${r.path ? ` ${r.path}` : ''}`).join('｜') : '无'}`,
        `最近 ${CHECK.history.length} 轮体检（前缀不变%）：`,
        ...CHECK.history.map((h, i) => `  ${i + 1}. ${h.pct}%` + (h.at ? `，从第 ${h.at}/${h.n} 条开始变` : '') + (h.who ? `（${h.who}）` : '') + (h.ok ? '' : ' ⚠')),
        ...(CHECK.dbg && CHECK.dbg.at ? [
            `体检细节：state槽=${CHECK.dbg.stateSlot}｜time_tag槽=${CHECK.dbg.timeTagSlot}｜state文本在 ${CHECK.dbg.stateIdx}｜历史摘要字数=${CHECK.dbg.histLen}｜召回字数=${CHECK.dbg.recallLen}｜<user_input>标记：${CHECK.dbg.uiTags}`,
            `去包裹归一化：前缀 ${CHECK.dbg.pctN}%` + (CHECK.dbg.atN ? `，从第 ${CHECK.dbg.atN} 条开始变` : ''),
            `归一化断点现场：${CHECK.dbg.itemNowN}｜${CHECK.dbg.itemPrevN}｜本轮开头「${CHECK.dbg.headNowN}」｜上轮开头「${CHECK.dbg.headPrevN}」`,
            `变化点现场：${CHECK.dbg.itemNow}｜${CHECK.dbg.itemPrev}｜本轮开头「${CHECK.dbg.headNow}」｜上轮开头「${CHECK.dbg.headPrev}」`,
            `变化点长开头：本轮「${CHECK.dbg.headNowLong}」｜上轮「${CHECK.dbg.headPrevLong}」`,
            `断点结构地图：${CHECK.dbg.structMap}`,
            `贴楼槽位换位：${CHECK.dbg.slotMoves}`,
            `提示词头尾：${CHECK.dbg.firstLast}`,
            `system消息位置：第 ${CHECK.dbg.sysIdx} 条`,
            `简报块最终位置：${CHECK.dbg.briefPos}`,
            `隐藏楼：${CHECK.dbg.hidden}`,
        ] : []),
        ...(diagnose() ? [`诊断：${diagnose()}`] : []),
        '（请再附一张用量记录截图：缓存读取 / 写入，记得打码钥匙）',
    ];
    if (!CHECK.history.length) lines.splice(8, 0, '  还没有数据：先聊两三轮再生成');
    return lines.join('\n');
}

async function copyReport() {
    const text = await buildReport();
    const box = document.getElementById('cf_report_box');
    if (box) { box.value = text; box.style.display = 'block'; }
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
        try { box?.select(); ok = document.execCommand('copy'); } catch { /* 手动复制 */ }
    }
    if (typeof toastr !== 'undefined') toastr[ok ? 'success' : 'info'](ok ? '已复制，贴到群里就行' : '复制不了，请在下面的框里长按全选复制', '测试报告');
}

function showCheckup(text, ok) {
    const el = document.getElementById('cf_checkup_text');
    if (!el) return;
    el.textContent = text;
    el.style.color = ok === false ? 'var(--warning, #e0a040)' : '';
}

// ── 自动给 Claude 打缓存标记（自定义 / OpenAI 兼容接口） ─────────────────
// 原版酒馆只在"Claude"接口来源、并且改了 config.yaml 时才打缓存标记。
// 走"自定义（OpenAI 兼容）"连 Claude 模型时，消息会原样发给接口，
// 所以插件在发出去之前自己打：system 段末尾一个，最后一条用户消息、再往前第二条用户消息各一个
// （缓存跟着对话往前滚：这一轮命中上一轮写下的位置）。接口把 cache_control 传下去就能命中。
function markCache(message, ttl) {
    if (!message) return false;
    if (typeof message.content === 'string') {
        if (!message.content) return false;
        message.content = [{ type: 'text', text: message.content }];
    }
    if (!Array.isArray(message.content) || !message.content.length) return false;
    const last = message.content[message.content.length - 1];
    last.cache_control = ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
    return true;
}

// ── 副API请求识别（1.7.8）────────────────────────────────────
// 柏宝书借酒馆预设/主API发摘要、向量重写等副请求:同一聊天、同 chatId,
// 开头带同一预设(破限),但任务正文不经 USER_INPUT 正则与宏管线(client.ts:913)。
// 这些请求也会触发 CHAT_COMPLETION_PROMPT_READY,混进体检会把主提示词比错。
// 特征:预设模式带 [BBS_REQ:/[BBS_WI: 标记;摘要正文带【用户·/【角色·;重写请求末尾用户消息以「记住你的任务」开头。
function isSubApiChat(chat) {
    for (const m of chat) {
        const t = msgText(m) || '';
        if (t.includes('[BBS_REQ:') || t.includes('[BBS_WI:')) return true;
        if (t.includes('【用户·') || t.includes('【角色·')) return true;
    }
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i].role === 'user') return (msgText(chat[i]) || '').indexOf('记住你的任务') === 0;
    }
    return false;
}

function onPromptReady(data) {
    const s = settings();
    STAT.promptEvents++;
    if (!data || data.dryRun) { STAT.dryEvents++; return; }
    if (!Array.isArray(data.chat)) return;
    // 1.7.9:记录每个有效事件的提示词长度,一眼看出事件是主提示词还是别的东西
    STAT.lenTrace.push(data.chat.length);
    if (STAT.lenTrace.length > 12) STAT.lenTrace.shift();
    // 副API请求:不重排(会把简报挪到 CoT 锁后面、干扰柏宝书)、不体检(避免主/副交叉比较)
    if (isSubApiChat(data.chat)) { STAT.subEvents++; return; }
    // 1.7.5:柏宝书状态快照是 IN_CHAT 深度 1/2 的槽,1.20.1 的注入管线不把它放聊天末尾,
    // 改槽深度拦不住(它每轮 refreshInjection 还会写回)。这里在最终提示词数组上原地重排:
    // 把以「记忆系统私密简报」开头的消息从原位 splice 到数组末尾。
    STAT.briefTail = moveBriefToEnd(data.chat);
    if (STAT.briefTail && s.log) console.log(`[Cache Friendly] 重排:${STAT.briefTail} 条简报块挪到提示词末尾`);
    try { runCheckup(data.chat); } catch (e) { console.warn('[Cache Friendly] checkup failed', e); }
    if (!s.claudeCache) return;
    const ctx = SillyTavern.getContext();
    const oai = ctx.chatCompletionSettings || {};
    if (oai.chat_completion_source !== 'custom') return;            // Claude 原生接口归 config.yaml 管
    const model = String(oai.custom_model || '');
    if (!/claude/i.test(model)) return;
    const chat = data.chat;
    const ttl = s.cache1h ? '1h' : '5m';
    let marks = 0;

    // 1) 开头那一串 system（角色卡、设定、常驻世界书）的最后一条
    let i = 0;
    while (i < chat.length && chat[i].role === 'system') i++;
    if (i > 0 && markCache(chat[i - 1], ttl)) marks++;

    // 2) 最后一条用户消息 + 往前第二条用户消息（滚动缓存）
    const userIdx = [];
    for (let k = chat.length - 1; k >= 0 && userIdx.length < 2; k--) {
        if (chat[k].role === 'user' && k >= i) userIdx.push(k);
        else if (chat[k].role === 'user') break;
    }
    for (const k of userIdx) if (markCache(chat[k], ttl)) marks++;
    // 最多 3 个标记 + 服务端可能有的 1 个，不超 Claude 的 4 个上限

    if (s.log) console.log(`[Cache Friendly] added ${marks} cache_control markers for ${model}`);
}

function addSettingsUi() {
    const s = settings();
    const html = `
    <div class="cache-friendly-settings">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>Cache Friendly · 缓存友好</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <label class="checkbox_label"><input id="cf_enabled" type="checkbox"> 会变的世界书条目挪到聊天末尾</label>
          <small>绿灯条目一律挪到深度 0。带 {{getvar}} / &lt;% %&gt; 的常驻条目先留在原位，检测到前后两轮内容真的变了才挪。条目标题写 [cf:end] 强制挪、[cf:keep] 强制不挪。</small>
          <label class="checkbox_label"><input id="cf_strict" type="checkbox"> 带变量的条目一律挪（旧版做法）</label>
          <small>不等检测，带变量/模板的条目直接挪到末尾。缓存更稳，但一整局都不变的条目也会被挪走。</small>
          <label class="checkbox_label"><input id="cf_depth" type="checkbox"> 按深度插入的世界书也收到末尾</label>
          <small>@深度 N 的条目改成深度 0，不再插在聊天中间。</small>
          <label class="checkbox_label"><input id="cf_vec" type="checkbox"> 向量召回挪到聊天末尾</label>
          <small>聊天记录向量化、资料库每轮捞出来的片段不一样，挪到最后就不打碎前面的缓存。</small>
          <label class="checkbox_label"><input id="cf_ext" type="checkbox"> 其他插件的注入：变了就挪到末尾</label>
          <small>数据库 / 表格、总结、小白X、/inject 等插件塞进来的内容，检测到前后两轮真的变了，就从下一轮起挪到聊天末尾。不变的不动。</small>
          <label class="checkbox_label"><input id="cf_baibai_history" type="checkbox"> 柏宝书历史摘要：变了也挪到末尾</label>
          <small>柏宝书的记忆系统每轮把新增摘要塞在聊天顶部（D9999），它一变，后面整段聊天记录的缓存全部作废。挪到末尾能保住前缀缓存，代价只是旧剧情摘要排在最新对话之后（内容不变，仅语序变化）。柏宝书的状态快照、向量召回始终会挪。</small>
          <label class="checkbox_label"><input id="cf_stable_front" type="checkbox"> 贴楼静态槽挪前：连续2轮不变的深度0注入槽挪进主提示词</label>
          <small>酒馆把深度0的多条注入槽拼成一条尾消息（状态快照+时间锚点+口袋手机+新状态栏规则≈1.4万字），只有状态快照每轮在变，其余内容稳定却陪它每轮全价重付。开启后：连续2轮内容不变的贴楼槽（≥500字）自动挪进主提示词并入缓存前缀，每轮在变的状态快照留在末尾。前缀预计从71%提到约89%。柏宝书每轮会重置槽位，本插件每轮重新挪。</small>
          <label class="checkbox_label"><input id="cf_keepalive" type="checkbox"> 保活续命：每3分钟重发稳定前缀，让上游缓存不过期</label>
          <small>谷歌隐式缓存约4分钟就过期。开启后，插件每3分钟把上一轮主聊天的「稳定前缀」原样重发一次（非流式、max_tokens=16），把上游缓存续上；你1小时内没发消息就自动关闭，防人走了还在烧钱。只对主聊天接口生效，不碰副API/摘要；生成中不会发，不会撞请求。保活请求会出现在用量记录里（输入≈前缀token数）：命中时单次约¥0.01~0.02，通道不给缓存时≈前缀全价（¥0.1+）；连续3次「缓存读=0」或6次读不到用量会自动关闭。</small>
          <hr>
          <div style="margin:6px 0;">
            <div class="menu_button" id="cf_probe_btn" style="width:fit-content;">🔍 探测显式缓存(cachedContent)</div>
            <small style="display:block;margin:2px 0;">点一下直接打上游的 cachedContents 端点，验证中转商是不是真支持显式缓存。域名留空会试着从捕获的请求里猜；被 CORS 拦时会提示改用酒馆终端跑。</small>
            <input id="cf_probe_host" class="text_pole" placeholder="上游API域名(留空自动猜)" style="width:58%;">
            <input id="cf_probe_key" class="text_pole" type="password" placeholder="API key(可选,填了能真正创建验证)" style="width:40%;">
            <div id="cf_probe_result" style="font-size:0.85em;margin:4px 0;word-break:break-all;">还没探测</div>
          </div>
          <hr>
          <label class="checkbox_label"><input id="cf_claude" type="checkbox"> 自定义接口用 Claude 时自动开缓存</label>
          <small>"自定义（OpenAI 兼容）"连 Claude 模型时，自动打缓存标记（system + 聊天记录滚动缓存）。接口要认这个标记才生效；用"Claude"接口的请改 config.yaml。</small>
          <label class="checkbox_label"><input id="cf_1h" type="checkbox"> 用 1 小时缓存</label>
          <small>写入贵一倍，适合聊得慢、经常隔十几分钟才回一句。</small>
          <hr>
          <label class="checkbox_label"><input id="cf_check" type="checkbox"> 缓存体检</label>
          <small>每轮比一比：前面有多少跟上一轮一模一样（这部分才能吃到缓存）。</small>
          <div id="cf_checkup_text" style="font-size:0.9em;margin:4px 0 6px;word-break:break-all;">还没发过消息</div>
          <label class="checkbox_label"><input id="cf_check_toast" type="checkbox"> 掉到 70% 以下时弹提示，告诉我是哪儿变了</label>
          <div id="cf_report" class="menu_button" style="margin:6px 0;width:fit-content;">📋 复制测试报告</div>
          <textarea id="cf_report_box" class="text_pole" rows="8" readonly style="display:none;font-size:0.85em;"></textarea>
          <label class="checkbox_label"><input id="cf_log" type="checkbox"> 在浏览器控制台打印挪了几条</label>
        </div>
      </div>
    </div>`;
    $('#extensions_settings2').append(html);
    // 12 个开关都是同一套「读当前值 → 勾了存回设置」,统一绑定
    const bindCheck = (id, key) => { $(`#${id}`).prop('checked', s[key]).on('input', function () { settings()[key] = !!$(this).prop('checked'); saveSettingsDebounced(); }); };
    [['cf_enabled', 'enabled'], ['cf_strict', 'strictMacro'], ['cf_depth', 'depthToEnd'], ['cf_vec', 'vectorsToEnd'], ['cf_ext', 'extToEnd'], ['cf_stable_front', 'stableSlotsFront'], ['cf_baibai_history', 'baibaiHistory'], ['cf_claude', 'claudeCache'], ['cf_1h', 'cache1h'], ['cf_check', 'checkup'], ['cf_check_toast', 'checkupToast'], ['cf_log', 'log']].forEach(([id, key]) => bindCheck(id, key));
    // 1.7.24:重新打开保活时清零失败计数,别让上一次会话攒的「无用量6次」一开就再自关
    $('#cf_keepalive').prop('checked', s.keepAlive).on('input', function () {
        const on = !!$(this).prop('checked');
        settings().keepAlive = on;
        saveSettingsDebounced();
        if (on) { KA.miss = 0; KA.unknown = 0; KA.lastDetail = ''; KA.lastRead = null; }
    });
    $('#cf_report').on('click', copyReport);
    // 1.7.34:显式缓存探测按钮——打上游 cachedContents 端点,验证中转商是不是真支持(手机酒馆不用敲命令)
    $('#cf_probe_btn').on('click', probeExplicitCache);
}

// ── 1.7.34:显式缓存(cachedContent)探测 ─────────────────────────
// 客服称"支持约1小时缓存",但蓝莓软糖实测隐式TTL只有5分钟左右。谷歌原生显式缓存
// 通过 cachedContents 端点创建持久条目(默认TTL 1小时,读取刷新),跨请求存活——
// 这才是 regenerate 场景的解法。本按钮直接探测该端点是否存在:404=没实现;401/403=端点
// 存在(没带key);201=真支持。key 只在本机浏览器内存里,不上报不落盘。
async function probeExplicitCache() {
    const set = (t) => { KA.probeResult = t; const el = document.getElementById('cf_probe_result'); if (el) el.textContent = t; };
    set('探测中…');
    const hostIn = String(document.getElementById('cf_probe_host')?.value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const keyIn = String(document.getElementById('cf_probe_key')?.value || '').trim();
    const hosts = hostIn ? [hostIn] : [];
    try {
        (UP.hosts || []).forEach((h) => {
            if (h && !hosts.includes(h) && /^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?$/i.test(h) && !/^(127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.|localhost)/.test(h)) hosts.push(h);
        });
    } catch { /* 猜不到就算了 */ }
    const host = hosts.find(Boolean);
    if (!host) { set('没找到上游域名——把 API 域名填进域名框再点一次'); return; }
    const model = String(UP.lastMain?.data?.model || 'gemini-4-argon');
    const auths = keyIn ? [{ 'Authorization': 'Bearer ' + keyIn }, { 'x-goog-api-key': keyIn }] : [{}];
    const paths = ['/v1beta/cachedContents', '/v1/cachedContents', '/cachedContents'];
    const seen404 = []; const seen401 = []; let netErr = '';
    for (const p of paths) {
        for (const a of auths) {
            for (const m of [model, 'models/' + model]) {
                let r;
                try {
                    const res = await globalThis.fetch(`https://${host}${p}`, {
                        method: 'POST',
                        headers: Object.assign({ 'Content-Type': 'application/json' }, a),
                        body: JSON.stringify({ model: m, contents: [{ role: 'user', parts: [{ text: 'cache probe' }] }], ttl: '3600s' }),
                    });
                    r = { status: res.status, body: String(await res.text()).slice(0, 400) };
                } catch (e) { r = { status: 0, body: String(e) }; }
                if (r.status === 200 || r.status === 201) {
                    let name = ''; try { name = JSON.parse(r.body).name || ''; } catch { /* */ }
                    set(`✓ 支持显式缓存!${name ? ' 缓存名:' + name : ''} (${host}${p} model=${m}) ｜ 把整段结果发给老师`);
                    if (typeof toastr !== 'undefined') toastr.success('显式缓存探测:支持' + (name ? ':' + name : ''), '缓存友好');
                    return;
                }
                if (r.status === 401 || r.status === 403) seen401.push(`${host}${p}`);
                else if (r.status === 404) seen404.push(`${host}${p}`);
                else if (r.status === 0) netErr = r.body;
            }
        }
    }
    if (seen401.length && !seen404.length) set(`端点存在但都要求鉴权(HTTP 401/403)(${host})——把 API key 填进key框再点一次,就能真正创建验证`);
    else if (netErr && /Failed to fetch|NetworkError|CORS|load failed/i.test(netErr)) set(`探测被 CORS 拦截(浏览器不让页面跨域)——改用酒馆终端跑:curl -L "https://aka.doubaocdn.com/s/fR1WZpmJsM" -o cache-test.js 然后 node cache-test.js ${host} <KEY> ${model} probe`);
    else if (netErr) set(`网络失败:${netErr.slice(0, 120)}`);
    else set(`不支持:${host} 的 cachedContents 路径全部 404 → 该站没实现显式缓存,客服说的"一小时"不是显式缓存`);
}
}

jQuery(() => {
    settings();
    addSettingsUi();
    STAT.readyAt = new Date().toLocaleTimeString();
    hookUpstreamProbe();
    eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, onEntriesLoaded);
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, onPromptReady);
    eventSource.on(event_types.WORLD_INFO_ACTIVATED, onWorldInfoActivated);
    eventSource.on(event_types.CHAT_CHANGED, () => { LAST.clear(); EXT_LAST.clear(); WI_SIG.clear(); WI_STATIC.clear(); UP.lastMain = null; UP.lastStableCount = 0; });
});
