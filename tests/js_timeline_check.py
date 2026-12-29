"""Browser check of the Timeline's zoom (fake Slurm): the buttons, Fit, the limits, Ctrl + mouse wheel, the zoom kept
for the next visit, a trackpad pinch, and after each step bars where their times say and no two bars of a row on top of each other.
Run like screenshot.py:
  QT_QPA_PLATFORM=offscreen QT_QUICK_BACKEND=software QTWEBENGINE_DISABLE_SANDBOX=1 \\
      /apps/application/anaconda3/bin/python -I tests/js_timeline_check.py
"""
import json
import os
import sys
import tempfile
import threading
from wsgiref.simple_server import WSGIRequestHandler, make_server

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "app"))
sys.path.insert(0, HERE)

import fakeslurm  # noqa: E402
from cbbl import web  # noqa: E402

from PyQt5.QtCore import QCoreApplication, Qt, QTimer, QUrl  # noqa: E402

QCoreApplication.setAttribute(Qt.AA_UseSoftwareOpenGL)
QCoreApplication.setAttribute(Qt.AA_ShareOpenGLContexts)
from PyQt5.QtWebEngineWidgets import QWebEngineView  # noqa: E402
from PyQt5.QtWidgets import QApplication  # noqa: E402

# The chart's state as one string: zoom label (n% with Fit), Fit on, out/in disabled, chart wider than its box, and the problems
# found: bars or hour labels not where their times say, bars of one row on top of each other.
STATE = """(function () {
  var tl = document.querySelector('.timeline'), box = document.querySelector('.tl-zoom');
  var t0 = +tl.dataset.t0, label = +tl.dataset.label;
  var pxh = parseFloat(tl.querySelector('.tl-inner').style.width) - label;
  pxh = pxh / ((+tl.dataset.t1 - t0) / 3600);
  var X = function (t) { return Math.floor((t - t0) * pxh / 3600); };
  var problems = [];
  tl.querySelectorAll('.tl-hour[data-t]:not([hidden])').forEach(function (el) {
    if (Math.abs(el.offsetLeft - X(+el.dataset.t)) > 1) problems.push('hour ' + el.textContent);
  });
  tl.querySelectorAll('.tl-body, .tl-track').forEach(function (track) {
    var bars = [].filter.call(track.children, function (el) { return el.classList.contains('tl-bar'); });
    bars.forEach(function (a, i) {
      if (Math.abs(a.offsetLeft - X(+a.dataset.s)) > 1) problems.push('bar at ' + a.offsetLeft);
      if (a.offsetTop + a.offsetHeight > track.clientHeight) problems.push('bar below its row');
      bars.slice(i + 1).forEach(function (b) {
        if (a.offsetTop === b.offsetTop && a.offsetLeft < b.offsetLeft + b.offsetWidth
            && b.offsetLeft < a.offsetLeft + a.offsetWidth) problems.push('overlap');
      });
    });
  });
  var fit = box.querySelector('[data-zoom=fit]').classList.contains('btn-primary');
  var level = box.querySelector('[data-zoom=reset]').textContent;   // with Fit: the window's and the data's
  return [box.hidden ? 'hidden' : fit ? (/^\\d+%$/.test(level) ? 'n%' : level) : level, fit ? 'fit' : '-',
          box.querySelector('[data-zoom=out]').disabled ? 'no-out' : 'out',
          box.querySelector('[data-zoom=in]').disabled ? 'no-in' : 'in',
          tl.scrollWidth > tl.clientWidth + 1 ? 'scrolls' : 'fits',
          problems.length ? problems.slice(0, 3).join(',') : 'ok'].join(' ');
})()"""
CLICK = "document.querySelector('[data-zoom=%s]').click()"
# the time in the middle of the chart, rounded to 5 minutes (zooming with the buttons keeps it in place)
MIDDLE = """(function () {
  var tl = document.querySelector('.timeline'), label = +tl.dataset.label;
  var pxh = (parseFloat(tl.querySelector('.tl-inner').style.width) - label) / ((+tl.dataset.t1 - +tl.dataset.t0) / 3600);
  return Math.round((tl.scrollLeft + (tl.clientWidth - label) / 2) / pxh * 12);
})()"""
# the time under the pointer of PINCH and WHEEL (600 px into the chart), in minutes
POINTER = """(function () {
  var tl = document.querySelector('.timeline'), label = +tl.dataset.label, r = tl.getBoundingClientRect();
  var pxh = (parseFloat(tl.querySelector('.tl-inner').style.width) - label) / ((+tl.dataset.t1 - +tl.dataset.t0) / 3600);
  return Math.round((tl.scrollLeft + 600 - tl.clientLeft - label) / pxh * 60);
})()"""
WHEEL = """(function () {
  var tl = document.querySelector('.timeline'), r = tl.getBoundingClientRect();
  var e = new WheelEvent('wheel', {deltaY: %d, ctrlKey: true, clientX: r.left + 600, clientY: r.top + 100,
                                   bubbles: true, cancelable: true});
  tl.dispatchEvent(e);
  return e.defaultPrevented;
})()"""

# a trackpad pinch: n wheel events with Ctrl and a small delta (each 2 %% per unit of delta)
PINCH = """(function () {
  var tl = document.querySelector('.timeline'), r = tl.getBoundingClientRect(), ok = true;
  for (var i = 0; i < %d; i++) {
    var e = new WheelEvent('wheel', {deltaY: %d, ctrlKey: true, clientX: r.left + 600, clientY: r.top + 100,
                                     bubbles: true, cancelable: true});
    tl.dispatchEvent(e);
    ok = ok && e.defaultPrevented;
  }
  return ok;
})()"""

# (description, URL to load first or None, JavaScript run first, JavaScript read after a short wait, expected value)
STEPS = [
    ("All nodes, normal scale", "/timeline", "localStorage.clear()", STATE, "100% - out in scrolls ok"),
    ("reload: nothing remembered", "/timeline", "", STATE, "100% - out in scrolls ok"),
    ("middle before zooming in", None, "", MIDDLE, None),
    ("zoom in", None, CLICK % "in", STATE, "150% - out in scrolls ok"),
    ("the middle stays", None, "", MIDDLE, "same"),
    ("zoom out twice", None, CLICK % "out" + ";" + CLICK % "out", STATE, "67% - out in scrolls ok"),
    ("Fit", None, CLICK % "fit", STATE, "n% fit no-out in fits ok"),
    ("Fit remembered", "/timeline", "", STATE, "n% fit no-out in fits ok"),
    ("Fit on My jobs", "/timeline?view=mine", "", STATE, "n% fit no-out in fits ok"),
    ("back to 100%", None, CLICK % "reset", STATE, "100% - out in scrolls ok"),
    ("zoom in to the limit", None, ";".join([CLICK % "in"] * 5), STATE, "400% - out no-in scrolls ok"),
    ("Ctrl + wheel is the zoom's", None, "", WHEEL % 100, True),
    ("a mouse notch out: 1.5 times", None, "", STATE, "267% - out in scrolls ok"),
    ("time under the pointer", None, "", POINTER, None),
    ("pinch out: 10 small steps", None, "", PINCH % (10, 5), True),
    ("... e times out (267% / 2.72)", None, "", STATE, "98% - out in scrolls ok"),
    ("... same time under the pointer", None, "", POINTER, "same"),
    ("pinch in: 10 small steps", None, "", PINCH % (10, -5), True),
    ("... and back", None, "", STATE, "267% - out in scrolls ok"),
    ("400% remembered (7 days)", "/timeline?view=mine&range=7d", CLICK % "in", STATE, "400% - out no-in scrolls ok"),
    ("7 days, Fit", None, CLICK % "fit", STATE, "n% fit no-out in fits ok"),
    ("wheel without Ctrl scrolls", None, "", WHEEL.replace("ctrlKey: true", "ctrlKey: false") % 100, False),
]


class Quiet(WSGIRequestHandler):
    def log_message(self, *args):
        pass


def main():
    home = fakeslurm.make_home(tempfile.mkdtemp(prefix="cbbl-js-"))
    fakeslurm.install(home)

    def app(environ, start_response):
        path = environ.get("PATH_INFO", "")
        environ["SCRIPT_NAME"], environ["PATH_INFO"] = "/pun/sys/cbbl", path[len("/pun/sys/cbbl"):] or "/"
        return web.application(environ, start_response)

    server = make_server("127.0.0.1", 0, app, handler_class=Quiet)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}/pun/sys/cbbl"
    qt = QApplication(sys.argv[:1])
    view = QWebEngineView()
    view.resize(1280, 900)
    view.show()
    steps = list(STEPS)
    failures = []
    memo = {}
    loading = {}

    def run_step():
        if not steps:
            qt.quit()
            return
        desc, url, js, read, expected = steps[0]
        if url and not loading.get(desc):
            loading[desc] = True
            view.load(QUrl(base + url))   # loadFinished runs this step again
            return
        steps.pop(0)
        view.page().runJavaScript(js or "0", lambda _: QTimer.singleShot(900, lambda: check(desc, read, expected)))

    def check(desc, read, expected):
        def got(value):
            if expected is None:
                memo["middle"] = value
                print(f"     {desc:34s} {json.dumps(value)}")
            else:
                # "same": as the value read before, give or take one unit (whole pixels)
                ok = abs(value - memo["middle"]) <= 1 if expected == "same" else value == expected
                print(f"{'ok  ' if ok else 'FAIL'} {desc:34s} {json.dumps(value)}" + ("" if ok else f" (expected {expected!r})"))
                if not ok:
                    failures.append(desc)
            run_step()
        view.page().runJavaScript(read, got)

    view.loadFinished.connect(lambda ok: QTimer.singleShot(800, run_step))
    view.load(QUrl(base + "/"))
    QTimer.singleShot(90000, qt.quit)
    qt.exec_()
    server.shutdown()
    sys.exit(1 if failures or steps else 0)


if __name__ == "__main__":
    main()
