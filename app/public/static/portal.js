// CBBL portal: small enhancements on top of server-rendered pages (the pages also work without this file).
(function () {
  "use strict";
  var root = document.documentElement;

  function expired(resp) {
    // Apache sends the browser to /login when the session has ended
    return resp.redirected && /\/login(\?|$)/.test(resp.url.replace(/^[a-z]+:\/\/[^/]+/, ""));
  }

  function gb(bytes) {
    var g = bytes / Math.pow(1024, 3);
    return g >= 10 ? g.toFixed(0) + " GB" : g >= 1 ? g.toFixed(1) + " GB" : (bytes / Math.pow(1024, 2)).toFixed(0) + " MB";
  }

  // light / dark
  document.addEventListener("click", function (e) {
    if (!e.target.closest("[data-theme-toggle]")) return;
    var next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
    root.setAttribute("data-theme", next);
    try { localStorage.setItem("cbbl-theme", next); } catch (err) { /* not remembered */ }
  });

  // whole table rows open the job
  document.addEventListener("click", function (e) {
    var tr = e.target.closest("tr[data-href]");
    if (tr && !e.target.closest("a, button, input, select, textarea") && !window.getSelection().toString()) {
      window.location.href = tr.getAttribute("data-href");
    }
  });

  // "Cancel job?" and similar: on the form, or on the button that sent it
  document.addEventListener("submit", function (e) {
    var msg = (e.submitter && e.submitter.getAttribute("data-confirm")) || e.target.getAttribute("data-confirm");
    if (msg && !window.confirm(msg)) e.preventDefault();
  });

  document.querySelectorAll("select[data-autosubmit]").forEach(function (s) {
    s.addEventListener("change", function () { s.form.submit(); });
  });

  // Copy buttons
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-copy]");
    if (!b) return;
    var src = document.querySelector(b.getAttribute("data-copy"));
    var text = !src ? "" : src.tagName === "TEXTAREA" ? src.value : src.textContent;
    var label = b.lastChild;
    function done() {
      b.classList.add("copied");
      label.textContent = "Copied";
      setTimeout(function () { b.classList.remove("copied"); label.textContent = "Copy"; }, 1500);
    }
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      try { if (document.execCommand("copy")) done(); } catch (err) { /* nothing to do */ }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  });

  // Regions that reload themselves: data-refresh="<url>" data-interval="<ms>"
  document.querySelectorAll("[data-refresh]").forEach(function (el) {
    var every = parseInt(el.getAttribute("data-interval"), 10) || 10000;
    var follow = el.getAttribute("data-scroll") === "end";
    if (follow) el.scrollTop = el.scrollHeight;
    // someone is typing in a form inside the region (e.g. a drain reason on Health): wait, don't wipe it
    function busy() {
      var a = document.activeElement;
      if (a && el.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
      return Array.prototype.some.call(el.querySelectorAll("input:not([type=hidden]), textarea"),
                                       function (i) { return i.value !== i.defaultValue; });
    }
    function tick() {
      if (document.hidden || busy()) { setTimeout(tick, every); return; }
      fetch(el.getAttribute("data-refresh"), { headers: { "X-Partial": "1" }, credentials: "same-origin", cache: "no-store" })
        .then(function (r) {
          if (expired(r)) { window.location.reload(); return null; }
          return r.ok ? r.text() : null;
        })
        .then(function (html) {
          if (html === null || html === undefined) return;
          var atEnd = follow && el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
          if (el.innerHTML !== html) el.innerHTML = html;
          if (atEnd) el.scrollTop = el.scrollHeight;
        })
        .catch(function () { /* try again next time */ })
        .then(function () { setTimeout(tick, every); });
    }
    setTimeout(tick, every);
  });

  // Job page: reload when the job's state changes (waiting -> running -> finished). The query string is dropped so
  // that "Job submitted." does not stay on the page.
  var watch = document.querySelector("[data-job-watch]");
  if (watch) {
    var stateUrl = watch.getAttribute("data-job-watch");
    var seen = watch.getAttribute("data-state");
    var every = seen === "PENDING" ? 5000 : 10000;
    var checkState = function () {
      if (document.hidden) { setTimeout(checkState, every); return; }
      fetch(stateUrl, { credentials: "same-origin", cache: "no-store" }).then(function (r) {
        if (expired(r)) { window.location.reload(); return null; }
        return r.ok ? r.json() : null;
      }).then(function (d) {
        if (d && d.state && d.state !== seen) { window.location.replace(window.location.pathname); return; }
        setTimeout(checkState, every);
      }).catch(function () { setTimeout(checkState, every * 2); });
    };
    setTimeout(checkState, every);
  }

  // Timeline: zoom (the − / + / Fit buttons, a trackpad pinch, Ctrl + mouse wheel), and "now" in view at the start.
  // views.py lays the chart out at the normal scale and gives every element its times (data-s/-e/-t, a bar's time
  // limit data-p), so it can be laid out again here at any scale from "the whole period on screen" to 4 times the
  // normal one. A zoom glides there over a few frames around its anchor (the pointer, or the middle of the chart);
  // bars keep their rows while it moves and are packed again (as views.py's pack_lanes) once it settles. This browser
  // remembers the zoom for the next visit.
  var tl = document.querySelector(".timeline[data-t0]");
  if (tl) (function () {
    var LANE = 30, STEPS = [1, 2, 3, 6, 12, 24], KEY = "cbbl-tl-zoom";
    var NORMAL = parseFloat(tl.getAttribute("data-pxh")) || 112, MAX = NORMAL * 4;   // px per hour
    var PINCH = 0.02;    // zoom per unit of a trackpad's wheel delta: a whole pinch (~100) is about 7 times
    var NOTCH = 1.5;     // a mouse wheel's notch, as the buttons
    var GLIDE = 0.4;     // the share of the way to the target zoom done each frame
    var num = function (el, name) { return parseInt(el.getAttribute(name), 10); };
    var all = function (sel) { return Array.prototype.slice.call(tl.querySelectorAll(sel)); };
    var t0 = num(tl, "data-t0"), t1 = num(tl, "data-t1"), now = num(tl, "data-now"), label = num(tl, "data-label") || 0;
    var hours = (t1 - t0) / 3600;
    var inner = tl.querySelector(".tl-inner");
    var box = document.querySelector(".tl-zoom");
    // every element and its times, read once
    var heads = all(".tl-all .tl-head, .tl-track");
    var marks = all(".tl-major[data-t], .tl-hour[data-t]").map(function (el) { return {el: el, t: num(el, "data-t")}; });
    var hourEls = all(".tl-hour[data-h]").map(function (el) { return {el: el, t: num(el, "data-t"), h: num(el, "data-h")}; });
    var firstHour = hourEls.length ? hourEls[0].h : 0;
    var days = all(".tl-day[data-s]").map(function (el) { return {el: el, s: num(el, "data-s"), e: num(el, "data-e")}; });
    var bands = all(".tl-band[data-s]").map(function (el) { return {el: el, s: num(el, "data-s"), e: num(el, "data-e")}; });
    var nows = all(".tl-now");
    // each row's bars, each with its time limit drawn right before it (views.py), in order of start
    var tracks = all(".tl-body, .tl-track").map(function (el) {
      return {el: el, top: el.classList.contains("tl-body") ? 12 : 6, lanes: 0,
              bars: Array.prototype.filter.call(el.children, function (b) {
                return b.classList.contains("tl-bar") && b.hasAttribute("data-s");
              }).map(function (b) {
                var plan = b.previousElementSibling;
                return {el: b, plan: plan && plan.classList.contains("tl-plan") ? plan : null, s: num(b, "data-s"),
                        e: num(b, "data-e"), p: b.hasAttribute("data-p") ? num(b, "data-p") : 0, lane: 0};
              }).sort(function (a, b) { return a.s - b.s; })};
    });

    var pxh = NORMAL, fit = false, room = tl.clientWidth;   // room: the chart's width, read before writing
    var fitPxh = function () { return Math.min(MAX, Math.max(0.01, (room - label) / hours)); };
    var minPxh = function () { return Math.min(fitPxh(), NORMAL); };
    var clamp = function (p) { return Math.min(MAX, Math.max(minPxh(), p)); };

    var pack = function (px) {
      tracks.forEach(function (tr) {
        var lanes = [], gap = 8 / px;
        tr.bars.forEach(function (b) {
          var lane = 0;
          while (lane < lanes.length && lanes[lane] + gap > b.s) lane++;
          lanes[lane] = Math.max(b.e, b.p, b.s + 60 / px);
          b.lane = lane;
        });
        tr.lanes = lanes.length;
      });
    };

    // lays the chart out at pxh; repack: put the bars into rows again (not while a zoom moves: rows would jump)
    var layout = function (repack) {
      var px = pxh / 3600;
      var X = function (t) { return Math.floor((t - t0) * px); };
      var width = X(t1);
      if (repack) pack(px);
      inner.style.width = (width + label) + "px";
      heads.forEach(function (el) { el.style.width = width + "px"; });
      marks.forEach(function (m) { m.el.style.left = X(m.t) + "px"; });
      var compact = pxh * 24 < 150;   // days too narrow for "Mon 14 December": "Mon 14"
      tl.classList.toggle("tl-compact", compact);
      days.forEach(function (d) {
        var left = X(d.s), w = X(d.e) - left;
        d.el.style.left = left + "px";
        d.el.style.width = w + "px";
        if (d.el.firstElementChild) d.el.firstElementChild.hidden = w < (compact ? 64 : 125);   // a part of a day
      });
      bands.forEach(function (b) {
        var left = X(Math.max(b.s, t0));
        b.el.style.left = left + "px";
        b.el.style.width = Math.max(2, X(Math.min(b.e, t1)) - left) + "px";
      });
      nows.forEach(function (el) { el.style.left = (X(now) + label) + "px"; });
      // hour labels and lines: every 1, 2, 3, 6, 12 or 24 hours, whichever leaves room for "00:00"
      var step = STEPS.filter(function (s) { return s * pxh >= 44; })[0] || 24;
      hourEls.forEach(function (m) { m.el.hidden = m.h % step !== 0 || X(m.t) + 44 > width; });   // not past the end
      tl.style.setProperty("--tl-grid", step * pxh + "px");
      tl.style.setProperty("--tl-grid-x", ((step - firstHour % step) % step) * pxh + "px");
      tracks.forEach(function (tr) {
        tr.bars.forEach(function (b) {
          var left = X(b.s), w = Math.max(4, X(Math.min(b.e, t1)) - left), y = tr.top + b.lane * LANE;
          b.el.style.left = left + "px";
          b.el.style.width = w + "px";
          b.el.style.top = y + "px";
          b.el.classList.toggle("tl-narrow", w < 24);
          if (b.plan) {
            b.plan.style.left = (left + w) + "px";
            b.plan.style.width = Math.max(0, X(Math.min(b.p, t1)) - X(Math.min(b.e, t1))) + "px";
            b.plan.style.top = y + "px";
          }
        });
        if (repack) tr.el.style.height = (tr.top === 12 ? Math.max(360, tr.lanes * LANE + 24)
                                                         : Math.max(1, tr.lanes) * LANE + 12) + "px";
      });
      if (box) {
        box.querySelector('[data-zoom="reset"]').textContent = Math.round(pxh / NORMAL * 100) + "%";
        box.querySelector('[data-zoom="in"]').disabled = pxh >= MAX - 0.01;
        box.querySelector('[data-zoom="out"]').disabled = pxh <= minPxh() + 0.01;
        box.querySelector('[data-zoom="fit"]').classList.toggle("btn-primary", fit);
      }
    };
    // a settled layout; with Fit, once more if it changed the room (more rows can bring the page's scroll bar)
    var settle = function () {
      room = tl.clientWidth;
      if (fit) pxh = fitPxh();
      layout(true);
      if (fit && tl.clientWidth !== room) { room = tl.clientWidth; pxh = fitPxh(); layout(true); }
      room = tl.clientWidth;
    };

    // a zoom on its way: the target scale, and the time that stays under the anchor (px from the chart's left edge)
    var target = pxh, wantFit = false, anchorT = 0, anchorX = 0, frame = 0, settled = 0;
    var edge = function () { return tl.getBoundingClientRect().left + tl.clientLeft + label; };
    var aim = function (p, toFit, clientX) {
      if (!frame) {   // a new zoom: its anchor (the pointer, or the middle of the chart)
        room = tl.clientWidth;
        var e = edge();
        anchorX = clientX === undefined ? (room - label) / 2 : Math.max(0, clientX - e);
        anchorT = t0 + (tl.scrollLeft + anchorX) / pxh * 3600;
      } else if (clientX !== undefined) {
        var x = Math.max(0, clientX - edge());   // the pointer moved during a pinch: keep the time now under it
        anchorT = t0 + (tl.scrollLeft + x) / pxh * 3600;
        anchorX = x;
      }
      wantFit = !!toFit;
      target = wantFit ? fitPxh() : clamp(p);
      fit = false;
      clearTimeout(settled);
      if (!frame) frame = requestAnimationFrame(step);
    };
    var step = function () {
      var r = target / pxh;
      pxh = Math.abs(Math.log(r)) < 0.004 ? target : pxh * Math.pow(r, GLIDE);
      fit = wantFit && pxh === target;
      layout(false);
      tl.scrollLeft = (anchorT - t0) / 3600 * pxh - anchorX;
      if (pxh !== target) { frame = requestAnimationFrame(step); return; }
      frame = 0;
      settled = setTimeout(function () {   // rows again, once nothing has moved for a moment
        settle();
        tl.scrollLeft = (anchorT - t0) / 3600 * pxh - anchorX;
        try { localStorage.setItem(KEY, fit ? "fit" : String(pxh)); } catch (err) { /* not remembered */ }
      }, 120);
    };
    // the scale a zoom is heading for (several wheel events can come before the next frame)
    var heading = function () { return frame ? target : pxh; };

    if (box) box.hidden = false;   // first: the buttons can make the page taller, and bring its scroll bar
    room = tl.clientWidth;
    var saved = null;
    try { saved = localStorage.getItem(KEY); } catch (err) { /* nothing remembered */ }
    if (saved === "fit") fit = true;
    else if (saved && parseFloat(saved) > 0) pxh = clamp(parseFloat(saved));
    settle();
    target = pxh;
    tl.scrollLeft = Math.max(0, (now - t0) / 3600 * pxh + label - tl.clientWidth * 0.55);

    if (box) {
      box.addEventListener("click", function (e) {
        var b = e.target.closest("[data-zoom]");
        if (!b) return;
        var what = b.getAttribute("data-zoom");
        if (what === "fit") aim(0, true);
        else aim(what === "in" ? heading() * NOTCH : what === "out" ? heading() / NOTCH : NORMAL);
      });
    }
    // a trackpad pinch arrives as Ctrl + wheel with small steps; a mouse wheel's notch as one big step (or lines)
    tl.addEventListener("wheel", function (e) {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (!e.deltaY) return;
      var notch = e.deltaMode !== 0 || Math.abs(e.deltaY) >= 50;
      var f = notch ? Math.pow(NOTCH, e.deltaY < 0 ? 1 : -1) : Math.exp(-e.deltaY * PINCH);
      aim(heading() * f, false, e.clientX);
    }, {passive: false});
    // Safari: a pinch comes as gesture events, with the scale since the gesture began
    var gestureStart = 0;
    tl.addEventListener("gesturestart", function (e) { e.preventDefault(); gestureStart = heading(); }, {passive: false});
    tl.addEventListener("gesturechange", function (e) {
      e.preventDefault();
      if (gestureStart) aim(gestureStart * Math.pow(e.scale, 2), false, e.clientX);
    }, {passive: false});
    tl.addEventListener("gestureend", function (e) { e.preventDefault(); gestureStart = 0; }, {passive: false});

    // a narrower or wider chart (the window, or the page's scroll bar coming after the first layout): Fit fits again
    var resized = 0;
    var onResize = function () {
      if (tl.clientWidth === room || frame) return;
      clearTimeout(resized);
      resized = setTimeout(function () {
        room = tl.clientWidth;
        if (fit || pxh < minPxh()) aim(pxh, fit);
        else layout(false);   // the buttons' limits
      }, 100);
    };
    if (window.ResizeObserver) new ResizeObserver(onResize).observe(tl);
    else window.addEventListener("resize", onResize);
  })();

  // Timeline, All nodes: a click on a bar shows its details (the bar's title says the same without JavaScript)
  var pop = null;
  var closePop = function () { if (pop) { pop.remove(); pop = null; } };
  var showPop = function (bar, x) {
    var d;
    try { d = JSON.parse(bar.getAttribute("data-tip")); } catch (err) { return; }
    closePop();
    pop = document.createElement("div");
    pop.className = "tl-pop";
    pop.setAttribute("role", "dialog");
    var title = document.createElement("div");
    title.className = "tl-pop-title";
    title.textContent = d.title;
    pop.appendChild(title);
    var dl = document.createElement("dl");
    dl.className = "kv";
    d.rows.forEach(function (row) {
      var dt = document.createElement("dt");
      var dd = document.createElement("dd");
      dt.textContent = row[0];
      dd.textContent = row[1];
      dl.appendChild(dt);
      dl.appendChild(dd);
    });
    pop.appendChild(dl);
    if (d.href) {
      var open = document.createElement("a");
      open.className = "btn btn-sm";
      open.href = d.href;
      open.textContent = "Open job page";
      pop.appendChild(open);
    }
    document.body.appendChild(pop);
    var r = bar.getBoundingClientRect();
    var left = Math.min(Math.max(8, (x === undefined ? r.left : x) - 20), window.innerWidth - pop.offsetWidth - 8);
    var top = r.bottom + 6;
    if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - pop.offsetHeight - 6);
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  };
  document.querySelectorAll(".tl-bar[data-tip]").forEach(function (b) { b.removeAttribute("title"); });
  document.addEventListener("click", function (e) {
    var bar = e.target.closest(".tl-bar[data-tip]");
    if (bar) { e.preventDefault(); showPop(bar, e.clientX); }
    else if (pop && !e.target.closest(".tl-pop")) closePop();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { closePop(); return; }
    var bar = e.target.closest && e.target.closest(".tl-bar[data-tip]");
    if (bar && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showPop(bar); }
  });
  window.addEventListener("scroll", closePop, true);   // also the timeline's sideways scroll
  window.addEventListener("resize", closePop);

  // New job: live equivalent command, field checks and script preview; a command typed into the equivalent command
  // box fills the form (the box is not rewritten while the user is in it)
  var form = document.querySelector("form[data-preview-url]");
  if (form) {
    var cmd = document.getElementById("cmd-text");
    var scriptCard = document.getElementById("script-card");
    var scriptText = document.getElementById("script-text");
    var touched = {};
    var timer = null;
    var cmdError = document.getElementById("cmd-error");
    var cmdNotes = document.getElementById("cmd-notes");
    var cmdOk = true;  // the box's text was understood (or written by the page)
    var fit = function () { cmd.style.height = "auto"; cmd.style.height = cmd.scrollHeight + 2 + "px"; };
    // A field showing a default (RAM from the CPUs, job name from the command) keeps following it until the user
    // types a value of their own: it is "following" while it still equals the value the page last filled in.
    // An emptied field gets the default back once the user leaves it (not while they are typing a new value).
    var follow = function (input, last, value) {
      if (!input || !last || value === undefined) return;
      var now = input.value.trim();
      if (now === last.value.trim() || (now === "" && document.activeElement !== input)) input.value = value;
      last.value = value;
    };
    var update = function (showAll) {
      fetch(form.getAttribute("data-preview-url"), {
        method: "POST", body: new URLSearchParams(new FormData(form)), credentials: "same-origin", cache: "no-store"
      }).then(function (r) {
        if (expired(r)) { window.location.reload(); return null; }
        return r.ok ? r.json() : null;
      }).then(function (d) {
        if (!d) return;
        if (document.activeElement !== cmd) { cmd.value = d.command; cmdOk = true; cmdError.textContent = ""; fit(); }
        scriptText.textContent = d.script;
        follow(form.elements.namedItem("mem"), form.elements.namedItem("mem_default"), d.mem_default);
        follow(form.elements.namedItem("name"), form.elements.namedItem("name_default"), d.name_default);
        form.querySelectorAll("[data-error-for]").forEach(function (el) {
          var name = el.getAttribute("data-error-for");
          var msg = (showAll || touched[name]) && d.errors[name] ? d.errors[name] : "";
          el.textContent = msg;
          el.parentElement.classList.toggle("has-error", !!msg);
        });
        if (showAll) {
          scriptCard.hidden = false;
          scriptCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }).catch(function () { /* the server check on Submit still applies */ });
    };
    var later = function (e) {
      if (e.target.name) touched[e.target.name] = true;
      cmdNotes.hidden = true;  // the notes were about the command, which the form now replaces
      clearTimeout(timer);
      timer = setTimeout(function () { update(false); }, 250);
    };
    form.addEventListener("input", later);
    form.addEventListener("change", later);
    var quickBox = form.querySelector("input[name=quick]");
    var timeInput = form.elements.namedItem("time");
    var normalTime = timeInput.value;
    if (quickBox) {  // a quick test may run at most the test maximum: switch the time limit, and back
      quickBox.addEventListener("change", function () {
        if (quickBox.checked) { normalTime = timeInput.value; timeInput.value = quickBox.getAttribute("data-quick-time"); }
        else { timeInput.value = normalTime; }
      });
    }
    var asked = 0;
    var fromCommand = function () {
      var n = ++asked;
      var body = new URLSearchParams({ text: cmd.value, workdir: form.elements.namedItem("workdir").value });
      fetch(cmd.getAttribute("data-from-command"), {
        method: "POST", body: body, credentials: "same-origin", cache: "no-store"
      }).then(function (r) {
        if (expired(r)) { window.location.reload(); return null; }
        return r.ok ? r.json() : null;
      }).then(function (d) {
        if (!d || n !== asked) return;  // a newer request is on its way
        cmdOk = !d.error;
        cmdError.textContent = d.error;
        cmdNotes.textContent = "";
        (d.notes || []).forEach(function (t) {
          var li = document.createElement("li");
          li.textContent = t;
          cmdNotes.appendChild(li);
        });
        cmdNotes.hidden = !(d.notes || []).length;
        if (d.error) return;
        Object.keys(d.values).forEach(function (name) {
          var el = form.elements.namedItem(name);
          if (!el) return;
          if (el.type === "checkbox") el.checked = !!d.values[name];
          else el.value = d.values[name];
          touched[name] = true;
        });
        if (!(quickBox && quickBox.checked)) normalTime = timeInput.value;
        update(false);
      }).catch(function () { /* the form keeps its values */ });
    };
    var cmdTimer = null;
    cmd.addEventListener("input", function () {
      fit();
      clearTimeout(cmdTimer);
      cmdTimer = setTimeout(function () { cmdTimer = null; fromCommand(); }, 400);
    });
    cmd.addEventListener("blur", function () {  // show the command as the form now has it, unless it was not understood
      if (cmdTimer) { clearTimeout(cmdTimer); cmdTimer = null; fromCommand(); } else if (cmdOk) { update(false); }
    });
    fit();
    var pv = form.querySelector("[data-preview]");
    if (pv) pv.addEventListener("click", function (e) { e.preventDefault(); update(true); });
    update(false);
  }

  // Running job: CPU and memory, sampled while the page is open
  var live = document.querySelector("[data-usage]");
  if (live) {
    var url = live.getAttribute("data-usage");
    var cpus = parseFloat(live.getAttribute("data-cpus")) || 1;
    var memMb = parseFloat(live.getAttribute("data-mem-mb")) || 0;
    var cpuText = live.querySelector("[data-cpu-text]");
    var memText = live.querySelector("[data-mem-text]");
    var cpuFill = live.querySelector(".cpu-meter .fill");
    var memFill = live.querySelector(".mem-meter .fill");
    var lineCpu = live.querySelector(".spark-cpu");
    var lineMem = live.querySelector(".spark-mem");
    var samples = [];
    var prev = null;
    var draw = function () {
      var n = samples.length;
      var pts = function (key) {
        var list = n === 1 ? [samples[0], samples[0]] : samples;
        return list.map(function (s, i) {
          var x = (i / (list.length - 1)) * 600;
          return x.toFixed(1) + "," + (118 - Math.min(1, s[key]) * 112).toFixed(1);
        }).join(" ");
      };
      lineCpu.setAttribute("points", pts("cpu"));
      lineMem.setAttribute("points", pts("mem"));
    };
    var poll = function () {
      fetch(url, { credentials: "same-origin", cache: "no-store" }).then(function (r) {
        if (expired(r)) { window.location.reload(); return null; }
        return r.ok ? r.json() : null;
      }).then(function (d) {
        if (!d) return;
        if (!d.running) {  // the state watcher above reloads the page
          cpuText.textContent = "the job is no longer running";
          return;
        }
        if (d.cpu_seconds === undefined) {
          cpuText.textContent = d.error ? "not available: " + d.error : "first measurement after about 30 s";
          memText.textContent = "";
          setTimeout(poll, 15000);
          return;
        }
        var avg = d.elapsed ? d.cpu_seconds / d.elapsed : 0;
        var rate = avg;
        if (prev && d.cpu_seconds > prev.cpu_seconds && d.t > prev.t) rate = (d.cpu_seconds - prev.cpu_seconds) / (d.t - prev.t);
        if (!prev || d.cpu_seconds !== prev.cpu_seconds) prev = { t: d.t, cpu_seconds: d.cpu_seconds };
        cpuText.textContent = avg.toFixed(1) + " of " + cpus + " CPUs busy on average (" + Math.round(avg / cpus * 100) + "%)";
        cpuFill.style.width = Math.min(100, avg / cpus * 100) + "%";
        var memFrac = memMb ? d.mem_bytes / (memMb * 1048576) : 0;
        memText.textContent = gb(d.mem_bytes) + " now · peak " + gb(d.peak_bytes) + (memMb ? " of " + gb(memMb * 1048576) : "");
        memFill.style.width = Math.min(100, memFrac * 100) + "%";
        samples.push({ cpu: rate / cpus, mem: memFrac });
        if (samples.length > 240) samples.shift();
        draw();
        setTimeout(poll, 15000);
      }).catch(function () { setTimeout(poll, 30000); });
    };
    poll();
  }
})();
