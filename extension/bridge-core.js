// Shared command implementation, loaded by BOTH the service worker
// (importScripts) and the offscreen document (<script src>).
//
// Keeping it in one file means the WebSocket path (offscreen) and the
// native-messaging path (service worker) answer commands identically.

var BridgeCore = (function () {
  'use strict';

  // CDP 版 eval：走 chrome.debugger 的 Runtime.evaluate，不受 page CSP 影响，
  // 且 10 秒硬超时（原来 executeScript 内部 55s、外层 server 更久 → 一律 40s 空等）。
  async function evalViaCdp(tabId, code, timeoutMs) {
    const r = await dbgSend(tabId, 'Runtime.evaluate', {
      expression: String(code),
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      timeout: Math.max(1000, timeoutMs || 10000),
    });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'eval exception';
      return { __error: String(msg).slice(0, 2000) };
    }
    const res = (r && r.result) || {};
    if (res.objectId) {
      return { __object: true, type: res.type, description: String(res.description || '').slice(0, 2000) };
    }
    const v = res.value;
    try {
      const s = JSON.stringify(v);
      // 2026-11-23：原来是 >256KB 直接报错（调用方只能看到失败，拿不到任何数据）。
      // 现在改成"截断 + 标记"，只有大到 2MB 才拒绝，免得一次整页对象把命令拖死。
      if (s && s.length > 200000) {
        if (s.length > 2000000) {
          return { __error: 'eval result too large (' + s.length + ' chars > 2MB); narrow the query' };
        }
        if (typeof v === 'string') {
          return v.slice(0, 150000) + '\n…[truncated ' + (v.length - 150000) + ' chars; narrow the query]';
        }
        return { __truncated: true, chars: s.length, note: 'Result too large and truncated; narrow the query', preview: s.slice(0, 150000) };
      }
    } catch { return String(v); }
    return v;
  }

  async function evalInTab(tabId, code, world) {
    let attached = false;
    try {
      await dbgAttach(tabId);
      attached = true;
    } catch (e) {
      // 已有别的调试器挂着 → 直接用；其它失败（权限/版本）回退到 executeScript
      if (!/already attached|Another debugger/i.test(String((e && e.message) || e))) {
        return await evalInTabScript(tabId, code, world);
      }
    }
    try {
      const v = await evalViaCdp(tabId, code, 10000);
      if (v && v.__error) throw new Error(v.__error);
      return v;
    } finally {
      if (attached && !wakeTimers.has(tabId)) dbgDetach(tabId);
    }
  }

  async function evalInTabScript(tabId, code, world) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [code],
      // MAIN world, not ISOLATED: injected code running in the extension's
      // isolated world is subject to the *extension* CSP, and MV3 forbids
      // unsafe-eval there. MAIN world is governed by the page's own CSP,
      // which most pages do not restrict.
      world: world || 'MAIN',
      // NOTE: this function is serialised into the page, so it cannot close
      // over anything from this file - serialize() is inlined on purpose.
      func: (code) => {
        const ser = (value) => {
          if (value === null || value === undefined) return value;
          if (typeof value === 'object') {
            if (value.__error) return value;
            if (value instanceof Element) {
              return {
                __element: true,
                tag: value.tagName,
                id: value.id || undefined,
                class: value.className || undefined,
                text: value.innerText?.slice(0, 500) || undefined,
                href: value.href || undefined,
                src: value.src || undefined,
              };
            }
            try {
              return JSON.parse(JSON.stringify(value));
            } catch {
              return String(value);
            }
          }
          return value;
        };
        try {
          // eslint-disable-next-line no-eval
          const value = eval(code);
          if (value instanceof Promise) {
            // 2026-10-15: 页内 Promise 永不 resolve 会堵死扩展命令循环
            // （executeScript 无限等）。加 55s 竞速超时，超时返回 __error，
            // 让调用方拿到明确失败而不是整条通道卡死。
            return Promise.race([
              value.then(ser),
              new Promise((res) => {
                setTimeout(() => res({ __error: 'eval timeout (55s): page promise never resolved' }), 55000);
              }),
            ]);
          }
          return ser(value);
        } catch (e) {
          return { __error: String(e?.message || e) };
        }
      },
    });
    if (result && result.__error) throw new Error(result.__error);
    return result;
  }

  async function typeInTab(tabId, selector, text, clear) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [String(selector || ''), text, clear !== false],
      func: (selector, text, clear) => {
        try {
          let el;
          if (/^e\d+$/.test(selector)) {
            // SAME filtering as snapshotInTab/clickInTab - refs are indices
            // into the filtered list (type used to be CSS-only only, which
            // dead-ended the snapshot->type flow on CSP pages).
            const els = document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [onclick]');
            const want = parseInt(selector.slice(1), 10);
            let n = 0;
            for (const e of els) {
              const r = e.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const t = (e.innerText || e.value || e.placeholder || e.getAttribute('aria-label') || '').trim().slice(0, 80);
              if (!t && e.tagName !== 'INPUT' && e.tagName !== 'BUTTON') continue;
              if (++n === want) { el = e; break; }
            }
          } else {
            el = document.querySelector(selector);
          }
          if (!el) return { __error: 'Element not found: ' + selector };
          if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) {
            return { __error: 'Element is not an input/textarea: ' + selector + ' (' + el.tagName + ')' };
          }
          el.focus();
          const proto = el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          if (clear) setter.call(el, '');
          setter.call(el, text);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, value: el.value };
        } catch (e) {
          return { __error: String((e && e.message) || e) };
        }
      },
    });
    if (result && result.__error) throw new Error(result.__error);
    return result;
  }

  // Fixed operations below deliberately do NOT go through evalInTab: they use
  // executeScript's `func` + `args` (same pattern as typeInTab), so the code
  // is serialised by the extension API itself and never runs through eval().
  // That makes them immune to strict page CSP (search engines, web IDEs, ...),
  // where the eval route dies with "unsafe-eval not allowed".

  async function textInTab(tabId) {
    // allFrames: pages whose app lives in a cross-origin iframe (Huawei Cloud
    // WebIDE) are invisible to a top-frame-only read; content scripts pierce
    // frames, so collect every frame that has text and join them.
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'ISOLATED',
      args: [],
      func: () => (document.body ? document.body.innerText : ''),
    });
    const parts = (results || [])
      .map((r) => (r && typeof r.result === 'string' ? r.result : ''))
      .filter((t) => t.trim().length > 0);
    const SEP = '\n----frame----\n';
    return { text: parts.join(SEP) };
  }

  async function snapshotInTab(tabId) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [],
      func: () => {
        try {
          // ── uid fingerprint ─────────────────────────────────────
          // Stable identifier, priority: id > name > data-testid > aria-label
          // > text-hash+DOM-path. Stateless: the uid itself is the lookup key
          // (resolveUidInTab reverses it with the same algorithm), so it never
          // lives in SW memory and survives the service worker dying mid-run.
          function h(s) {
            var x = 5381;
            for (var i = 0; i < s.length; i++) x = ((x << 5) + x + s.charCodeAt(i)) | 0;
            return (x >>> 0).toString(36);
          }
          function domPath(el) {
            var segs = [];
            var e = el;
            while (e && e !== document.documentElement) {
              var tag = e.tagName, n = 1, s = e;
              while (s.previousElementSibling) { s = s.previousElementSibling; if (s.tagName === tag) n++; }
              segs.unshift(tag + ':' + n);
              e = e.parentElement;
            }
            return segs.join('/');
          }
          function uidOf(el) {
            if (el.id) return 'id=' + el.id;
            var v;
            if ((v = el.getAttribute && el.getAttribute('name'))) return 'name=' + v;
            if ((v = el.getAttribute && el.getAttribute('data-testid'))) return 'dt=' + v;
            if ((v = el.getAttribute && el.getAttribute('aria-label'))) return 'al=' + v;
            var t = (el.innerText || el.value || '').trim().slice(0, 80);
            return 'tx=' + h(t) + '@' + domPath(el);
          }
          const els = document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [onclick]');
          const items = [];
          let ref = 0;
          for (const el of els) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            const text = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 80);
            if (!text && el.tagName !== 'INPUT' && el.tagName !== 'BUTTON') continue;
            items.push({
              ref: 'e' + (++ref),
              uid: uidOf(el),
              tag: el.tagName.toLowerCase(),
              type: el.type || undefined,
              text: text || undefined,
              id: el.id || undefined,
              class: el.className || undefined,
              href: el.href || undefined,
              placeholder: el.placeholder || undefined,
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              w: Math.round(rect.width),
              h: Math.round(rect.height),
            });
          }
          return items;
        } catch (e) {
          return { __error: String((e && e.message) || e) };
        }
      },
    });
    if (result && result.__error) throw new Error(result.__error);
    return result;
  }

  // 2026-11-22：优先"页面内合成点击"（element.click()，不挂调试器、不弹横幅）；
  // 只有"点了但页面没任何反应"且不是原生控件时，才退回真点击（CDP）。
  async function clickInTab(tabId, selector) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [String(selector || '')],
      func: (selector) => {
        try {
          let el;
          if (/^e\d+$/.test(selector)) {
            // MUST mirror snapshotInTab's filtering EXACTLY: refs are indices
            // into the *filtered* list (visible, then the text/INPUT/BUTTON
            // rule). Counting the raw visible list instead silently clicks
            // the wrong element - reproduced on modelscope (e22 snapshot=button,
            // click landed on an INPUT).
            const els = document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [onclick]');
            const want = parseInt(selector.slice(1), 10);
            let n = 0;
            for (const e of els) {
              const r = e.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const text = (e.innerText || e.value || e.placeholder || e.getAttribute('aria-label') || '').trim().slice(0, 80);
              if (!text && e.tagName !== 'INPUT' && e.tagName !== 'BUTTON') continue;
              if (++n === want) { el = e; break; }
            }
          } else {
            el = document.querySelector(selector);
          }
          if (!el) return { __error: 'Element not found: ' + selector };
          const native = /^(A|BUTTON|INPUT|SELECT|TEXTAREA|LABEL|SUMMARY)$/.test(el.tagName);
          window.__clickMut = 0;
          if (!window.__clickObs) {
            window.__clickObs = new MutationObserver((m) => { window.__clickMut += m.length; });
            try { window.__clickObs.observe(document.documentElement, { subtree: true, childList: true, attributes: true }); } catch (e) {}
          }
          el.click();
          return { ok: true, tag: el.tagName, native, cls: String(el.className || '').slice(0, 50), text: (el.innerText || '').slice(0, 50) };
        } catch (e) {
          return { __error: String((e && e.message) || e) };
        }
      },
    });
    if (result && result.__error) throw new Error(result.__error);
    if (result.native) return { ...result, via: 'synthetic' };
    // 非原生控件：等 220ms 看页面有没有任何 DOM 反应；没有就退回真点击
    await new Promise((r) => setTimeout(r, 220));
    let mut = 0;
    try {
      const [{ result: n }] = await chrome.scripting.executeScript({
        target: { tabId }, world: 'ISOLATED', func: () => (typeof window.__clickMut === 'number' ? window.__clickMut : 0),
      });
      mut = n || 0;
    } catch (e) {}
    if (mut > 0) return { ...result, via: 'synthetic' };
    try {
      const pos = await locateInTab(tabId, selector);
      await dbgAttach(tabId);
      try {
        const common = { x: pos.x, y: pos.y, button: 'left', clickCount: 1 };
        await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
        await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...common });
      } finally { dbgDetachSoon(tabId); }
      return { ...result, via: 'real-fallback', real: true, x: pos.x, y: pos.y };
    } catch (e) {
      return { ...result, via: 'synthetic', note: 'fallback failed: ' + String(e && e.message || e) };
    }
  }

  async function scrollInTab(tabId, selector, dx, dy) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [selector || null, dx | 0, dy | 0],
      func: (selector, dx, dy) => {
        try {
          if (selector) {
            const el = document.querySelector(selector);
            if (!el) return { __error: 'Element not found: ' + selector };
            el.scrollBy(dx, dy);
          } else {
            window.scrollBy(dx, dy);
          }
          return { ok: true };
        } catch (e) {
          return { __error: String((e && e.message) || e) };
        }
      },
    });
    if (result && result.__error) throw new Error(result.__error);
    return result;
  }

  // ── Real input via CDP (chrome.debugger) ─────────────────────────────
  //
  // el.click() produces an untrusted event (isTrusted=false). antd5 modals -
  // and any component listening for real pointer sequences - ignore them
  // silently (it used to answer {"ok":true} while the dialog stayed open).
  // The only clean
  // cure is chrome.debugger: Input.dispatchMouseEvent/KeyEvent are trusted
  // by the page. Cost: the debugger infobar ("正在调试此浏览器" / "Start debugging
  // this browser") shows while attached, so attach -> act -> detach, always.

  function dbgAttach(tabId) {
    const pend = detachTimers.get(tabId);
    if (pend) { clearTimeout(pend); detachTimers.delete(tabId); }
    if (dbgOn.has(tabId)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      chrome.debugger.attach({ tabId }, '1.3', () => {
        const e = chrome.runtime.lastError;
        if (!e) { dbgOn.add(tabId); resolve(); return; }
        if (/already attached|Another debugger/i.test(String(e.message || ''))) { dbgOn.add(tabId); resolve(); return; }
        reject(new Error('debugger attach: ' + e.message));
      });
    });
  }

  function dbgDetach(tabId) {
    dbgOn.delete(tabId);
    try {
      chrome.debugger.detach({ tabId }, () => void chrome.runtime.lastError);
    } catch {}
  }

  function dbgSend(tabId, method, params) {
    return new Promise((resolve, reject) => {
      chrome.debugger.sendCommand({ tabId }, method, params || {}, (r) => {
        const e = chrome.runtime.lastError;
        e ? reject(new Error(e.message)) : resolve(r);
      });
    });
  }

  // 2026-11-22：每次 attach/detach 都会让 Edge 顶上"正在调试此浏览器"信息条闪现，
  // 页面被顶得上下跳（老板原话：窗口一直上下抖动）。
  // 改成：一串动作只 attach 一次，最后一个动作后 1.2 秒再 detach。
  const detachTimers = new Map();
  const dbgOn = new Set();
  function dbgDetachSoon(tabId, ms) {
    if (wakeTimers.has(tabId)) return; // wake 保活由它自己释放
    const prev = detachTimers.get(tabId);
    if (prev) clearTimeout(prev);
    detachTimers.set(tabId, setTimeout(() => {
      detachTimers.delete(tabId);
      try { dbgDetach(tabId); } catch {}
    }, ms || 1200));
  }

  function withTimeout(p, ms, what) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout after ' + ms + 'ms: ' + what)), ms);
      p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  // ── 后台保活：Edge 最小化/被遮挡时的"假前台" ───────────────────────
  //
  // 窗口最小化后 Chromium 会把渲染进程降频甚至冻结：定时器变 1 分钟一跳、
  // rAF 停摆，executeScript 会卡到超时（实测 browser_eval 直接超时）。
  // CDP 的 Emulation.setFocusEmulationEnabled 让页面以为自己在前台，
  // Page.setWebLifecycleState('active') 再把它从 frozen 拉回来。
  // 代价：attach 期间标签顶部有"正在调试此浏览器"黄条；所以要能 rest 掉。
  const wakeTimers = new Map();

  async function wakeTab(tabId, keepMs) {
    try {
      await dbgAttach(tabId);
    } catch (e) {
      // 已经挂着（比如 click_real 正在用）就当成功；其他错误照抛
      if (!/already attached|Another debugger/i.test(String((e && e.message) || e))) throw e;
    }
    try { await dbgSend(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch {}
    try { await dbgSend(tabId, 'Page.setWebLifecycleState', { state: 'active' }); } catch {}
    const prev = wakeTimers.get(tabId);
    if (prev) clearTimeout(prev);
    const ms = Number(keepMs) || 0;
    if (ms > 0) {
      const t = setTimeout(() => {
        wakeTimers.delete(tabId);
        try { dbgDetach(tabId); } catch {}
      }, ms);
      wakeTimers.set(tabId, t);
    }
    return { ok: true, tabId, keepMs: ms };
  }

  function restTab(tabId) {
    const t = wakeTimers.get(tabId);
    if (t) { clearTimeout(t); wakeTimers.delete(tabId); }
    dbgDetach(tabId);
    return { ok: true, tabId };
  }

  // 最小化窗口时 captureVisibleTab 会拍到别的窗口/黑屏，改走 CDP 直接渲染。
  // opts: {format:'png'|'jpeg', quality:30-90, maxWidth:像素上限} —— 默认 jpeg q70、宽 ≤1280，省流量。
  async function shotCdp(tabId, opts) {
    const o = opts || {};
    const attach = async () => {
      try {
        await dbgAttach(tabId);
      } catch (e) {
        // 已经挂着（wake 保活或 click_real）就直接用，不重复 attach
        if (!/already attached|Another debugger/i.test(String((e && e.message) || e))) throw e;
      }
      // 2026-11-22 实测补充：窗口最小化时"当前激活"的那个页签抓帧会一直等到超时
      // （Gemini 页 40s 无响应，同一时刻另外三个后台页签 0.3–0.8s 正常）。
      // 先按 wake 的做法把渲染进程拽回前台生命周期，再抓帧。
      try { await dbgSend(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch {}
      try { await dbgSend(tabId, 'Page.setWebLifecycleState', { state: 'active' }); } catch {}
    };
    const capture = async (mode) => {
      const fmt = o.format === 'png' ? 'png' : 'jpeg';
      // mode.surface=false：窗口最小化时"当前激活的那个页签"拿不到合成帧，
      // fromSurface:true 会一直等到超时（实测 50s 不返回），切到渲染进程侧抓帧。
      const params = { format: fmt, fromSurface: true, captureBeyondViewport: !!mode.beyond };
      if (fmt === 'jpeg') params.quality = Math.max(30, Math.min(90, o.quality || 70));
      if (o.fullPage && !mode.noClip) {
        // 整页渲染：浏览器窗口小／最小化也能拿到完整版面（captureBeyondViewport 不吃合成帧）。
        try {
          const m = await dbgSend(tabId, 'Page.getLayoutMetrics');
          const cs = (m && m.cssContentSize) || {};
          const w = Math.round(cs.width || 0), h = Math.round(cs.height || 0);
          if (w > 0 && h > 0) {
            const cap = o.maxWidth || 1280;
            params.captureBeyondViewport = true;
            params.clip = { x: 0, y: 0, width: w, height: Math.min(h, 4000), scale: w > cap ? cap / w : 1 };
          }
        } catch (e2) { /* 拿不到版面就退回视口 */ }
      } else if (o.maxWidth && !mode.noClip) {
        try {
          const m = await dbgSend(tabId, 'Page.getLayoutMetrics');
          const vp = (m && (m.cssLayoutViewport || m.layoutViewport)) || {};
          const w = Math.round(vp.clientWidth || 0), h = Math.round(vp.clientHeight || 0);
          if (w > 0 && h > 0 && w > o.maxWidth) {
            params.clip = { x: 0, y: 0, width: w, height: h, scale: o.maxWidth / w };
          }
        } catch (e2) { /* 拿不到视口就整张 */ }
      }
      let quality = fmt === 'jpeg' ? Math.max(30, Math.min(90, o.quality || 70)) : 0;
      let best = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (fmt === 'jpeg') params.quality = quality;
        const r = await dbgSend(tabId, 'Page.captureScreenshot', params);
        if (!r || !r.data) throw new Error('captureScreenshot returned no data');
        best = r.data;
        const approx = best.length * 0.75;
        if (fmt !== 'jpeg' || approx <= 250 * 1024 || quality <= 35) break;
        quality = quality > 50 ? 50 : 35;
      }
      return { dataUrl: 'data:image/' + fmt + ';base64,' + best, via: 'cdp', format: fmt, quality };
    };
    await attach();
    if (o.vw || o.vh) {
      // 评审用：按指定视口渲染（不改老板窗口大小）。UI 多是 100vh 自适应，窗口小就没法看。
      try {
        await dbgSend(tabId, 'Emulation.setDeviceMetricsOverride', {
          width: Math.max(320, Math.round(o.vw || 1600)),
          height: Math.max(240, Math.round(o.vh || 1000)),
          deviceScaleFactor: 1,
          mobile: false,
        });
        await new Promise((r) => setTimeout(r, 350));
      } catch (e) { /* 视口模拟失败就按实际窗口拍 */ }
    }
    // 判据（2026-11-22 实测）：窗口最小化时，只有"该窗口当前激活的那个页签"拿不到合成帧，
    // fromSurface:true 会一直等到超时；同一窗口的后台页签照常 0.8–2s 出图。
    let activeInMinimized = false;
    try {
      const t = await chrome.tabs.get(tabId);
      const w = await chrome.windows.get(t.windowId);
      activeInMinimized = !!(t && t.active && w && w.state === 'minimized');
    } catch {}
    try {
      if (activeInMinimized && !o.fullPage) throw new Error('active tab in minimized window - skip fromSurface');
      return await withTimeout(capture({ surface: true, noClip: false }), 5000, 'capture fromSurface');
    } catch (e) {
      // 两类失败都走同一条补救：① 调试会话状态坏了（Detached while handling command）
      // ② 最小化窗口的"当前激活页签"等不到合成帧（超时）。
      // fromSurface:false 被 Edge 直接拒绝（"Only screenshots from surface are allowed."），
      // 所以第二枪用 fromSurface:true + captureBeyondViewport:true（按文档渲染整页，不等合成帧）。
      dbgDetachSoon(tabId);
      await new Promise((r) => setTimeout(r, 200));
      await attach();
      return await withTimeout(capture({ noClip: true, beyond: true }), 6000, 'capture beyondViewport');
    } finally {
      if (o.vw || o.vh) { try { await dbgSend(tabId, 'Emulation.clearDeviceMetricsOverride'); } catch {} }
      if (!wakeTimers.has(tabId)) dbgDetach(tabId);
    }
  }

  // Resolve an eN ref / CSS selector to the element's centre in *viewport*
  // coordinates (what Input.dispatchMouseEvent wants). Same filtering rules
  // as snapshotInTab - refs stay consistent across all three.
  async function locateInTab(tabId, selector) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [String(selector || '')],
      func: (selector) => {
        try {
          let el;
          if (/^e\d+$/.test(selector)) {
            const els = document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [onclick]');
            const want = parseInt(selector.slice(1), 10);
            let n = 0;
            for (const e of els) {
              const r = e.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const t = (e.innerText || e.value || e.placeholder || e.getAttribute('aria-label') || '').trim().slice(0, 80);
              if (!t && e.tagName !== 'INPUT' && e.tagName !== 'BUTTON') continue;
              if (++n === want) { el = e; break; }
            }
          } else {
            el = document.querySelector(selector);
          }
          if (!el) return { __error: 'Element not found: ' + selector };
          const r = el.getBoundingClientRect();
          return {
            x: Math.round(r.x + r.width / 2),
            y: Math.round(r.y + r.height / 2),
            tag: el.tagName,
            text: (el.innerText || '').trim().slice(0, 50),
          };
        } catch (e) {
          return { __error: String((e && e.message) || e) };
        }
      },
    });
    if (result && result.__error) throw new Error(result.__error);
    return result;
  }

  async function clickRealInTab(tabId, selector) {
    // "x,y" = raw viewport coordinates, for buttons no selector/ref can reach
    // (e.g. Huawei Cloud's login button is a styled div outside the snapshot
    // selector list). Anything else goes through the normal resolution.
    const coord = /^\s*(\d{1,5})\s*,\s*(\d{1,5})\s*$/.exec(String(selector || ''));
    const pos = coord
      ? { x: Number(coord[1]), y: Number(coord[2]), tag: '(coords)', text: '' }
      : await locateInTab(tabId, selector);
    await dbgAttach(tabId);
    try {
      const common = { x: pos.x, y: pos.y, button: 'left', clickCount: 1 };
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...common });
    } finally {
      dbgDetachSoon(tabId);
    }
    return { ok: true, real: true, x: pos.x, y: pos.y, tag: pos.tag, text: pos.text };
  }

  const KEY_DEFS = {
    Escape:     { key: 'Escape',     code: 'Escape',     windowsVirtualKeyCode: 27 },
    Enter:      { key: 'Enter',      code: 'Enter',      windowsVirtualKeyCode: 13 },
    Tab:        { key: 'Tab',        code: 'Tab',        windowsVirtualKeyCode: 9 },
    Backspace:  { key: 'Backspace',  code: 'Backspace',  windowsVirtualKeyCode: 8 },
    ArrowDown:  { key: 'ArrowDown',  code: 'ArrowDown',  windowsVirtualKeyCode: 40 },
    ArrowUp:    { key: 'ArrowUp',    code: 'ArrowUp',    windowsVirtualKeyCode: 38 },
    ArrowLeft:  { key: 'ArrowLeft',  code: 'ArrowLeft',  windowsVirtualKeyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  };

  async function keyRealInTab(tabId, key) {
    const def = KEY_DEFS[key];
    if (!def) {
      throw new Error('unsupported key: ' + key + ' (supported: ' + Object.keys(KEY_DEFS).join(', ') + ')');
    }
    await dbgAttach(tabId);
    try {
      await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...def });
      await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...def });
    } finally {
      dbgDetachSoon(tabId);
    }
    return { ok: true, real: true, key };
  }

  // type_real: insert text into whatever has focus via CDP Input.insertText
  // (works on xterm/warp-style web terminals where browser_type can't reach),
  // optionally submitting with a real Enter.
  async function typeRealInTab(tabId, text, submit) {
    await dbgAttach(tabId);
    try {
      await dbgSend(tabId, 'Input.insertText', { text: String(text || '') });
      if (submit) {
        const def = KEY_DEFS.Enter;
        await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...def });
        await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...def });
      }
    } finally {
      dbgDetachSoon(tabId);
    }
    return { ok: true, real: true, typed: String(text || '').length, submitted: !!submit };
  }

  // ── wait_for: single lightweight probe (polling loop lives in server.js) ──
  // The probe is injected as an ISOLATED-world func (CSP-immune) - it must
  // never go through evalInTab's MAIN eval, which dies on pages whose CSP
  // lacks unsafe-eval.
  async function probeInTab(tabId, kind, value) {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'ISOLATED',
      args: [String(kind || ''), String(value == null ? '' : value)],
      func: (kind, value) => {
        try {
          if (kind === 'text') {
            return { matched: !!(document.body && document.body.innerText.includes(value)) };
          }
          if (kind === 'selector') {
            const el = document.querySelector(value);
            const r = el ? el.getBoundingClientRect() : { width: 0 };
            return { matched: !!el && r.width > 0 };
          }
          return { __error: 'unknown probe kind: ' + kind };
        } catch (e) {
          return { __error: String((e && e.message) || e) };
        }
      },
    });
    // a hit in ANY frame counts (matches textInTab's allFrames semantics)
    for (const r of results || []) {
      if (r && r.result && r.result.__error) throw new Error(r.result.__error);
      if (r && r.result && r.result.matched) return { matched: true };
    }
    return { matched: false };
  }

  // ── uid reverse lookup (same algorithm as snapshotInTab's uidOf) ──────
  // Searches the whole DOM, not just the snapshot whitelist - which is how it
  // reaches whitelist-excluded elements like terminal containers.
  async function resolveUidInTab(tabId, uid) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [String(uid || '')],
      func: (uid) => {
        try {
          function h(s) {
            var x = 5381;
            for (var i = 0; i < s.length; i++) x = ((x << 5) + x + s.charCodeAt(i)) | 0;
            return (x >>> 0).toString(36);
          }
          function visible(el) {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }
          function centre(el) {
            const r = el.getBoundingClientRect();
            return {
              x: Math.round(r.x + r.width / 2),
              y: Math.round(r.y + r.height / 2),
              tag: el.tagName,
              text: ((el.innerText || el.value || '') + '').trim().slice(0, 50),
            };
          }
          function findByAttr(attr, val) {
            const list = document.querySelectorAll('[' + attr + ']');
            for (const el of list) {
              if (el.getAttribute(attr) === val) return el;
            }
            return null;
          }
          function walkPath(root, segs) {
            let el = root;
            for (const seg of segs) {
              const m = /^([A-Za-z0-9]+):(\d+)$/.exec(seg);
              if (!m) return null;
              let k = 0, found = null;
              for (const c of el.children) {
                if (c.tagName === m[1].toUpperCase()) { if (++k === Number(m[2])) { found = c; break; } }
              }
              if (!found) return null;
              el = found;
            }
            return el;
          }

          let el = null;
          if (uid.startsWith('id=')) {
            el = document.getElementById(uid.slice(3));
          } else if (uid.startsWith('name=')) {
            el = findByAttr('name', uid.slice(5));
          } else if (uid.startsWith('dt=')) {
            el = findByAttr('data-testid', uid.slice(3));
          } else if (uid.startsWith('al=')) {
            el = findByAttr('aria-label', uid.slice(3));
          } else if (uid.startsWith('tx=')) {
            const at = uid.indexOf('@');
            const want = uid.slice(3, at);
            const segs = uid.slice(at + 1).split('/');
            el = walkPath(document.documentElement, segs);
            if (el) {
              const t = (el.innerText || el.value || '').trim().slice(0, 80);
              if (h(t) !== want) el = null; // path intact but text changed -> fall back to whole-DOM search
            }
            if (!el) {
              for (const c of document.querySelectorAll('*')) {
                const t = (c.innerText || c.value || '').trim().slice(0, 80);
                if (t && h(t) === want && visible(c)) { el = c; break; }
              }
            }
          } else {
            return { __error: 'bad uid prefix: ' + uid.slice(0, 12) };
          }
          if (!el) return { __error: 'uid not found: ' + uid.slice(0, 60), __reason: 'not_found' };
          if (!visible(el)) return { __error: 'uid element exists but not visible: ' + uid.slice(0, 60), __reason: 'not_visible' };
          return centre(el);
        } catch (e) {
          return { __error: String((e && e.message) || e) };
        }
      },
    });
    if (result && result.__error) throw new Error(result.__error);
    return result;
  }

  async function clickByUidInTab(tabId, uid) {
    const t0 = Date.now();
    const pos = await resolveUidInTab(tabId, uid);
    await dbgAttach(tabId);
    try {
      const common = { x: pos.x, y: pos.y, button: 'left', clickCount: 1 };
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...common });
    } finally {
      dbgDetachSoon(tabId);
    }
    return { ok: true, real: true, uid, x: pos.x, y: pos.y, tag: pos.tag, text: pos.text, waitedMs: Date.now() - t0 };
  }

  async function typeByUidInTab(tabId, uid, text, submit) {
    const t0 = Date.now();
    const pos = await resolveUidInTab(tabId, uid);
    // Real click first to grab focus - the root cure for "typed:N returned ok
    // but nothing landed": focus only exists after a real click.
    await dbgAttach(tabId);
    try {
      const common = { x: pos.x, y: pos.y, button: 'left', clickCount: 1 };
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
      await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...common });
      await dbgSend(tabId, 'Input.insertText', { text: String(text || '') });
      if (submit) {
        const def = KEY_DEFS.Enter;
        await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...def });
        await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...def });
      }
    } finally {
      dbgDetachSoon(tabId);
    }
    return { ok: true, real: true, uid, typed: String(text || '').length, submitted: !!submit, x: pos.x, y: pos.y, tag: pos.tag, text: pos.text, waitedMs: Date.now() - t0 };
  }

  function serialize(value) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'object') {
      if (value.__error) return value;
      if (value instanceof Element) {
        return {
          __element: true,
          tag: value.tagName,
          id: value.id || undefined,
          class: value.className || undefined,
          text: value.innerText?.slice(0, 500) || undefined,
          href: value.href || undefined,
          src: value.src || undefined,
        };
      }
      try {
        return JSON.parse(JSON.stringify(value));
      } catch {
        return String(value);
      }
    }
    return value;
  }

  async function screenshotTab(tabId) {
    let windowId = null;
    try {
      let tab = null;
      if (tabId != null) tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        const actives = await chrome.tabs.query({ active: true });
        tab = actives.find((t) => /^https?:/.test(t.url || '')) || actives[0] || null;
      }
      windowId = tab?.windowId ?? null;
    } catch {}
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    return { dataUrl };
  }

  // msg: { method|cmd, params|arg }
  async function handleCommand(msg) {
    const method = msg.method || msg.cmd;
    const p = msg.params || msg.arg || {};
    switch (method) {
      case 'list_tabs':
        return await chrome.tabs.query({});

      case 'get_tab':
        return await chrome.tabs.get(p.tabId);

      case 'navigate':
        return await chrome.tabs.update(p.tabId, { url: p.url });

      case 'new_tab':
      case 'open':
        // 2026-11-22: 默认后台开（active:false），不抢老板当前页签；要前台显式传 active:true。
        return [await chrome.tabs.create({ url: p.url || 'about:blank', active: p.active === true })];

      case 'close_tab':
      case 'close':
        return await chrome.tabs.remove(p.tabId);

      case 'activate': {
        await chrome.tabs.update(p.tabId, { active: true });
        const tab = await chrome.tabs.get(p.tabId);
        try {
          await chrome.windows.update(tab.windowId, { focused: true });
        } catch {}
        return { ok: true };
      }

      case 'focus_win': {
        const win = await chrome.windows.getLastFocused({});
        if (win && win.id !== undefined) {
          await chrome.windows.update(win.id, { focused: true });
        }
        return { ok: true, windowId: win?.id ?? null };
      }

      case 'eval':
        return { value: await evalInTab(p.tabId, p.expr || p.code, p.world) };

      case 'text':
        return await textInTab(p.tabId);

      case 'snapshot':
        return await snapshotInTab(p.tabId);

      case 'click':
        return await clickInTab(p.tabId, p.selector);

      case 'click_real':
        return await clickRealInTab(p.tabId, p.selector);

      case 'key':
        return await keyRealInTab(p.tabId, p.key);

      case 'type_real':
        return await typeRealInTab(p.tabId, p.text, p.submit);

      case 'locate':
        return await locateInTab(p.tabId, p.selector);

      case 'scroll':
        return await scrollInTab(p.tabId, p.selector, p.dx, p.dy);

      case 'type':
        return await typeInTab(p.tabId, p.selector, p.text, p.clear);

      case 'screenshot':
      case 'shot': {
        try {
          const { dataUrl } = await screenshotTab(p.tabId);
          return { data: dataUrl.replace(/^data:image\/\w+;base64,/, ''), dataUrl };
        } catch (e) {
          // 最小化/被遮挡时 captureVisibleTab 会失败或拍到别处 → CDP 兜底
          const r = await shotCdp(p.tabId);
          return { data: r.dataUrl.replace(/^data:image\/\w+;base64,/, ''), dataUrl: r.dataUrl, via: 'cdp-fallback', captureError: String((e && e.message) || e) };
        }
      }

      case 'shot_cdp':
        return await shotCdp(p.tabId, p.opts);

      case 'wake':
        return await wakeTab(p.tabId, p.keepMs);

      case 'rest':
        return restTab(p.tabId);

      case 'cookies': {
        // Names/domains only - cookie VALUES never leave the extension.
        const all = await chrome.cookies.getAll({ url: p.url || p.domain });
        return (all || []).map((c) => ({ name: c.name, domain: c.domain, path: c.path }));
      }

      case 'probe':
        return await probeInTab(p.tabId, p.kind, p.value);

      case 'click_by_uid':
        return await clickByUidInTab(p.tabId, p.uid);

      case 'type_by_uid':
        return await typeByUidInTab(p.tabId, p.uid, p.text, p.submit);

      case 'ping': {
        let v = 'unknown';
        try { v = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || v; } catch {}
        return { ok: true, version: v };
      }

      // Self-reload: the AI equivalent of clicking the extension card's Reload
      // edge://extensions - which we cannot do directly because chrome://
      // pages refuse script injection. The service worker dies mid-call, so
      // the caller should treat "connection dropped right after this" as
      // SUCCESS and just re-poll a few seconds later.
      case 'reload_self':
        setTimeout(() => chrome.runtime.reload(), 200);
        return { ok: true, reloading: true };

      default:
        throw new Error('Unknown method: ' + method);
    }
  }

  return { handleCommand, evalInTab, typeInTab, textInTab, snapshotInTab, clickInTab, clickRealInTab, keyRealInTab, typeRealInTab, locateInTab, scrollInTab, screenshotTab, probeInTab, resolveUidInTab, clickByUidInTab, typeByUidInTab, serialize };
})();

if (typeof self !== 'undefined') self.BridgeCore = BridgeCore;
