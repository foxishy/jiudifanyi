/**
 * 就地翻译 —— SillyTavern 扩展（纯前端，无依赖，不改动宿主文件）
 *
 * 纯前端：不改动 SillyTavern 任何文件，不需要服务端插件，不需要改 config.yaml。
 * 三种翻译通道：
 *   free   免密钥公共端点（B站 Index-Translate，浏览器直连；失败降级 MyMemory）
 *   st     SillyTavern 生成端点（/api/backends/chat-completions/generate，服务端代理，无跨域）
 *   custom 自定义 OpenAI 兼容端点（同样经 ST 服务端转发，可填 URL/密钥/模型）
 *
 * 展示样式：inline 就地嵌入（默认） / interleave 逐段对照 / split 全文对照
 * 另有术语库（占位符保护专有名词）。
 *
 * 独立实现，Apache-2.0。做法学习自 FluentRead（https://github.com/FluentRead/FluentRead,
 * GPL-3.0-only）的公开设计：免密钥翻译池、分段并发、失败换线、术语占位符保护 —— 未复制其源码。
 */
(function () {
    'use strict';

    const MODULE = 'tipsy_translate';
    const TAG = '[jiudifanyi]';
    const LS_KEY = 'tipsy_translate_settings_v1';
    const BILI = 'https://index-translate.bilibili.com/v1/chat/completions';
    const MYMEMORY = 'https://api.mymemory.translated.net/get';

    const DEFAULTS = {
        enabled: true,               // 总开关：关掉后扩展不介入界面与翻译
        provider: 'free',            // free | st | custom
        targetLang: 'zh-CN',
        layout: 'inline',            // inline | interleave | split
        reasoning: 'off',            // on | off
        custom: { url: '', key: '', model: '', source: 'openai' },
        glossaryEnabled: true,
        glossary: '',                // 兼容旧格式（每行 原文=译文）
        glossaryList: [],            // 结构化术语条目：[{from,to}]
        styleOpts: { size: '1em', color: '', bg: 100, bold: false, italic: false },
        batchSize: 4,
        concurrency: 3,
        showMesBtn: 'on',            // on | off —— 是否在每条消息上显示「译」按钮
        showBall: 'on',              // on | off —— 是否显示右下角的悬浮球
        autoScroll: 'on',            // on | off —— 滚动/新消息出现时自动翻译新进入视口的消息
        extraParams: '',             // JSON —— 用户自定义的额外请求参数（如锁死思考的写法）
    };

    let settings = null;
    const state = { busy: false, pageMode: false, observer: null, retry: 0 };

    /* ================= 基础 ================= */

    function ctx() {
        try { return (window.SillyTavern && window.SillyTavern.getContext) ? window.SillyTavern.getContext() : null; }
        catch { return null; }
    }

    function clone(o) { return JSON.parse(JSON.stringify(o)); }

    function loadSettings() {
        const c = ctx();
        let stored = null;
        if (c && c.extensionSettings) {
            stored = c.extensionSettings[MODULE] || null;   // 只读，不写入 —— 避免在未保存时污染 ST 设置
        } else {
            try { stored = JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch { stored = {}; }
        }
        const s = Object.assign(clone(DEFAULTS), stored || {});
        s.custom = Object.assign(clone(DEFAULTS.custom), (stored && stored.custom) || {});
        // 一次性迁移：旧默认协议 'custom' 在宿主侧只认宿主自己存的密钥，面板里填的会被忽略。
        // 只有在用户确实填了自己的端点密钥时才升级为等价的 'openai'（否则保留原样，交给宿主自己的密钥）。
        if (s.custom.source === 'custom' && s.custom.url && s.custom.key) {
            s.custom.source = 'openai';
            console.info(TAG, '已把自定义端点的协议从 custom 升级为 openai，使面板里的密钥生效');
        }
        settings = s;
        saveSettings();
        return s;
    }

    function saveSettings() {
        const c = ctx();
        if (c && c.extensionSettings) c.extensionSettings[MODULE] = settings;
        try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch { }
        try { c && c.saveSettingsDebounced && c.saveSettingsDebounced(); } catch { }
    }

    function headers() {
        const c = ctx();
        try {
            if (c && c.getRequestHeaders) return c.getRequestHeaders();
        } catch { }
        return { 'Content-Type': 'application/json' };
    }

    /* ================= 术语库（占位符保护） ================= */

    function parseGlossary(text) {
        const out = [];
        for (const raw of String(text || '').split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const m = line.split(/\s*(?:=>|=|→|,|\t)\s*/);
            if (m.length >= 2 && m[0] && m[1]) out.push({ from: m[0], to: m.slice(1).join(' ') });
        }
        return out;
    }

    /** 纯 ASCII 标记：中文括号/特殊符号会被模型改写，实测只有大写字母标记能原样保留。 */
    function token(i) {
        let s = '';
        i = i + 1;
        while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); }
        return 'ZZTERM' + s + 'ZZ';
    }

    function protect(texts, terms) {
        const tokenMap = new Map();
        let n = 0;
        const prepared = texts.map(text => {
            let t = String(text);
            for (const term of terms) {
                if (!term.from) continue;
                let idx, from = 0;
                while ((idx = t.indexOf(term.from, from)) !== -1) {
                    let tk = tokenMap.get(term.from);
                    if (!tk) { tk = token(n++); tokenMap.set(term.from, tk); tokenMap.set(tk, term.to); }
                    t = t.slice(0, idx) + tk + t.slice(idx + term.from.length);
                    from = idx + tk.length;
                }
            }
            return t;
        });
        return { texts: prepared, tokenMap };
    }

    /** 生效的术语：优先结构化条目，兼容旧的文本格式。 */
    function activeTerms() {
        const list = Array.isArray(settings.glossaryList) ? settings.glossaryList : [];
        const clean = list.filter(x => x && String(x.from || '').trim());
        if (clean.length) return clean.map(x => ({ from: String(x.from).trim(), to: String(x.to || '').trim() }));
        return parseGlossary(settings.glossary);
    }

    /** 外观设置 → CSS 变量，改完立即生效。 */
    function applyStyle() {
        const st = settings.styleOpts || {};
        const bg = Math.max(0, Math.min(100, st.bg == null ? 100 : Number(st.bg)));
        const r = document.documentElement.style;
        r.setProperty('--tt-size', st.size || '1em');
        r.setProperty('--tt-color', st.color || 'inherit');
        r.setProperty('--tt-bg-alpha', String(bg / 100 * 0.16));
        r.setProperty('--tt-border-alpha', String(bg / 100));
        r.setProperty('--tt-weight', st.bold ? '600' : 'inherit');
        r.setProperty('--tt-fontstyle', st.italic ? 'italic' : 'normal');
    }

    function restore(text, tokenMap) {
        let t = String(text || '');
        for (const [k, v] of tokenMap) if (k.startsWith('ZZTERM')) t = t.split(k).join(v);
        return t;
    }

    /* ================= 分批 + 并发 ================= */

    async function translateAll(texts, onBatch) {
        const BATCH = Math.max(1, Math.min(Number(settings.batchSize) || 8, 20));
        const CONC = Math.max(1, Math.min(Number(settings.concurrency) || 3, 6));
        const prep = protect(texts, settings.glossaryEnabled ? activeTerms() : []);
        const starts = [];
        for (let i = 0; i < texts.length; i += BATCH) starts.push(i);
        const outs = new Array(texts.length).fill('');
        let cursor = 0;
        const worker = async () => {
            while (cursor < starts.length) {
                const start = starts[cursor++];
                const slice = prep.texts.slice(start, start + BATCH);
                let got = [];
                try { got = await translateBatch(slice); } catch (e) { console.warn(TAG, '批次失败', e); got = []; }
                if (!Array.isArray(got)) got = [];

                // 数额不符 → 模型多半漏了行/多插了行，此时按序对齐会整体错位，
                // 所以整批改为一段一请求，宁可慢一点也要对得上。
                if (got.length !== slice.length) {
                    console.warn(TAG, '批次数额不符（期望 ' + slice.length + '，收到 ' + got.length + '），改为逐段重发');
                    const one2 = [];
                    for (let j = 0; j < slice.length; j++) {
                        try {
                            const r = await translateBatch([slice[j]]);
                            one2[j] = (Array.isArray(r) && r[0]) || '';
                        } catch (e) { console.warn(TAG, '单段重发失败', e); one2[j] = ''; }
                    }
                    got = one2;
                }

                const restored = got.map(t => restore(t || '', prep.tokenMap));
                restored.forEach((t, j) => { outs[start + j] = t; });

                // 兜底：还是空的，再单独试一次
                for (let j = 0; j < restored.length; j++) {
                    if (!restored[j] && slice[j]) {
                        try {
                            const r = await translateBatch([slice[j]]);
                            const t = restore((Array.isArray(r) && r[0]) || '', prep.tokenMap);
                            if (t) { outs[start + j] = t; restored[j] = t; }
                        } catch (e) { console.warn(TAG, '单段重试失败', e); }
                    }
                }

                state.lastDebug = { expected: slice.length, got: got.length, raw: (got || []).slice(0, 3) };
                if (onBatch) onBatch(start, restored);
            }
        };
        await Promise.all(Array.from({ length: Math.min(CONC, starts.length) }, worker));
        return outs;
    }

    function langName(code) {
        return ({ 'zh-CN': '简体中文', 'zh-TW': '繁体中文', en: 'English', ja: '日本語', ko: '한국어', ru: 'Русский', fr: 'Français', de: 'Deutsch', es: 'Español' })[code] || code;
    }

    function buildPrompt(texts) {
        const numbered = texts.map(t => '§§ ' + String(t).replace(/\r?\n/g, ' ⏎ ')).join('\n');
        return [
            `把下面每一行翻译成${langName(settings.targetLang)}。`,
            '要求：保持每行开头的 §§ 标记、行数与顺序完全不变；只翻译正文；不添加解释、编号或多余空行。',
            '',
            numbered,
        ].join('\n');
    }

    /**
     * 切分模型的返回。优先按 §§ 标记切分 —— 逐行对齐时，模型少写一行或多插一个空行
     * 都会让后面全部错位（表现为「一段译出、一段没译出」），按标记切才稳。
     */
    function parseLines(content) {
        const s = String(content || '');
        if (s.indexOf('§§') !== -1) {
            return s.split('§§').slice(1)
                .map(x => x.replace(/^[^\S\n]*[：:]?\s*/, '').replace(/⏎/g, '\n').replace(/\s+$/, ''));
        }
        return s.split(/\r?\n/)
            .map(l => l.replace(/^\s*\d+[.)、]\s*/, '').replace(/⏎/g, '\n').trim())
            .filter(Boolean);
    }

    /* ================= 三种通道 ================= */

    async function translateBatch(texts) {
        if (settings.provider === 'free') return viaFree(texts);
        return viaST(texts);
    }

    async function viaFree(texts) {
        const freeBody = {
            model: 'Index-Translate-35B-A3B',
            temperature: 0.2,
            chat_template_kwargs: { enable_thinking: false }, // 默认关思考
            messages: [{ role: 'user', content: buildPrompt(texts) }],
        };
        const fx = extraParams();
        if (fx) Object.assign(freeBody, fx); // 直连端点，直接合并
        const res = await fetch(BILI, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(freeBody),
        });
        if (!res.ok) throw new Error('免费端点 HTTP ' + res.status);
        const data = await res.json();
        const lines = parseLines(data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '');
        // 行序对齐；缺的用 MyMemory 补（免密钥兜底）
        if (lines.length >= texts.length) return lines.slice(0, texts.length);
        const out = lines.slice();
        for (let i = out.length; i < texts.length; i++) {
            try { out[i] = await viaMyMemory(texts[i]); } catch { out[i] = ''; }
        }
        return out;
    }

    async function viaMyMemory(text) {
        const pair = 'en|' + settings.targetLang.replace('-CN', '').replace('-TW', '');
        const url = MYMEMORY + '?q=' + encodeURIComponent(String(text).slice(0, 480)) + '&langpair=' + encodeURIComponent(pair);
        const res = await fetch(url);
        if (!res.ok) throw new Error('MyMemory HTTP ' + res.status);
        const data = await res.json();
        return (data && data.responseData && data.responseData.translatedText) || '';
    }

    /** 取 ST 当前选择的聊天补全来源与模型（宿主为每一个请求都带上它们，缺了会被拒绝）。 */
    function stHostDefaults() {
        const c = ctx() || {};
        const oai = c.chatCompletionSettings || {};
        let model = '';
        try { if (typeof c.getChatCompletionModel === 'function') model = c.getChatCompletionModel() || ''; } catch { }
        if (!model) model = oai.openai_model || '';
        return { source: oai.chat_completion_source || 'openai', model };
    }

    /**
     * 简易 JSON → YAML（宿主合并自定义参数用的是 YAML 文本）。
     * 只处理对象/数组/标量这些常见形态，足够表达关思考之类的参数。
     */
    function toYaml(value, indent) {
        const pad = indent || '';
        if (Array.isArray(value)) {
            if (!value.length) return pad + '[]\n';
            return value.map(v => pad + '- ' + JSON.stringify(v) + '\n').join('');
        }
        if (value && typeof value === 'object') {
            let out = '';
            for (const k of Object.keys(value)) {
                const v = value[k];
                if (v && typeof v === 'object') {
                    out += pad + k + (Array.isArray(v) && !v.length ? ': []\n' : ':\n' + toYaml(v, pad + '  '));
                } else {
                    out += pad + k + ': ' + JSON.stringify(v) + '\n';
                }
            }
            return out;
        }
        return pad + String(value) + '\n';
    }

    /** 解析用户填的额外参数；填错时给出可读的提示而不是静默忽略。 */
    function extraParams() {
        const raw = String(settings.extraParams || '').trim();
        if (!raw) return null;
        try {
            const obj = JSON.parse(raw);
            return (obj && typeof obj === 'object') ? obj : null;
        } catch (e) {
            throw new Error('自定义参数不是合法的 JSON：' + (e && e.message ? e.message : e));
        }
    }

    /** 通道协议：custom 会让宿主的密钥失效，统一映射为等价的 openai。 */
    function customSource(c) {
        return (c.source && c.source !== 'custom') ? c.source : 'openai';
    }

    /**
     * 走宿主生成端点。优先使用宿主官方给扩展的封装 ChatCompletionService ——
     * 新版宿主（如 Luker 2.x）把 /generate 改成了 WebSocket 隧道，直接 fetch 只会拿到
     * 一个合成的空 JSON（{}），必须经由该服务才能拿到真正的响应。
     */
    async function viaST(texts) {
        const c = settings.custom || {};
        const useCustom = settings.provider === 'custom' && !!c.url;
        const host = stHostDefaults();
        const prompt = buildPrompt(texts);

        const payload = {
            messages: [{ role: 'user', content: prompt }],
            model: useCustom ? (c.model || '') : host.model,
            chat_completion_source: useCustom ? customSource(c) : host.source,
            max_tokens: 4096,
            temperature: 0.2,
            // 推理：显式表达「关」，宿主的映射表会翻成各家原生参数
            // （DeepSeek 为 thinking:{type:'disabled'}，OpenAI 兼容串为 reasoning_effort:'none'）
            reasoning_effort: settings.reasoning === 'on' ? 'high' : 'off',
        };
        if (useCustom) {
            // 走宿主的「中转代理」语义，宿主才会改用我们给的地址与密钥
            payload.reverse_proxy = c.url;
            if (c.key) payload.proxy_password = c.key;
        } else if (host.source === 'custom') {
            payload.custom_url = (ctx() && ctx().chatCompletionSettings && ctx().chatCompletionSettings.custom_url) || '';
        }

        // 用户自定义的额外参数：交给宿主合并进上游请求体（宿主用 YAML 文本）
        const extra = extraParams();
        if (extra) {
            payload.custom_include_body = toYaml(extra, '').replace(/\n+$/, '');
        }

        let content = '';
        const svc = (ctx() || {}).ChatCompletionService;

        if (svc && typeof svc.sendRequest === 'function') {
            // 官方封装：自己处理传输（含新版的 WS 隧道）与响应解析
            const data = typeof svc.createRequestData === 'function' ? svc.createRequestData(payload) : payload;
            data.reasoning_effort = payload.reasoning_effort;
            const res = await svc.sendRequest(data, true);
            content = (res && (res.content ?? res.text)) || (typeof res === 'string' ? res : '');
        } else {
            // 回退：老版本宿主没有该服务，直接请求（响应可能是新版架构下的空壳）
            const res = await fetch('/api/backends/chat-completions/generate', {
                method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, headers()),
                body: JSON.stringify(payload),
            });
            if (!res.ok) {
                const detail = await res.text().catch(() => '');
                throw new Error('ST 生成端点 HTTP ' + res.status + (detail ? '：' + detail.slice(0, 140) : ''));
            }
            const json = await res.json().catch(() => null);
            if (json && json.error) throw new Error(json.error.message || 'ST 返回错误');
            content = extractContent(json);
        }

        if (!content || !String(content).trim()) {
            throw new Error('宿主返回了空内容。常见原因：API 密钥已失效（宿主把上游未授权错误吞成了空响应），或该模型先输出思维链、把额度占满了。');
        }

        // 注意：这里不补齐到 texts.length —— 上层要能看出「数额不符」，
        // 否则错位的段落会拿到别的段的译文，被误判成翻译成功。
        return parseLines(content);
    }

    function extractContent(data) {
        if (!data) return '';
        if (typeof data === 'string') return data;
        const ch = data.choices && data.choices[0];
        if (ch) {
            const m = ch.message ? ch.message.content : null;
            if (typeof m === 'string') return m;
            if (Array.isArray(m)) return m.map(x => (x && x.text) || '').join('');
            if (typeof ch.text === 'string') return ch.text;
        }
        if (Array.isArray(data.content)) return data.content.map(x => (x && x.text) || '').join('');
        const cand = data.candidates && data.candidates[0];
        if (cand && cand.content && Array.isArray(cand.content.parts)) return cand.content.parts.map(p => (p && p.text) || '').join('');
        return '';
    }

    /* ================= 消息与分段 ================= */

    function chatRoot() { return document.querySelector('#chat'); }

    function messageNodes() {
        const root = chatRoot();
        if (!root) return [];
        return [...root.querySelectorAll('.mes[mesid]')].filter(m => m.querySelector('.mes_text'));
    }

    function visibleMessages() {
        const all = messageNodes();
        const vis = all.filter(m => { const r = m.getBoundingClientRect(); return r.bottom > -80 && r.top < (window.innerHeight + 80) && r.height > 0; });
        return vis.length ? vis : all.slice(-6);
    }

    /** 只挑还没翻译过的可见消息，避免重复请求。 */
    function untranslatedVisible() {
        return visibleMessages().filter(m => !m.querySelector('.tipsy-tr-trans') && m.dataset.ttBusy !== '1');
    }

    /**
     * 跟随滚动自动翻译：开启后，滚动停下时把新进入视口、还没译过的消息译掉，
     * 相当于「翻到哪译到哪」，而不是只在点那一刻拍一张快照。
     */
    /** 稍后自动翻一次（去抖）：滚动停稳或新消息落定后调用。 */
    function scheduleAuto(delay) {
        if (settings.autoScroll !== 'on' || settings.enabled === false) return;
        if (state.autoTimer) clearTimeout(state.autoTimer);
        state.autoTimer = setTimeout(() => {
            state.autoTimer = null;
            if (settings.autoScroll !== 'on' || state.busy) return;
            const target = untranslatedVisible();
            if (target.length) translateMessages(target);
        }, typeof delay === 'number' ? delay : 700);
    }

    function startAutoWatch() {
        const onScroll = () => scheduleAuto(700); // 停稳再翻，避免滚动途中狂发请求
        state.onScroll = onScroll;
        window.addEventListener('scroll', onScroll, { passive: true, capture: true });
        const root = chatRoot();
        if (root) root.addEventListener('scroll', onScroll, { passive: true, capture: true });
    }

    /** 拆段：优先按 <p>，没有则按空行。返回带 DOM 锚点，供「就地嵌入」插入。 */
    function paragraphsOf(mes) {
        const box = mes.querySelector('.mes_text');
        if (!box) return [];
        const out = [];
        const ps = [...box.querySelectorAll('p')];
        if (ps.length) {
            for (const p of ps) { const t = (p.innerText || '').trim(); if (t) out.push({ el: p, text: t }); }
        }
        if (!out.length) {
            const t = (box.innerText || '').trim();
            if (t) t.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean).forEach(s => out.push({ el: box, text: s }));
        }
        return out;
    }

    function clearTranslations(mes) {
        mes.querySelectorAll('.tipsy-tr-block, .tipsy-tr-inline, .tipsy-tr-inlinebar').forEach(e => e.remove());
    }

    function paraEl(text, cls) {
        const d = document.createElement('div');
        d.className = 'tipsy-tr-para ' + cls.split(' ').map(k => 'tipsy-tr-' + k).join(' ');
        d.textContent = text;
        return d;
    }

    function createInline(mes, items) {
        clearTranslations(mes);
        const els = new Array(items.length);
        items.forEach((it, i) => {
            const t = paraEl('翻译中…', 'trans pending inline');
            const anchor = it.el.closest('blockquote') || it.el;
            anchor.insertAdjacentElement('afterend', t);
            els[i] = t;
        });
        return setter(els);
    }

    function createCompare(mes, items, layout) {
        clearTranslations(mes);
        const box = document.createElement('div');
        box.className = 'tipsy-tr-block tipsy-tr-' + layout;
        const label = document.createElement('div');
        label.className = 'tipsy-tr-label';
        label.textContent = layout === 'interleave' ? '逐段对照' : '全文对照';
        box.appendChild(label);
        const body = document.createElement('div');
        body.className = 'tipsy-tr-body';
        const els = new Array(items.length);
        const pend = () => paraEl('翻译中…', 'trans pending');
        if (layout === 'interleave') {
            items.forEach((it, i) => { body.appendChild(paraEl(it.text, 'orig')); els[i] = pend(); body.appendChild(els[i]); });
        } else {
            const h1 = document.createElement('div'); h1.className = 'tipsy-tr-colhead'; h1.textContent = '原文'; body.appendChild(h1);
            items.forEach(it => body.appendChild(paraEl(it.text, 'orig')));
            const h2 = document.createElement('div'); h2.className = 'tipsy-tr-colhead'; h2.textContent = '译文'; body.appendChild(h2);
            items.forEach((_, i) => { els[i] = pend(); body.appendChild(els[i]); });
        }
        box.appendChild(body);
        (mes.querySelector('.mes_text') || mes).appendChild(box);
        return setter(els);
    }

    function setter(els) {
        return {
            set(i, text, done) {
                const el = els[i];
                if (!el) return;
                el.textContent = text || (done ? '（这段没译出，可重试）' : '翻译中…');
                if (text || done) el.classList.remove('tipsy-tr-pending');
            },
        };
    }

    /* ================= 翻译入口 ================= */

    async function translateMessages(messages) {
        if (state.busy) return;
        const groups = messages.map(mes => ({ mes, items: paragraphsOf(mes) })).filter(g => g.items.length);
        if (!groups.length) return;
        state.busy = true;
        try {
            const layout = settings.layout === 'split' ? 'split' : (settings.layout === 'interleave' ? 'interleave' : 'inline');
            const views = groups.map(g => layout === 'inline' ? createInline(g.mes, g.items) : createCompare(g.mes, g.items, layout));
            const flat = [];
            groups.forEach((g, gi) => g.items.forEach((it, pi) => { it.text = it.text; flat.push({ text: it.text, view: views[gi], pi }); }));
            const outs = await translateAll(flat.map(x => x.text), (start, got) => {
                got.forEach((t, j) => { const f = flat[start + j]; if (f) f.view.set(f.pi, t ? t : '', !t); });
            });
            outs.forEach((t, i) => { const f = flat[i]; if (f) f.view.set(f.pi, t || '', true); });
        } catch (e) {
            console.error(TAG, e);
            if (typeof toastr !== 'undefined') toastr.error('翻译失败：' + (e && e.message ? e.message : e));
        } finally { state.busy = false; }
    }

    async function translateOne(mes) { return translateMessages([mes]); }

    /* ================= UI ================= */

    function el(tag, cls, text) {
        const d = document.createElement(tag);
        if (cls) d.className = cls;
        if (text != null) d.textContent = text;
        return d;
    }

    function buildBall() {
        if (document.getElementById('tipsy_tr_ball')) return;
        const ball = el('div', 'tipsy-tr-ball');
        ball.id = 'tipsy_tr_ball';
        ball.title = '翻译本页消息 / 恢复原文';
        ball.appendChild(el('span', 'tipsy-tr-ball-icon', '译'));
        ball.onclick = async () => {
            if (state.pageMode) {
                messageNodes().forEach(clearTranslations);
                state.pageMode = false;
                ball.classList.remove('on');
                ball.title = '翻译本页消息';
                return;
            }
            ball.classList.add('loading');
            await translateMessages(visibleMessages());
            state.pageMode = true;
            ball.classList.remove('loading');
            ball.classList.add('on');
            ball.title = '点击恢复原文';
        };
        document.body.appendChild(ball);
    }

    /**
     * 应用总开关。关掉时收起所有入口（悬浮球、消息按钮、自动翻译），
     * 但不主动清除页面上已有的译文 —— 用户可能只是想先停一停。
     */
    function applyEnabled() {
        const on = settings.enabled !== false;
        document.body.classList.toggle('tipsy-tr-disabled', !on);
        if (!on && state.autoTimer) { clearTimeout(state.autoTimer); state.autoTimer = null; }
        applyBall();
        applyMesBtn();
    }

    /** 悬浮球的显示开关：关掉后右下角的球不再出现。 */
    function applyBall() {
        const off = settings.showBall === 'off' || settings.enabled === false;
        document.body.classList.toggle('tipsy-tr-noball', off);
        const ball = document.getElementById('tipsy_tr_ball');
        if (off) { if (ball) ball.style.display = 'none'; }
        else { if (ball) ball.style.display = ''; else buildBall(); }
    }

    function buildPanel() {
        const host = document.querySelector('#extensions_settings') || document.querySelector('#extensions_settings2') || document.querySelector('#right-nav-panel');
        if (!host || document.getElementById('tipsy_tr_panel')) return host && null;

        const wrap = el('div', 'tipsy-tr-panel inline-drawer');
        wrap.id = 'tipsy_tr_panel';
        const head = el('div', 'inline-drawer-toggle inline-drawer-header');
        head.appendChild(el('b', '', '就地翻译'));
        const icon = el('div', 'inline-drawer-icon fa-solid fa-circle-chevron-down down');
        head.appendChild(icon);
        const body = el('div', 'inline-drawer-content');
        wrap.append(head, body);
        head.onclick = () => wrap.classList.toggle('open');

        settings = settings || loadSettings();

        // 总开关
        const enLine = el('div', 'tipsy-tr-line');
        const enLabel = el('label', 'tipsy-tr-check tipsy-tr-master');
        const enInp = el('input'); enInp.type = 'checkbox'; enInp.checked = settings.enabled !== false;
        enInp.onchange = () => { settings.enabled = enInp.checked; saveSettings(); applyEnabled(); };
        enLabel.append(enInp, el('span', '', '启用就地翻译'));
        enLine.appendChild(enLabel);
        body.appendChild(enLine);
        body.appendChild(el('div', 'tipsy-tr-hint', '关掉后：悬浮球与消息按钮隐藏、不再自动翻译；已翻译的内容留在页面上，刷新即恢复原状。'));

        // 翻译通道
        body.appendChild(el('div', 'tipsy-tr-subtitle', '翻译服务'));
        body.appendChild(selectRow('通道', 'provider', [
            ['free', '免密钥公共端点（默认，免费）'],
            ['st', 'SillyTavern 当前模型'],
            ['custom', '自定义 OpenAI 兼容端点'],
        ], v => { settings.provider = v; saveSettings(); renderCustom(); }));

        const customBox = el('div', 'tipsy-tr-custom');
        customBox.appendChild(inputRow('接口地址', 'custom.url', 'https://api.openai.com/v1'));
        customBox.appendChild(inputRow('密钥', 'custom.key', 'sk-…', 'password'));
        customBox.appendChild(inputRow('模型名', 'custom.model', 'gpt-4o / deepseek-chat'));
        customBox.appendChild(selectRow('协议', 'custom.source', [
            ['openai', 'OpenAI 兼容（通用，推荐）'],
            ['deepseek', 'DeepSeek（可真正关闭思考）'],
            ['openrouter', 'OpenRouter'],
            ['ollama', 'Ollama'],
            ['custom', '自定义源（密钥需在 SillyTavern 里配）'],
        ], v => { settings.custom.source = v; saveSettings(); }));
        customBox.appendChild(el('div', 'tipsy-tr-hint',
            '提示：若你的端点代理的是 DeepSeek 模型，选 DeepSeek —— 关闭思考时会使用它官方的 thinking 参数。'));
        body.appendChild(customBox);
        const renderCustom = () => { customBox.style.display = (settings.provider === 'custom') ? '' : 'none'; };

        // 显示
        body.appendChild(el('div', 'tipsy-tr-subtitle', '显示'));
        body.appendChild(selectRow('样式', 'layout', [
            ['inline', '就地嵌入（译文插在每段原文下方）'],
            ['interleave', '逐段对照（原文1/译文1/原文2/译文2）'],
            ['split', '全文对照（原文全文 / 译文全文）'],
        ], v => { settings.layout = v; saveSettings(); }));
        body.appendChild(selectRow('目标语言', 'targetLang', [
            ['zh-CN', '简体中文'], ['zh-TW', '繁体中文'], ['en', 'English'], ['ja', '日本語'], ['ko', '한국어'], ['ru', 'Русский'],
        ], v => { settings.targetLang = v; saveSettings(); }));
        body.appendChild(selectRow('推理', 'reasoning', [
            ['off', '关闭'], ['on', '开启（发送 reasoning_effort）'],
        ], v => { settings.reasoning = v; saveSettings(); }));

        const mbLine = el('div', 'tipsy-tr-line');
        const mbLabel = el('label', 'tipsy-tr-check');
        const mbInp = el('input'); mbInp.type = 'checkbox'; mbInp.checked = settings.showMesBtn !== 'off';
        mbInp.onchange = () => { settings.showMesBtn = mbInp.checked ? 'on' : 'off'; saveSettings(); applyMesBtn(); };
        mbLabel.append(mbInp, el('span', '', '在每条消息上显示「译」按钮'));
        mbLine.appendChild(mbLabel);
        body.appendChild(mbLine);

        const bbLine = el('div', 'tipsy-tr-line');
        const bbLabel = el('label', 'tipsy-tr-check');
        const bbInp = el('input'); bbInp.type = 'checkbox'; bbInp.checked = settings.showBall !== 'off';
        bbInp.onchange = () => { settings.showBall = bbInp.checked ? 'on' : 'off'; saveSettings(); applyBall(); };
        bbLabel.append(bbInp, el('span', '', '显示右下角的悬浮球'));
        bbLine.appendChild(bbLabel);
        body.appendChild(bbLine);

        // 性能（模型容易漏行时可把每批段数调小）
        body.appendChild(el('div', 'tipsy-tr-subtitle', '性能'));
        body.appendChild(selectRow('每批段数', 'batchSize', [
            ['1', '1 段（最稳，最慢）'],
            ['2', '2 段'], ['3', '3 段'], ['4', '4 段（默认）'], ['6', '6 段'], ['8', '8 段（最快）'],
        ], v => { settings.batchSize = Number(v) || 4; saveSettings(); }));
        body.appendChild(selectRow('并发数', 'concurrency', [
            ['1', '1（最稳）'], ['2', '2'], ['3', '3（默认）'], ['4', '4'], ['6', '6（最快）'],
        ], v => { settings.concurrency = Number(v) || 3; saveSettings(); }));

        // 高级：自定义请求参数（各家锁思考的写法不同，交给使用者自己填）
        body.appendChild(el('div', 'tipsy-tr-subtitle', '高级'));
        const exLine = el('div', 'tipsy-tr-line tipsy-tr-col');
        exLine.appendChild(el('span', 'tipsy-tr-field', '额外请求参数（JSON，可留空）'));
        const exInp = document.createElement('textarea');
        exInp.className = 'tipsy-tr-textarea';
        exInp.rows = 3;
        exInp.spellcheck = false;
        exInp.placeholder = '例如锁掉思考：{"thinking": {"type": "disabled"}}\n或（部分端点）：{"enable_thinking": false}';
        exInp.value = settings.extraParams || '';
        exInp.onchange = () => { settings.extraParams = exInp.value; saveSettings(); };
        exLine.appendChild(exInp);
        const exHint = el('div', 'tipsy-tr-hint', '会原样并入发给模型的请求；不同端点关闭思考的写法不同，请按你的端点文档填写。');
        exLine.appendChild(exHint);
        body.appendChild(exLine);

        const asLine = el('div', 'tipsy-tr-line');
        const asLabel = el('label', 'tipsy-tr-check');
        const asInp = el('input'); asInp.type = 'checkbox'; asInp.checked = settings.autoScroll !== 'off';
        asInp.onchange = () => { settings.autoScroll = asInp.checked ? 'on' : 'off'; saveSettings(); };
        asLabel.append(asInp, el('span', '', '跟随滚动自动翻译（翻到哪译到哪）'));
        asLine.appendChild(asLabel);
        body.appendChild(asLine);

        // 诊断：模型返回段数与期望不符时，说明它在漏行/多插行
        const dg = el('div', 'tipsy-tr-hint', '');
        dg.id = 'tipsy_tr_diag';
        const refreshDiag = () => {
            const d = state.lastDebug;
            if (!d) { dg.textContent = '最近一次翻译：暂无记录'; return; }
            dg.textContent = '最近一次批次：期望 ' + d.expected + ' 段，收到 ' + d.got + ' 段'
                + (d.expected === d.got ? '（正常）' : '（模型漏行，已改逐段重发）');
        };
        refreshDiag();
        setInterval(refreshDiag, 2000);
        body.appendChild(dg);

        // 译文外观
        body.appendChild(el('div', 'tipsy-tr-subtitle', '译文外观'));
        body.appendChild(selectRow('字号', 'styleOpts.size', [
            ['0.9em', '小'], ['1em', '标准'], ['1.05em', '略大'], ['1.15em', '大'], ['1.3em', '很大'],
        ], v => { settings.styleOpts.size = v; saveSettings(); applyStyle(); }));

        const cLine = el('label', 'tipsy-tr-line');
        cLine.appendChild(el('span', 'tipsy-tr-field', '译文颜色'));
        const cInp = el('input', 'tipsy-tr-color'); cInp.type = 'color';
        cInp.value = settings.styleOpts.color || '#ef4776';
        cInp.oninput = () => { settings.styleOpts.color = cInp.value; saveSettings(); applyStyle(); };
        const cReset = el('button', 'tipsy-tr-reset', '跟随主题');
        cReset.type = 'button';
        cReset.onclick = () => { settings.styleOpts.color = ''; saveSettings(); cInp.value = '#ef4776'; applyStyle(); };
        cLine.append(cInp, cReset);
        body.appendChild(cLine);

        const bLine = el('label', 'tipsy-tr-line');
        bLine.appendChild(el('span', 'tipsy-tr-field', '底色强度'));
        const bInp = el('input', 'tipsy-tr-range'); bInp.type = 'range'; bInp.min = '0'; bInp.max = '100'; bInp.value = String(settings.styleOpts.bg == null ? 100 : settings.styleOpts.bg);
        bInp.oninput = () => { settings.styleOpts.bg = Number(bInp.value); saveSettings(); applyStyle(); };
        bLine.appendChild(bInp);
        body.appendChild(bLine);

        const xLine = el('div', 'tipsy-tr-line');
        const boldL = el('label', 'tipsy-tr-check');
        const boldI = el('input'); boldI.type = 'checkbox'; boldI.checked = !!settings.styleOpts.bold;
        boldI.onchange = () => { settings.styleOpts.bold = boldI.checked; saveSettings(); applyStyle(); };
        boldL.append(boldI, el('span', '', '加粗'));
        const italL = el('label', 'tipsy-tr-check');
        const italI = el('input'); italI.type = 'checkbox'; italI.checked = !!settings.styleOpts.italic;
        italI.onchange = () => { settings.styleOpts.italic = italI.checked; saveSettings(); applyStyle(); };
        italL.append(italI, el('span', '', '斜体'));
        xLine.append(boldL, italL);
        body.appendChild(xLine);

        // 术语库（结构化条目：原文 → 指定译法）
        body.appendChild(el('div', 'tipsy-tr-subtitle', '术语库'));
        const gLine = el('label', 'tipsy-tr-check');
        const gChk = el('input'); gChk.type = 'checkbox'; gChk.checked = !!settings.glossaryEnabled;
        gChk.onchange = () => { settings.glossaryEnabled = gChk.checked; saveSettings(); };
        gLine.append(gChk, el('span', '', '启用术语保护'));
        body.appendChild(gLine);
        body.appendChild(el('div', 'tipsy-tr-hint', '左填原文、右填你想要的译法；翻译时这些词会按指定的写法输出。'));

        const glWrap = el('div', 'tipsy-tr-glist');
        const glHead = el('div', 'tipsy-tr-ghead');
        glHead.append(el('span', 'tipsy-tr-gcol', '原文'), el('span', 'tipsy-tr-gcol', '指定译法'), el('span', 'tipsy-tr-gcol', ''));
        const glRows = el('div', 'tipsy-tr-grows');
        glWrap.append(glHead, glRows);
        body.appendChild(glWrap);

        const glAdd = el('button', 'tipsy-tr-gadd', '＋ 添加一条');
        glAdd.type = 'button';
        glAdd.onclick = () => {
            if (!Array.isArray(settings.glossaryList)) settings.glossaryList = [];
            settings.glossaryList.push({ from: '', to: '' });
            saveSettings(); renderRows();
        };
        body.appendChild(glAdd);

        function renderRows() {
            if (!Array.isArray(settings.glossaryList)) settings.glossaryList = [];
            glRows.innerHTML = '';
            settings.glossaryList.forEach((item, i) => {
                const row = el('div', 'tipsy-tr-grow');
                const a = el('input', 'tipsy-tr-ginput'); a.type = 'text'; a.placeholder = '如 Napoleon'; a.value = item.from || '';
                const b = el('input', 'tipsy-tr-ginput'); b.type = 'text'; b.placeholder = '如 拿破仑'; b.value = item.to || '';
                const del = el('button', 'tipsy-tr-gdel', '×'); del.type = 'button'; del.title = '删除这一条';
                a.oninput = () => { item.from = a.value; saveSettings(); };
                b.oninput = () => { item.to = b.value; saveSettings(); };
                del.onclick = () => { settings.glossaryList.splice(i, 1); saveSettings(); renderRows(); };
                row.append(a, el('span', 'tipsy-tr-garrow', '→'), b, del);
                glRows.appendChild(row);
            });
            if (!settings.glossaryList.length) glRows.appendChild(el('div', 'tipsy-tr-hint', '还没有术语，点下面的按钮添加。'));
        }
        renderRows();

        body.appendChild(el('div', 'tipsy-tr-hint', '入口：右下角「译」悬浮球 / 每条消息下方的「翻译」按钮。译文为临时显示，不进聊天记录。'));

        host.appendChild(wrap);
        renderCustom();
        return null;
    }

    function selectRow(label, key, options, onChange) {
        const line = el('label', 'tipsy-tr-line');
        line.appendChild(el('span', 'tipsy-tr-field', label));
        const sel = el('select', 'tipsy-tr-select');
        for (const [v, t] of options) { const o = el('option', '', t); o.value = v; sel.appendChild(o); }
        sel.value = labelfor(key);
        sel.onchange = () => onChange(sel.value);
        function labelfor(k) {
            if (k === 'custom.source') return settings.custom.source;
            if (k === 'styleOpts.size') return settings.styleOpts.size;
            return settings[k];
        }
        line.appendChild(sel);
        return line;
    }

    function inputRow(label, key, ph, type) {
        const line = el('label', 'tipsy-tr-line');
        line.appendChild(el('span', 'tipsy-tr-field', label));
        const inp = el('input', 'tipsy-tr-input');
        inp.type = type || 'text';
        inp.placeholder = ph || '';
        inp.value = key === 'custom.url' ? settings.custom.url : (key === 'custom.key' ? settings.custom.key : settings.custom.model);
        inp.oninput = () => {
            if (key === 'custom.url') settings.custom.url = inp.value;
            else if (key === 'custom.key') settings.custom.key = inp.value;
            else settings.custom.model = inp.value;
            saveSettings();
        };
        line.appendChild(inp);
        return line;
    }

    /** 消息按钮的显示开关：关掉后消息上不再出现「译」图标，已存在的会被移除。 */
    function applyMesBtn() {
        const off = settings.showMesBtn === 'off' || settings.enabled === false;
        document.body.classList.toggle('tipsy-tr-nomesbtn', off);
        if (off) document.querySelectorAll('.tipsy-tr-mesbtn').forEach(b => b.remove());
        else decorateMessages();
    }

    /** 消息按钮：做成 ST 原生 .mes_button 图标（放在原生的「更多」区里），点一次翻译、再点还原。 */
    function decorateMessages() {
        if (settings.enabled === false) return; // 总开关关掉时不注入
        for (const mes of messageNodes()) {
            if (mes.querySelector('.tipsy-tr-mesbtn')) continue;
            const host = mes.querySelector('.extraMesButtons') || mes.querySelector('.mes_buttons') || mes.querySelector('.mes_text') || mes;
            const btn = document.createElement('div');
            btn.className = 'mes_button tipsy-tr-mesbtn fa-solid fa-language';
            btn.title = '翻译这条消息';
            const setState = (done) => {
                btn.dataset.done = done ? '1' : '0';
                btn.classList.toggle('fa-rotate-left', done);
                btn.classList.toggle('fa-language', !done);
                btn.title = done ? '还原原文' : '翻译这条消息';
            };
            setState(false);
            btn.onclick = async (e) => {
                e.stopPropagation();
                if (btn.dataset.done === '1') { clearTranslations(mes); setState(false); return; }
                btn.classList.add('fa-spin');
                try { await translateOne(mes); setState(true); }
                finally { btn.classList.remove('fa-spin'); }
            };
            host.appendChild(btn);
        }
    }

    /* ================= 启动 ================= */

    function boot() {
        settings = loadSettings();
        applyStyle();

        // 等 DOM 与 #chat 就绪
        const tryInit = () => {
            if (!chatRoot()) { if (state.retry++ < 60) setTimeout(tryInit, 500); return; }
            buildPanel();
            startAutoWatch();
            applyEnabled();
            if (!state.observer) {
                state.observer = new MutationObserver(() => {
                    decorateMessages();
                    scheduleAuto(900); // 新消息落定后也自动翻
                });
                state.observer.observe(chatRoot(), { childList: true, subtree: true });
            }
        };
        tryInit();
        console.log(TAG, '已加载（通道：' + settings.provider + '，样式：' + settings.layout + '）');
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
