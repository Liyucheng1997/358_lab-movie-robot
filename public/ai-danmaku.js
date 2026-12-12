(function () {
  // AI 弹幕：几位人设不同的 AI 观众边看边发弹幕。和普通弹幕是两个独立的功能：
  // 有自己的开关、设置面板和图层（不透明度、字号、速度、显示区域都单独调），关掉弹幕不影响 AI 弹幕，反过来也一样。
  // 每隔一段播放时间向 Claude Opus 5.5 要一批（影片资料 + 进度 + 此刻前后的真人弹幕 + 当前画面截图），
  // 按返回的秒数排到视频时间轴上；生成过的时间段留在内存里，回看时不重复调用。
  // 可以和 AI 观众对话：鼠标停在一条 AI 弹幕上它会停住，点一下弹出回复框，回复后 AI 观众马上接着聊（暂停时也能聊）。
  // 人设、提示词和解析在 ai-danmaku-core.js。和 danmaku.js 只有三处往来：
  // 读它已加载的弹幕当上下文、用户发弹幕后接话（window.danmakuHost），以及靠 window.dmLanes 互相避让不叠字。
  var COMMON_URL = new URL('ai-common.js?v=2', document.currentScript.src).href;
  var PREF_KEY = 'ai_danmaku_prefs_v1';
  var SIZES = { s: 0.8, m: 1, l: 1.25 };
  var SPEEDS = { slow: 11, normal: 8, fast: 5.5 }; // 穿过一屏的秒数
  var AREAS = [['0.25', '1/4'], ['0.5', '半屏'], ['0.75', '3/4'], ['1', '满屏']];
  var DEFAULT_PREFS = {
    on: false, count: 3, rate: 'mid', roles: null, spoiler: true, shot: true, names: true,
    opacity: 1, size: 'm', speed: 'normal', area: '0.5',
  };
  var SHOT_MAX = 768; // 截图长边像素：只用来认场景，不用太大
  var MAX_NEAR = 40; // 每批最多带几条真人弹幕
  var MAX_RECENT = 12; // 每批带上最近几条 AI 弹幕，避免重复
  var MAX_FAILS = 3; // 连续失败几次后暂停
  var REPLY_WINDOW = 12; // 回应用户的那一批覆盖几秒
  var REPLY_GAP = 1500; // 回应有两条时，隔多少毫秒出第二条
  var MAX_TALK = 12; // 每集记住最近几句对话
  var HELD = 1e12; // 被鼠标停住的弹幕所在的行，一直算忙
  var MIN_WINDOW = 8; // 剩下的空档比这还短就不单独要一批
  var NO_LANES = { busy: function () { return false; }, add: function () { return null; }, remove: function () {}, clear: function () {} };

  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 隐私模式等情况下不保存 */ }
  }
  function clock(sec) { return window.formatClock ? window.formatClock(sec) : String(Math.floor(sec || 0)); }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  window.initAiDanmaku = function (record) {
    var core = window.AiDanmakuCore;
    var video = document.getElementById('player');
    var wrap = video && video.parentElement;
    var toggle = document.getElementById('ai-dm-toggle');
    var gear = document.getElementById('ai-dm-gear');
    var panel = document.getElementById('ai-dm-panel');
    var statusEl = document.getElementById('ai-dm-status');
    var input = document.getElementById('dm-input');
    if (!core || !video || !toggle || !gear || !panel || !statusEl) return;
    var host = window.danmakuHost || null; // 普通弹幕不在时，AI 弹幕照样能用，只是少了真人弹幕这条线索
    var lanes = window.dmLanes || NO_LANES;
    var genres = (record.info && record.info.genres) || [];
    var prefs = Object.assign({}, DEFAULT_PREFS, readJSON(PREF_KEY, {}));
    prefs.count = core.clampCount(prefs.count);
    if (!SIZES[prefs.size]) prefs.size = 'm';
    if (!SPEEDS[prefs.speed]) prefs.speed = 'normal';

    var common = null; // ai-common.js 模块
    var hasKey = false;
    var episode = window.lastPlayerSelect || null; // 当前选集（player.js 的 player:select 事件）
    var cache = {}; // 集数 → { spans: 已生成的时间段, items: 生成的弹幕（按时间排序）, talk: 和用户的对话记录 }
    var cur = null; // 当前这一集的缓存
    var busy = null; // 进行中的请求 { controller, from, to, reply, lastAt, delivered, wall }
    var halted = ''; // 出错暂停的原因；再点一次开关重试
    var fails = 0;
    var retryAt = 0;
    var shotBlocked = false; // 这条线路的视频不允许截图
    var replyQueue = []; // 用户刚说了话，等 AI 观众回应：{ replyTo: 用户点的那条弹幕 | null }
    var placeholder = input ? input.placeholder : '';

    function savePrefs() { writeJSON(PREF_KEY, prefs); }
    function personas() { return core.pickPersonas(genres, prefs.count, prefs.roles); }
    function running() { return prefs.on && !halted; }
    function viaServer() {
      try { return window.AI_SERVER === true && !localStorage.getItem('anthropic_api_key'); } catch (e) { return false; }
    }
    function playingEpisode() { return !!(episode && episode.kind === 'episode' && cur); }

    // ---------- 自己的图层：AI 弹幕跟着视频时间滚动 ----------
    var stage = el('div', 'dm-stage ai-dm-stage');
    stage.setAttribute('aria-hidden', 'true');
    wrap.appendChild(stage);
    var ptr = 0; // 下一条待显示的位置
    var lastT = 0;
    var live = new Set(); // 屏幕上的滚动动画
    var tracks = []; // 每一行忙到视频的第几秒
    var raf = 0;
    var held = new Set(); // 被鼠标停住的动画
    var pinned = null; // 点开了回复框的那条弹幕
    var pauseStart = video.paused ? performance.now() : 0;

    // 回复框：点一条 AI 弹幕后出现在它旁边
    var replyBox = el('form', 'ai-dm-reply');
    replyBox.hidden = true;
    replyBox.autocomplete = 'off';
    var replyLabel = el('span', 'ai-dm-reply-to');
    var replyInput = el('input');
    replyInput.maxLength = 60;
    replyInput.enterKeyHint = 'send';
    replyInput.placeholder = '说点什么，TA 会接着聊';
    replyInput.setAttribute('aria-label', '回复这条 AI 弹幕');
    var replySend = el('button', 'pill-btn pill-btn-sm pill-btn-primary', '回复');
    replySend.type = 'submit';
    replyBox.append(replyLabel, replyInput, replySend);
    wrap.appendChild(replyBox);

    function lowerBound(t) {
      var list = cur ? cur.items : [];
      var lo = 0, hi = list.length;
      while (lo < hi) { var mid = (lo + hi) >> 1; if (list[mid].t < t) lo = mid + 1; else hi = mid; }
      return lo;
    }
    function clearScreen() {
      pinned = null;
      replyBox.hidden = true;
      held.clear();
      live.forEach(function (a) { a.cancel(); });
      live.clear();
      stage.replaceChildren();
      tracks = [];
      lanes.clear('ai');
    }
    function reset(t) {
      clearScreen();
      lastT = t;
      ptr = lowerBound(t);
    }
    function lineHeight() { return Math.round(Math.max(16, Math.min(30, stage.clientWidth / 30)) * SIZES[prefs.size] * 1.35); }

    // 暂停时聊天的弹幕照样滚出来。这时视频时间不走，排行用的时钟把暂停了多久也算上
    function layerT(t) { return t + (video.paused && pauseStart ? (performance.now() - pauseStart) / 1000 : 0); }

    // free：视频暂停着也照样滚（暂停时的对话）
    function show(d, t, free) {
      var width = stage.clientWidth, height = stage.clientHeight;
      if (!prefs.on || !width || !height) return;
      var lh = lineHeight();
      var rows = Math.max(1, Math.floor(height * Number(prefs.area) / lh));
      var tt = layerT(t);
      // 先找自己空着、普通弹幕也没占的行；都占着就排到自己最快空出来的那一行（花了一次调用换来的，不丢）
      var row = -1;
      for (var i = 0; i < rows && row < 0; i++) if (!(tracks[i] > tt) && !lanes.busy('ai', i * lh, (i + 1) * lh, t)) row = i;
      if (row < 0) {
        row = 0;
        for (var j = 1; j < rows; j++) if ((tracks[j] || 0) < (tracks[row] || 0)) row = j;
      }
      // 用户自己说的话（mine）带边框；回应用户的（reply）带一圈描边，容易在弹幕里认出来
      var node = el('span', 'dm-item dm-ai' + (d.mine ? ' dm-mine' : '') + (d.reply ? ' dm-reply' : ''));
      var who = el('span', 'dm-who', d.who);
      who.style.background = '#' + d.color;
      node.append(who, document.createTextNode(d.text));
      node.style.color = '#' + d.color;
      node.style.fontSize = Math.round(lh / 1.35) + 'px';
      node.style.top = row * lh + 'px';
      stage.appendChild(node);
      var w = node.offsetWidth;
      var speed = width / SPEEDS[prefs.speed];
      tracks[row] = Math.max(tracks[row] || 0, tt + (w + 24) / speed);
      var anim = node.animate(
        [{ transform: 'translateX(' + width + 'px)' }, { transform: 'translateX(' + -w + 'px)' }],
        { duration: (width + w) / speed * 1000, easing: 'linear' }
      );
      anim.playbackRate = video.playbackRate;
      if (video.paused && !free) anim.pause();
      live.add(anim);
      var state = { node: node, anim: anim, item: d, row: row, lh: lh, free: !!free,
        lane: lanes.add('ai', row * lh, (row + 1) * lh, t + (width + w) / speed, t) };
      anim.onfinish = function () {
        live.delete(anim);
        held.delete(anim);
        if (pinned === state) closeReply();
        node.remove();
      };
      // 鼠标停在上面就停住，点一下回复
      node.addEventListener('mouseenter', function () { hold(state); });
      node.addEventListener('mouseleave', function () { if (pinned !== state) release(state); });
      node.addEventListener('click', function (e) { e.stopPropagation(); pin(state); });
    }

    // 停住一条弹幕：它所在的行先不给别的弹幕用
    function hold(state) {
      if (held.has(state.anim)) return;
      held.add(state.anim);
      state.anim.pause();
      state.node.classList.add('is-held');
      tracks[state.row] = HELD;
      lanes.remove(state.lane);
      state.lane = lanes.add('ai', state.row * state.lh, (state.row + 1) * state.lh, HELD, video.currentTime);
    }
    function release(state) {
      if (!held.has(state.anim)) return;
      held.delete(state.anim);
      state.node.classList.remove('is-held');
      // 从停住的位置接着滚：尾巴还没进屏幕的那一段时间里，这一行继续算忙
      var width = stage.clientWidth;
      var speed = width / SPEEDS[prefs.speed];
      var right = state.node.getBoundingClientRect().right - stage.getBoundingClientRect().left;
      var t = video.currentTime;
      tracks[state.row] = layerT(t) + Math.max(0, (right - width + 24) / speed);
      lanes.remove(state.lane);
      state.lane = lanes.add('ai', state.row * state.lh, (state.row + 1) * state.lh, t + Math.max(0, right) / speed, t);
      if (!video.paused || state.free) state.anim.play();
    }
    // 点开回复框，弹幕一直停着，直到发出回复或点别处
    function pin(state) {
      if (pinned === state) { replyInput.focus({ preventScroll: true }); return; }
      closeReply();
      pinned = state;
      hold(state);
      state.node.classList.add('is-pinned');
      replyLabel.textContent = state.item.mine ? '接着说' : '回复 ' + state.item.who;
      replyInput.value = '';
      replyBox.hidden = false;
      var box = wrap.getBoundingClientRect(), at = state.node.getBoundingClientRect();
      var top = at.bottom - box.top + 6;
      if (top + replyBox.offsetHeight > stage.clientHeight) top = Math.max(6, at.top - box.top - replyBox.offsetHeight - 6);
      replyBox.style.top = top + 'px';
      replyBox.style.left = Math.max(12, Math.min(at.left - box.left, box.width - replyBox.offsetWidth - 12)) + 'px';
      replyInput.focus({ preventScroll: true });
    }
    // letGo：不管鼠标还在不在上面都放开（回复已经发出去了）
    function closeReply(letGo) {
      if (!pinned) return;
      var state = pinned;
      pinned = null;
      replyBox.hidden = true;
      state.node.classList.remove('is-pinned');
      if (letGo || !state.node.matches(':hover')) release(state);
    }
    replyBox.addEventListener('submit', function (e) {
      e.preventDefault();
      var text = replyInput.value.replace(/\s+/g, ' ').trim();
      if (!text || !pinned) return;
      var target = pinned.item;
      closeReply(true);
      sendReply(target, text);
    });
    replyInput.addEventListener('keydown', function (e) {
      e.stopPropagation(); // 打字时不触发播放器的快捷键
      if (e.key === 'Escape') closeReply();
    });
    document.addEventListener('pointerdown', function (e) {
      if (pinned && !replyBox.contains(e.target) && !pinned.node.contains(e.target)) closeReply();
    });

    function tick() {
      raf = 0;
      var t = video.currentTime;
      if (t < lastT - 0.5 || t > lastT + 3) reset(t); // 拖动进度或卡顿后跳到新位置
      var list = cur ? cur.items : [];
      var shown = 0;
      while (ptr < list.length && list[ptr].t <= t) {
        if (list[ptr].t > lastT - 0.5 && shown < 4) { show(list[ptr], t); shown++; }
        ptr++;
      }
      lastT = t;
      if (!video.paused && !video.ended) raf = requestAnimationFrame(tick);
    }
    function start() { if (!raf && prefs.on) raf = requestAnimationFrame(tick); }
    // 把一条新生成的弹幕排进时间轴
    function addItem(store, item) {
      var list = store.items, lo = 0, hi = list.length;
      while (lo < hi) { var mid = (lo + hi) >> 1; if (list[mid].t < item.t) lo = mid + 1; else hi = mid; }
      list.splice(lo, 0, item);
      if (store === cur) ptr = lowerBound(lastT + 0.001);
    }
    // 对话里的弹幕不等视频时间，马上滚出来（暂停着也一样）；同时记在时间轴上，回看时还在
    function showNow(store, item) {
      var t = video.currentTime;
      item.t = Math.floor(Math.min(t, lastT) * 10) / 10;
      addItem(store, item);
      show(item, t, video.paused);
    }
    function say(store, name, text) {
      store.talk.push({ name: name, text: text });
      if (store.talk.length > MAX_TALK) store.talk.shift();
    }

    function resume() { live.forEach(function (a) { if (!held.has(a)) a.play(); }); start(); }
    video.addEventListener('play', function () {
      // 暂停期间排行的时钟多走了一段，恢复播放时减回来
      if (pauseStart) {
        var extra = (performance.now() - pauseStart) / 1000;
        tracks = tracks.map(function (v) { return v >= HELD ? v : v - extra; });
        pauseStart = 0;
      }
      resume();
    });
    video.addEventListener('playing', resume);
    // 暂停和缓冲卡顿时一起停住，保持和画面同步
    video.addEventListener('pause', function () { pauseStart = performance.now(); live.forEach(function (a) { a.pause(); }); });
    video.addEventListener('waiting', function () { live.forEach(function (a) { a.pause(); }); });
    video.addEventListener('ratechange', function () { live.forEach(function (a) { a.playbackRate = video.playbackRate; }); });
    video.addEventListener('emptied', clearScreen);
    // 全屏切换后尺寸变了，屏幕上的位置不再准确
    document.addEventListener('fullscreenchange', clearScreen);

    // ---------- 状态显示 ----------
    function setStatus(text) {
      statusEl.textContent = text || '';
      statusEl.hidden = !text;
    }
    function syncStatus() {
      if (halted) return setStatus('AI 弹幕已暂停：' + halted + ' 点「AI」可以重试。');
      if (!prefs.on) return setStatus('');
      if (!hasKey) return setStatus('AI 弹幕需要先设置 API Key（在 AI 弹幕设置里）。');
      setStatus((playingEpisode() ? '' : '选择播放线路后开始 · ') + 'AI 弹幕：' +
        personas().map(function (p) { return p.name; }).join('、') + ' · 约每分钟 ' + core.rateOf(prefs.rate) + ' 条');
    }
    function sync() {
      var on = running();
      toggle.setAttribute('aria-pressed', String(on));
      toggle.classList.toggle('active', on);
      toggle.title = on ? '关闭 AI 弹幕' : '打开 AI 弹幕';
      playerBtn.classList.toggle('is-on', on);
      playerBtn.title = toggle.title;
      playerBtn.setAttribute('aria-label', toggle.title);
      playerBtn.setAttribute('aria-pressed', String(on));
      stage.hidden = !prefs.on;
      stage.style.opacity = prefs.opacity;
      stage.classList.toggle('dm-no-who', !prefs.names);
      if (!prefs.on) clearScreen();
      if (input) input.placeholder = on ? '发条弹幕，AI 观众会接话' : placeholder;
      syncStatus();
    }
    function setBusy(job) {
      busy = job;
      toggle.classList.toggle('is-busy', !!job);
    }

    // ---------- 每批带的上下文 ----------
    function where(t) {
      var dur = isFinite(video.duration) ? video.duration : 0;
      var ep = episode.epCount > 1 ? (episode.epTitle || '第 ' + episode.ep + ' 集') + '（共 ' + episode.epCount + ' 集）' : '正片';
      return ep + ' · 现在 ' + clock(t) + (dur ? ' / ' + clock(dur) : '');
    }
    // 真人弹幕太多时均匀抽一些
    function sample(list, max) {
      if (list.length <= max) return list;
      var out = [];
      for (var i = 0; i < max; i++) out.push(list[Math.floor(i * list.length / max)]);
      return out;
    }
    // 只画视频本身（不含弹幕层）。源站不允许跨域的视频读不出画面，这条线路就不再试
    function capture() {
      if (!prefs.shot || shotBlocked || !video.videoWidth || video.readyState < 2) return null;
      var scale = Math.min(1, SHOT_MAX / Math.max(video.videoWidth, video.videoHeight));
      var canvas = document.createElement('canvas');
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      try {
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        var url = canvas.toDataURL('image/jpeg', 0.7);
        return url.slice(url.indexOf(',') + 1);
      } catch (e) {
        shotBlocked = true;
        return null;
      }
    }

    // ---------- 调用 Claude ----------
    function loadCommon() {
      if (!common) common = import(COMMON_URL);
      return common;
    }
    function openKey(then) {
      loadCommon().then(function (c) { c.openKeyDialog(then); });
    }

    // 该不该要下一批：开着、正在播放正片、当前位置后面快没有 AI 弹幕了
    function maybeRequest() {
      if (!running() || !hasKey || busy || !playingEpisode()) return;
      var t = video.currentTime;
      // 用户在等回应：暂停着也马上接话。连着说了几句的话一起回应
      if (replyQueue.length) {
        var last = replyQueue[replyQueue.length - 1];
        replyQueue = [];
        return request(t, t + REPLY_WINDOW, last);
      }
      if (video.paused || video.seeking || video.ended || document.hidden || Date.now() < retryAt) return;
      var from = core.coveredEnd(cur.spans, t);
      if (from - t > core.BATCH.lead) return;
      var dur = isFinite(video.duration) ? video.duration : 0;
      if (dur && from > dur - 5) return;
      // 回看时后面可能已经生成过，只补到下一段开头为止
      var to = from + core.BATCH.window;
      cur.spans.forEach(function (s) { if (s[0] > from && s[0] < to) to = s[0]; });
      if (to - from < MIN_WINDOW) { cur.spans = core.addSpan(cur.spans, from, to); return; }
      request(from, to, false);
    }

    // reply：这一批只回应用户（{ replyTo }），否则是平时的一批
    function request(from, to, reply) {
      var list = personas();
      var replyTo = reply ? reply.replyTo : null;
      // 用户回复的那位观众就算现在没出场，也让 TA 回来接话
      if (replyTo && !list.some(function (p) { return p.id === replyTo.id; })) {
        list = list.concat(core.PERSONAS.filter(function (p) { return p.id === replyTo.id; }));
      }
      var windowSec = Math.round(to - from);
      var count = reply ? 2 : core.batchSize(prefs.rate, windowSec);
      var store = cur;
      var controller = new AbortController();
      var job = { controller: controller, from: from, to: to, reply: !!reply, lastAt: 0, delivered: 0, wall: 0 };
      if (!reply) store.spans = core.addSpan(store.spans, from, to);
      setBusy(job);

      var shot = capture();
      var near = host ? host.near(from - 45, to) : [];
      var text = core.userPrompt({
        where: where(from), windowSec: windowSec, count: count, spoiler: prefs.spoiler, shot: !!shot, personas: list,
        danmaku: sample(near, MAX_NEAR).map(function (d) { return { dt: d.at - from, text: d.text.slice(0, 40) }; }),
        recent: store.items.filter(function (d) { return d.t < to && !d.mine; }).slice(-MAX_RECENT)
          .map(function (d) { return { name: d.who, text: d.text }; }),
        thread: reply ? store.talk.slice() : [],
        reply: !!reply,
        replyTo: replyTo,
      });
      var said = {};
      store.items.forEach(function (d) { said[d.text] = 1; });

      // 模型每写完一行就排上时间轴，不等整批结束
      function deliver(line) {
        var parsed = core.parseLine(line, list, windowSec, reply ? core.MAX_REPLY_TEXT : 0);
        if (!parsed || said[parsed.text] || store !== cur) return;
        var who = list.filter(function (p) { return p.id === parsed.id; })[0];
        if (reply) {
          // 对用户的回应：马上滚出来，有第二条就隔一会儿
          said[parsed.text] = 1;
          job.delivered++;
          say(store, who.name, parsed.text);
          var item = { text: parsed.text, color: who.color, who: who.name, reply: true };
          job.wall = Math.max(performance.now(), job.wall + REPLY_GAP);
          setTimeout(function () { if (store === cur && prefs.on) showNow(store, item); }, job.wall - performance.now());
          return;
        }
        // 回应来得晚时往后顺延，不排到已经播过去的时间上
        var at = Math.max(from + parsed.offset, video.currentTime + 0.6, job.lastAt + 0.7);
        if (at > to + 6) return;
        said[parsed.text] = 1;
        job.lastAt = at;
        job.delivered++;
        addItem(store, { t: Math.round(at * 10) / 10, text: parsed.text, color: who.color, who: who.name });
      }

      var content = shot
        ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: shot } }, { type: 'text', text: text }]
        : text;
      loadCommon().then(function (c) {
        return c.createClient().then(function (sdk) {
          var stream = sdk.client.beta.messages.stream(Object.assign({
            model: c.MODEL,
            max_tokens: core.BATCH.maxTokens,
            // 弹幕要跟得上画面：低思考强度
            output_config: { effort: 'low' },
            system: [{ type: 'text', text: core.systemPrompt(record), cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: content }],
          }, c.FALLBACK), { signal: controller.signal });
          var lines = core.lineSplitter();
          return (async function () {
            for await (var event of stream) {
              if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') lines.push(event.delta.text).forEach(deliver);
            }
            var final = await stream.finalMessage();
            lines.flush().forEach(deliver);
            if (final.stop_reason === 'refusal' && !job.delivered) throw new Error('Claude 拒绝了这次请求。');
          })().catch(function (e) { throw c.friendlyError(sdk.Anthropic, e); });
        });
      }).then(function () {
        fails = 0;
        if (!halted) syncStatus();
      }).catch(function (e) {
        // 没生成完的时间段让出来，下次再补
        if (!reply) store.spans = core.removeSpan(store.spans, Math.max(from, job.lastAt), to);
        if (controller.signal.aborted) return;
        fails++;
        retryAt = Date.now() + Math.min(300000, 15000 * Math.pow(2, fails - 1));
        var message = (e && e.message) || '出错了。';
        if ((e && e.badKey) || fails >= MAX_FAILS) {
          halted = message;
          sync();
        } else {
          setStatus('AI 弹幕这一批没成功，稍后重试：' + message);
        }
      }).finally(function () {
        if (busy === job) setBusy(null);
        maybeRequest();
      });
    }

    function abort() {
      if (busy) busy.controller.abort();
      setBusy(null);
    }

    video.addEventListener('timeupdate', maybeRequest);
    video.addEventListener('playing', maybeRequest);
    video.addEventListener('seeking', function () {
      var t = video.currentTime;
      reset(t);
      // 跳到别处后，正在生成的那一段已经用不上了（对用户的回应照常等）
      if (busy && !busy.reply && (t < busy.from - 20 || t > busy.to)) abort();
    });
    document.addEventListener('player:select', function (e) {
      abort();
      episode = e.detail;
      shotBlocked = false;
      replyQueue = [];
      useEpisode();
      syncStatus();
    });
    // 换线路看同一集、或切回看过的一集：之前生成的弹幕接着用
    function useEpisode() {
      cur = null;
      if (episode && episode.kind === 'episode') cur = cache[episode.ep] || (cache[episode.ep] = { spans: [], items: [], talk: [] });
      reset(0);
    }
    // ---------- 和 AI 观众对话 ----------
    // 把用户的话交给 AI：正在生成的平时那一批先让路，马上回应
    function ask(replyTo) {
      replyQueue.push({ replyTo: replyTo });
      retryAt = 0;
      if (busy && !busy.reply) abort();
      maybeRequest();
    }
    // 用户点了一条 AI 弹幕并回复
    function sendReply(target, text) {
      if (!cur || !hasKey) return;
      if (halted) { halted = ''; fails = 0; sync(); }
      var store = cur;
      showNow(store, { text: text, color: 'ffffff', who: '我', mine: true });
      var replyTo = null;
      if (target && !target.mine) {
        var p = core.PERSONAS.filter(function (x) { return x.name === target.who; })[0];
        if (p) replyTo = { id: p.id, name: p.name, text: target.text };
        // 被回复的那句如果不在最近的对话里，先补进去，AI 才知道在聊哪句
        if (!store.talk.some(function (m) { return m.text === target.text; })) say(store, target.who, target.text);
      }
      say(store, core.ME, text);
      ask(replyTo);
    }
    // 用户在弹幕输入框里发了弹幕（普通弹幕的功能）：AI 观众也接话
    if (host) {
      host.onOwn(function (own) {
        if (!running() || !hasKey || !cur) return;
        say(cur, core.ME, own.text);
        ask(null);
      });
    }

    // ---------- 开关 ----------
    function turnOn() {
      prefs.on = true;
      halted = '';
      fails = 0;
      retryAt = 0;
      savePrefs();
      sync();
      reset(video.currentTime);
      if (!video.paused) start();
      maybeRequest();
    }
    function turnOff() {
      prefs.on = false;
      halted = '';
      abort();
      savePrefs();
      sync();
    }
    function flip() {
      if (running()) return turnOff();
      if (!hasKey) return openKey(turnOn);
      turnOn();
    }
    toggle.addEventListener('click', flip);
    // 播放器右上角的 AI 按钮：全屏时也能开关 AI 弹幕
    var playerBtn = el('button', 'dm-ai-btn');
    playerBtn.type = 'button';
    playerBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/></svg><span>AI 弹幕</span>';
    playerBtn.addEventListener('click', flip);
    wrap.appendChild(playerBtn);

    // ---------- 自己的设置面板 ----------
    gear.addEventListener('click', function () {
      panel.hidden = !panel.hidden;
      gear.setAttribute('aria-expanded', String(!panel.hidden));
    });
    function row(label, control) {
      var r = el('div', 'dm-row');
      r.append(el('span', 'dm-label', label), control);
      return r;
    }
    function segmented(options, value, onChange) {
      var box = el('div', 'dm-seg');
      options.forEach(function (option) {
        var b = el('button', '', option[1]);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(String(value) === String(option[0])));
        b.addEventListener('click', function () { onChange(option[0]); });
        box.appendChild(b);
      });
      return box;
    }
    function check(label, value, onChange) {
      var box = el('label', 'dm-check');
      var node = el('input');
      node.type = 'checkbox';
      node.checked = value;
      node.addEventListener('change', function () { onChange(node.checked); });
      box.append(node, document.createTextNode(label));
      return box;
    }
    function changed() {
      savePrefs();
      sync();
      buildSettings();
    }
    // 字号、速度、区域变了以后，屏幕上的位置不再准确
    function relayout() {
      clearScreen();
      changed();
    }
    function buildSettings() {
      var list = personas();

      var counts = segmented(core.PERSONAS.map(function (_, i) { return [i + 1, String(i + 1)]; }), list.length, function (v) {
        prefs.count = v;
        if (prefs.roles) prefs.roles = prefs.roles.slice(0, v);
        changed();
      });
      counts.classList.add('dm-seg-tight');

      var chips = el('div', 'dm-chips');
      var autoChip = el('button', null, '自动');
      autoChip.type = 'button';
      autoChip.setAttribute('aria-pressed', String(!prefs.roles));
      autoChip.addEventListener('click', function () { prefs.roles = null; changed(); });
      chips.appendChild(autoChip);
      core.PERSONAS.forEach(function (p) {
        var on = list.indexOf(p) >= 0;
        var chip = el('button');
        chip.type = 'button';
        chip.title = p.intro;
        chip.setAttribute('aria-pressed', String(on));
        var dot = el('i', 'dm-chip-dot');
        dot.style.background = '#' + p.color;
        chip.append(dot, document.createTextNode(p.name));
        chip.addEventListener('click', function () {
          var ids = list.map(function (x) { return x.id; });
          var next = on ? ids.filter(function (id) { return id !== p.id; }) : ids.concat(p.id);
          if (!next.length) return; // 至少留一位
          prefs.roles = next;
          prefs.count = next.length;
          changed();
        });
        chips.appendChild(chip);
      });

      var opacity = el('input');
      opacity.type = 'range';
      opacity.min = '0.2'; opacity.max = '1'; opacity.step = '0.05';
      opacity.value = prefs.opacity;
      opacity.setAttribute('aria-label', 'AI 弹幕不透明度');
      opacity.addEventListener('input', function () {
        prefs.opacity = Number(opacity.value);
        stage.style.opacity = prefs.opacity;
        savePrefs();
      });

      var keyRow = el('div', 'ai-dm-key');
      var keyBtn = el('button', 'pill-btn pill-btn-sm', '设置 API Key');
      keyBtn.type = 'button';
      keyBtn.addEventListener('click', function () { openKey(); });
      keyRow.append(keyBtn, el('span', 'text-muted', !hasKey ? '还没设置' : viaServer() ? '正在用本站自带的 AI' : '正在用你自己的 Key'));

      panel.replaceChildren(
        el('h3', 'dm-panel-title', 'AI 观众'),
        row('人数', counts),
        row('角色', chips),
        el('p', 'dm-hint', (prefs.roles ? '' : '自动：按影片类型（' + (genres.slice(0, 3).join(' / ') || '未知') + '）挑人。') +
          '现在出场：' + list.map(function (p) { return p.name + '（' + p.intro + '）'; }).join('、') + '。'),
        row('频率', segmented(core.RATES.map(function (r) { return [r[0], r[1]]; }), prefs.rate, function (v) { prefs.rate = v; changed(); })),
        el('p', 'dm-hint', '所有 AI 观众加起来约每分钟 ' + core.rateOf(prefs.rate) + ' 条；播放时每 ' + core.BATCH.window +
          ' 秒调用一次 Claude Opus 5.5，暂停时不调用' + (viaServer() ? '；用本站自带的 AI 时每次调用算一次当天的 AI 次数。' : '。')),
        row('防剧透', check('不剧透当前进度之后的内容', prefs.spoiler, function (v) { prefs.spoiler = v; changed(); })),
        row('看画面', check('把当前画面的截图发给 AI，弹幕更贴合此刻的剧情', prefs.shot, function (v) { prefs.shot = v; changed(); })),
        el('p', 'dm-hint', '想和 AI 观众聊：鼠标停在一条 AI 弹幕上它会停住，点一下就能回复，TA 会马上接着说；暂停着也能聊。'),
        el('h3', 'dm-panel-title', '显示'),
        row('不透明度', opacity),
        row('字号', segmented([['s', '小'], ['m', '标准'], ['l', '大']], prefs.size, function (v) { prefs.size = v; relayout(); })),
        row('速度', segmented([['slow', '慢'], ['normal', '标准'], ['fast', '快']], prefs.speed, function (v) { prefs.speed = v; changed(); })),
        row('显示区域', segmented(AREAS, prefs.area, function (v) { prefs.area = v; relayout(); })),
        row('角色名', check('弹幕前面显示是谁发的', prefs.names, function (v) { prefs.names = v; changed(); })),
        el('p', 'dm-hint', '这些只管 AI 弹幕，和普通弹幕的显示设置互不影响；两种弹幕会自动错开行，不叠在一起。'),
        el('h3', 'dm-panel-title', 'API Key'),
        row('Claude', keyRow)
      );
    }

    // ---------- 启动 ----------
    try { hasKey = !!localStorage.getItem('anthropic_api_key'); } catch (e) {}
    if (window.AI_SERVER === true) hasKey = true; // 本站自带 AI，不填 Key 也能用
    useEpisode();
    sync();
    buildSettings();
    loadCommon().then(function (c) {
      c.onKeyChange(function (has) {
        hasKey = has;
        sync();
        buildSettings();
        maybeRequest();
      });
    }).catch(function () {});
  };
})();
