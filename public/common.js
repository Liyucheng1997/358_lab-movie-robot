(function () {
  // ---------- 图片懒加载 ----------
  function loadImg(img) {
    if (img.dataset.src) {
      img.src = img.dataset.src;
      img.removeAttribute('data-src');
    }
  }
  function initLazy(root) {
    var imgs = (root || document).querySelectorAll('img.lazy[data-src]');
    if (!('IntersectionObserver' in window)) return imgs.forEach(loadImg);
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) {
          loadImg(e.target);
          io.unobserve(e.target);
        }
      });
    }, { rootMargin: '200px' });
    imgs.forEach(function (img) { io.observe(img); });
  }
  window.initLazy = initLazy;
  initLazy();

  // ---------- 播放历史（存在浏览器本地） ----------
  // 每部影片一条：{ id, title, cover, year, time, line, flag, index, epTitle, epCount, pos, dur }
  // line/flag 是上次的线路，index 是选集序号，pos/dur 是播放进度（秒）
  var KEY = 'play_history';
  var MAX = 100;
  function readHistory() {
    try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch (e) { return []; }
  }
  function writeHistory(list) {
    try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX))); } catch (e) {}
  }
  function finished(r) { return !!(r && r.dur && r.pos >= r.dur - 30); }
  window.WatchHistory = {
    read: readHistory,
    get: function (id) {
      return readHistory().filter(function (r) { return String(r.id) === String(id); })[0] || null;
    },
    // 合并写入并移到最前；进度高频更新，不改动列表顺序以外的其他影片
    update: function (id, patch) {
      var list = readHistory();
      var old = list.filter(function (r) { return String(r.id) === String(id); })[0] || { id: id };
      var rest = list.filter(function (r) { return r !== old; });
      rest.unshift(Object.assign({}, old, patch, { time: Date.now() }));
      writeHistory(rest);
    },
    remove: function (id) {
      writeHistory(readHistory().filter(function (r) { return String(r.id) !== String(id); }));
    },
    finished: finished,
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function clock(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    var two = function (n) { return (n < 10 ? '0' : '') + n; };
    return (h ? h + ':' + two(m) : m) + ':' + two(s);
  }
  window.formatClock = clock;

  function when(ts) {
    var d = new Date(ts), now = new Date();
    var day = 864e5;
    var start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var hm = (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
    if (ts >= start) return '今天 ' + hm;
    if (ts >= start - day) return '昨天 ' + hm;
    if (ts >= start - 6 * day) return Math.ceil((start - ts) / day) + ' 天前';
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  // 「第3集 · 看到 12:34」「已看完」等进度说明
  function progressText(r) {
    var ep = r.epCount > 1 && r.epTitle ? r.epTitle + ' · ' : '';
    if (r.pos == null) return '';
    if (finished(r)) return ep + '已看完';
    return ep + '看到 ' + clock(r.pos) + (r.dur ? ' / ' + clock(r.dur) : '');
  }

  function playHref(id) {
    var base = document.body.dataset.staticBase || '/';
    return base + 'play/' + esc(id) + (document.body.dataset.staticBase ? '/' : '');
  }

  function card(m, withMeta) {
    var pct = m.dur ? Math.min(100, Math.round(m.pos / m.dur * 100)) : 0;
    var text = progressText(m);
    return '<div class="col-xs-4 col-sm-3 col-md-2 item history-item" data-id="' + esc(m.id) + '"><a class="item" href="' + playHref(m.id) + '">' +
      '<div class="embed-responsive cover-wp"><img class="img-responsive" src="' + esc(m.cover) + '" alt="' + esc(m.title) + '">' +
      (pct ? '<span class="watch-progress" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' : '') + '</div>' +
      '<p>' + esc(m.title) + '</p>' +
      (text ? '<small class="history-meta">' + esc(text) + '</small>' : '') +
      (withMeta ? '<small class="history-meta history-sub">' + esc([m.line, when(m.time)].filter(Boolean).join(' · ')) + '</small>' : '') +
      '</a>' + (withMeta ? '<button type="button" class="rec-dislike history-remove" aria-label="删除这条记录" title="删除这条记录">×</button>' : '') + '</div>';
  }

  window.initPlay = function (record) {
    if (window.Rec) window.Rec.onPlayPage(record);
    // 保留上次的线路和进度，只更新影片信息和时间
    window.WatchHistory.update(record.id, { title: record.title, cover: record.cover, year: record.year });

    // 弹幕、AI 弹幕先初始化，才能收到线路自动选中时的选集事件
    if (window.initDanmaku) window.initDanmaku(record);
    if (window.initAiDanmaku) window.initAiDanmaku(record);
    if (window.initSources) window.initSources(record);
  };

  // 首页侧栏「继续观看」：只列没看完的，紧凑的一行一部
  window.renderContinue = function () {
    var box = document.getElementById('continue-watch');
    if (!box) return;
    var list = readHistory().filter(function (r) { return r.pos > 30 && !finished(r); }).slice(0, 4);
    if (!list.length) return;
    box.querySelector('.continue-list').innerHTML = list.map(function (m) {
      var pct = m.dur ? Math.min(100, Math.round(m.pos / m.dur * 100)) : 0;
      return '<li><a href="' + playHref(m.id) + '">' +
        '<img class="continue-cover" src="' + esc(m.cover) + '" alt="">' +
        '<span class="continue-body"><span class="continue-title">' + esc(m.title) + '</span>' +
        '<small class="continue-meta">' + esc(progressText(m)) + '</small>' +
        (pct ? '<span class="continue-bar" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' : '') +
        '</span></a></li>';
    }).join('');
    box.hidden = false;
  };

  window.renderHistory = function () {
    var box = document.getElementById('history-list');
    function draw() {
      var list = readHistory();
      if (!list.length) {
        box.innerHTML = '<p class="text-muted empty">暂无播放记录</p>';
        return;
      }
      box.innerHTML = '<div class="row list-wp">' + list.map(function (m) { return card(m, true); }).join('') + '</div>';
    }
    draw();
    box.addEventListener('click', function (e) {
      var btn = e.target.closest('.history-remove');
      if (!btn) return;
      window.WatchHistory.remove(btn.parentNode.dataset.id);
      draw();
    });
    if (document.body.dataset.staticBase) {
      fetch(document.body.dataset.staticBase + 'catalog.json').then(function (r) {
        if (!r.ok) throw new Error('目录加载失败');
        return r.json();
      }).then(function (catalog) {
        var covers = {};
        catalog.forEach(function (m) { covers[String(m.id)] = m.cover; });
        var list = readHistory().map(function (m) {
          if (covers[String(m.id)]) m.cover = covers[String(m.id)];
          return m;
        });
        writeHistory(list);
        draw();
      }).catch(function () {});
    }
    document.getElementById('clear-history').addEventListener('click', function () {
      if (confirm('确定清空播放历史吗？')) {
        writeHistory([]);
        draw();
      }
    });
  };

  // ---------- 榜单切换 ----------
  window.initBoardTabs = function () {
    var tabs = [].slice.call(document.querySelectorAll('.board-tabs a'));
    function show(id) {
      var tab = tabs.filter(function (a) { return a.hash === '#' + id; })[0] || tabs[0];
      tabs.forEach(function (a) {
        var on = a === tab;
        a.parentNode.classList.toggle('active', on);
        a.setAttribute('aria-selected', on);
        document.getElementById(a.getAttribute('aria-controls')).hidden = !on;
      });
      if (tab.scrollIntoView && tab.parentNode.parentNode.scrollWidth > tab.parentNode.parentNode.clientWidth) {
        tab.scrollIntoView({ block: 'nearest', inline: 'center' });
      }
    }
    tabs.forEach(function (a) {
      a.addEventListener('click', function (e) {
        e.preventDefault();
        history.replaceState(null, '', a.hash);
        show(a.hash.slice(1));
      });
    });
    window.addEventListener('hashchange', function () { show(location.hash.slice(1)); });
    show(location.hash.slice(1));
  };

  // ---------- 深浅色切换：手动选择存本地，否则跟随系统 ----------
  (function () {
    var root = document.documentElement;
    var media = window.matchMedia && matchMedia('(prefers-color-scheme: dark)');
    function saved() { try { return localStorage.getItem('theme'); } catch (e) { return null; } }
    document.querySelectorAll('.theme-toggle').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', next);
        try { localStorage.setItem('theme', next); } catch (e) {}
      });
    });
    if (media && media.addEventListener) media.addEventListener('change', function (e) {
      if (!saved()) root.setAttribute('data-theme', e.matches ? 'dark' : 'light');
    });
  })();

  // ---------- 播放器：点画面、按回车暂停 / 继续 ----------
  // 原生控件只有左下角的小按钮能暂停。电影播放页和电视直播页共用。
  // 点控件条（进度、音量、菜单）时 Chrome 不会把点击事件发给页面；Firefox、Safari 会发，所以画面底部这一条不算。
  var CONTROL_STRIP = 48;
  window.bindPlayToggle = function (video) {
    var wrap = video.parentElement;
    function toggle() {
      if (video.networkState === 0) return; // 还没有选线路 / 频道
      if (video.paused || video.ended) video.play().catch(function () {});
      else video.pause();
    }

    var down = null; // 按下那一刻的状态
    video.addEventListener('pointerdown', function (e) { down = { touch: e.pointerType === 'touch', paused: video.paused }; });
    video.addEventListener('click', function (e) {
      var d = down;
      down = null;
      if (e.button !== 0 || e.defaultPrevented) return;
      // 触屏上点一下是呼出控件，不当成暂停
      if (e.pointerType === 'touch' || (d && d.touch)) return;
      // 浏览器自己已经切换过了（比如点的是它自带的大播放按钮）
      if (d && d.paused !== video.paused) return;
      if (e.offsetY > video.clientHeight - CONTROL_STRIP) return;
      e.preventDefault(); // Firefox 自带「点画面暂停」，看到这里处理过了就不会再切一次
      toggle();
    });

    // 用鼠标点过播放器上的按钮（全屏、AI 弹幕）后把焦点还给画面，不然接下来按回车是再按一次那个按钮
    wrap.addEventListener('click', function (e) {
      if (e.detail > 0 && e.target.closest && e.target.closest('button')) video.focus({ preventScroll: true });
    });

    window.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.repeat || e.isComposing) return;
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      var t = e.target;
      // 焦点在播放器上、页面空白处才接管；全屏时焦点在别处也接管，但按钮、输入框、链接照常用回车
      if (t !== video && t !== document.body && t !== document.documentElement) {
        var full = document.fullscreenElement;
        if (!(full && full.contains(video))) return;
        if (t && t.closest && t.closest('a, button, input, textarea, select, summary, [contenteditable], [role=button]')) return;
      }
      if (video.networkState === 0) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    }, true);
  };

  window.fillSearch = function (q) {
    document.querySelectorAll('input[name=q]').forEach(function (i) { i.value = q; });
  };
})();
