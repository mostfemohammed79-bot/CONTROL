/* CONTROL — language layer.
   Translates the visible copy of the public pages at render time, keeps Arabic as the
   default for Arabic browsers, and mounts the language switcher.
   Dictionary: window.CONTROL_I18N maps each Arabic source string to its translations.
   Anything not in the dictionary stays in its original Arabic. */
(function () {
  "use strict";

  var SUPPORTED = ["ar", "en", "es", "pt", "id", "fr", "tr", "hi", "ru", "de", "vi"];
  var NAMES = {
    ar: "العربية", en: "English", es: "Español", pt: "Português", id: "Bahasa Indonesia",
    fr: "Français", tr: "Türkçe", hi: "हिन्दी", ru: "Русский", de: "Deutsch", vi: "Tiếng Việt"
  };
  var SHORT = { ar: "AR", en: "EN", es: "ES", pt: "PT", id: "ID", fr: "FR", tr: "TR", hi: "HI", ru: "RU", de: "DE", vi: "VI" };
  var S = window.CONTROL_I18N || {};
  var PATTERNS = (window.CONTROL_I18N_PATTERNS || []).map(function (p) {
    return { re: new RegExp(p.re), t: p.t };
  });
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, SVG: 1 };
  var ATTRS = ["placeholder", "aria-label", "title", "alt"];
  var STORE_KEY = "control_lang";

  /* وضع التطبيق (index.html): واجهة التطبيق عربي بس. الطبقة دي بتترجم صفحات الموقع العامة،
     وواجهة التطبيق مفيهاش قاموس، فالتبديل كان بيسيب كل حاجة عربي. في الوضع ده بنقفل التبديل
     وبنثبّت العربية والاتجاه من اليمين. */
  var APP_MODE = document.documentElement.hasAttribute("data-i18n-app");

  var lang = "ar";
  var textOrig = new WeakMap();
  var attrOrig = new WeakMap();
  var busy = false;

  /* ---------- language choice ---------- */
  function stored() {
    try {
      var s = localStorage.getItem(STORE_KEY);
      if (s && SUPPORTED.indexOf(s) >= 0) return s;
    } catch (e) {}
    return null;
  }
  function detect() {
    var list = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language || "en"];
    for (var i = 0; i < list.length; i++) {
      var c = String(list[i] || "").toLowerCase().split("-")[0];
      if (c === "in") c = "id";
      if (SUPPORTED.indexOf(c) >= 0) return c;
    }
    return "en";
  }

  /* ---------- translation lookup ---------- */
  function translate(src) {
    if (lang === "ar") return null;
    var e = S[src];
    if (e && e[lang]) return e[lang];
    for (var i = 0; i < PATTERNS.length; i++) {
      var m = src.match(PATTERNS[i].re);
      if (m && PATTERNS[i].t[lang]) {
        return PATTERNS[i].t[lang].replace(/\$(\d)/g, function (_, d) { return m[+d] == null ? "" : m[+d]; });
      }
    }
    return null;
  }

  function skipNode(node) {
    var p = node.parentNode;
    if (!p) return true;
    if (SKIP[p.nodeName]) return true;
    if (p.closest && p.closest("[data-i18n-ignore]")) return true;
    return false;
  }

  function applyText(node) {
    if (!node || node.nodeType !== 3) return;
    if (skipNode(node)) return;
    var raw = node.nodeValue;
    if (!raw || !raw.trim()) return;
    var rec = textOrig.get(node);
    if (!rec) { rec = { base: raw, out: raw }; textOrig.set(node, rec); }
    else if (raw !== rec.out) { rec.base = raw; }
    var base = rec.base;
    var out = base;
    if (lang !== "ar") {
      var t = translate(base.trim());
      if (t != null) {
        out = base.match(/^\s*/)[0] + t + base.match(/\s*$/)[0];
      }
    }
    if (node.nodeValue !== out) node.nodeValue = out;
    rec.out = out;
  }

  function applyAttr(el, name) {
    if (!el || el.nodeType !== 1) return;
    if (el.hasAttribute && el.hasAttribute("data-i18n-ignore")) return;
    if (name === "content" && el.nodeName !== "META") return;
    var raw = el.getAttribute(name);
    if (raw == null || !raw.trim()) return;
    var store = attrOrig.get(el);
    if (!store) { store = {}; attrOrig.set(el, store); }
    var rec = store[name];
    if (!rec) { rec = { base: raw, out: raw }; store[name] = rec; }
    else if (raw !== rec.out) { rec.base = raw; }
    var base = rec.base;
    var out = base;
    if (lang !== "ar") {
      var t = translate(base.trim());
      if (t != null) out = t;
    }
    if (raw !== out) el.setAttribute(name, out);
    rec.out = out;
  }

  function applyTree(root) {
    if (!root) return;
    if (root.nodeType === 3) { applyText(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var n, list = [];
    while ((n = walker.nextNode())) list.push(n);
    for (var i = 0; i < list.length; i++) applyText(list[i]);
    var sel = ATTRS.map(function (a) { return "[" + a + "]"; }).join(",") + ",meta[content]";
    var els = root.querySelectorAll ? root.querySelectorAll(sel) : [];
    for (var j = 0; j < els.length; j++) {
      var el = els[j];
      for (var k = 0; k < ATTRS.length; k++) if (el.hasAttribute(ATTRS[k])) applyAttr(el, ATTRS[k]);
      if (el.nodeName === "META" && el.hasAttribute("content")) applyAttr(el, "content");
    }
  }

  /* ---------- fonts for non-Latin scripts ---------- */
  function ensureFont(code) {
    var id = "i18n-font-" + code;
    if (document.getElementById(id)) return;
    var href = null;
    if (code === "hi") href = "https://fonts.googleapis.com/css2?family=Noto+Sans+Devanagari:wght@400;600;700&display=swap";
    if (!href) return;
    var l = document.createElement("link");
    l.id = id; l.rel = "stylesheet"; l.href = href;
    document.head.appendChild(l);
  }

  /* ---------- applying a language ---------- */
  function setHtmlLang(code) {
    var d = document.documentElement;
    d.setAttribute("lang", code);
    d.setAttribute("dir", code === "ar" ? "rtl" : "ltr");
    d.setAttribute("data-lang", code);
  }

  function apply(code, opts) {
    lang = SUPPORTED.indexOf(code) >= 0 ? code : "ar";
    busy = true;
    setHtmlLang(lang);
    ensureFont(lang);
    applyTree(document.documentElement);
    var btn = document.querySelector(".i18n-code");
    if (btn) btn.textContent = SHORT[lang];
    var menu = document.querySelector(".i18n-menu");
    if (menu) {
      var items = menu.querySelectorAll("[data-lang]");
      for (var i = 0; i < items.length; i++) {
        items[i].setAttribute("aria-selected", items[i].getAttribute("data-lang") === lang ? "true" : "false");
      }
    }
    busy = false;
    if (!opts || opts.announce !== false) {
      try { document.dispatchEvent(new CustomEvent("control:lang", { detail: { lang: lang } })); } catch (e) {}
    }
  }

  function set(code) {
    try { localStorage.setItem(STORE_KEY, code); } catch (e) {}
    apply(code);
  }

  /* ---------- switcher ---------- */
  var CSS = [
    ".i18n-switch{position:relative;display:inline-flex;align-items:center;font-family:inherit;line-height:1}",
    ".i18n-btn{display:inline-flex;align-items:center;gap:5px;padding:6px 9px;border-radius:999px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.05);color:#e8e8f0;font:inherit;font-size:11.5px;font-weight:700;letter-spacing:.04em;cursor:pointer;-webkit-tap-highlight-color:transparent}",
    ".i18n-btn:hover{background:rgba(255,255,255,.09)}",
    ".i18n-btn svg{width:14px;height:14px;flex:0 0 14px;opacity:.9}",
    ".i18n-btn .i18n-caret{width:9px;height:9px;opacity:.6}",
    ".i18n-menu{position:absolute;top:calc(100% + 6px);inset-inline-end:0;min-width:178px;max-height:min(330px,62vh);overflow:auto;background:#14141d;border:1px solid rgba(255,255,255,.13);border-radius:14px;padding:6px;box-shadow:0 24px 60px -20px #000;z-index:120;display:flex;flex-direction:column;gap:1px;text-align:start}",
    ".i18n-menu[hidden]{display:none}",
    ".i18n-item{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:8px 10px;border:0;border-radius:9px;background:transparent;color:#dcdcea;font:inherit;font-size:13px;font-weight:600;cursor:pointer;text-align:start;direction:ltr}",
    ".i18n-item:hover{background:rgba(255,255,255,.07)}",
    ".i18n-item[aria-selected=\"true\"]{background:rgba(37,244,238,.12);color:#bff9f6}",
    ".i18n-item .i18n-tick{font-size:11px;opacity:.9}",
    ".i18n-fixed{position:fixed;top:10px;inset-inline-end:10px;z-index:150}",
    "html[dir=\"ltr\"] body{font-family:\"Noto Sans\",system-ui,-apple-system,\"Segoe UI\",Roboto,Arial,sans-serif}",
    "html[data-lang=\"hi\"] body{font-family:\"Noto Sans Devanagari\",\"Noto Sans\",system-ui,sans-serif}",
    "html[lang=\"ar\"] [data-only-non-ar]{display:none !important}",
    "html[dir=\"ltr\"] .brand .ar{display:none}",
    "html[dir=\"ltr\"] .top{flex-wrap:wrap}",
    ".i18n-note{margin:0 0 14px;padding:9px 12px;border-radius:12px;border:1px solid rgba(37,244,238,.28);background:rgba(37,244,238,.08);color:#bff9f6;font-size:13px;font-weight:600;line-height:1.6}",
    "@media (max-width:360px){.i18n-menu{min-width:160px}}"
  ].join("\n");

  function injectCss() {
    if (document.getElementById("i18n-css")) return;
    var st = document.createElement("style");
    st.id = "i18n-css";
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function buildSwitcher() {
    if (document.querySelector(".i18n-switch")) return;
    var slot = document.querySelector("[data-i18n-slot]");
    var box = document.createElement("div");
    box.className = "i18n-switch" + (slot ? "" : " i18n-fixed");
    box.setAttribute("data-i18n-ignore", "");
    var opts = SUPPORTED.map(function (c) {
      return '<button type="button" class="i18n-item" role="option" data-lang="' + c + '" aria-selected="' +
        (c === lang ? "true" : "false") + '"><span>' + NAMES[c] + '</span><span class="i18n-tick">' +
        (c === lang ? "✓" : "") + "</span></button>";
    }).join("");
    box.innerHTML =
      '<button type="button" class="i18n-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Language">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18"/></svg>' +
      '<span class="i18n-code">' + SHORT[lang] + "</span>" +
      '<svg class="i18n-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>' +
      "</button>" +
      '<div class="i18n-menu" role="listbox" aria-label="Language" hidden>' + opts + "</div>";

    var btn = box.querySelector(".i18n-btn");
    var menu = box.querySelector(".i18n-menu");

    function close() { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); }
    function open() { menu.hidden = false; btn.setAttribute("aria-expanded", "true"); }

    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (menu.hidden) open(); else close();
    });
    menu.addEventListener("click", function (e) {
      var item = e.target.closest ? e.target.closest("[data-lang]") : null;
      if (!item) return;
      e.stopPropagation();
      var code = item.getAttribute("data-lang");
      close();
      if (code !== lang) set(code);
    });
    document.addEventListener("click", function (e) {
      if (!box.contains(e.target)) close();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") close();
    });

    if (slot) slot.appendChild(box);
    else document.body.appendChild(box);
  }

  /* ---------- observe late content ---------- */
  function observe() {
    var mo = new MutationObserver(function (muts) {
      if (busy) return;
      busy = true;
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === "characterData") applyText(m.target);
        else if (m.type === "attributes") {
          var name = m.attributeName;
          if (ATTRS.indexOf(name) >= 0 || (name === "content" && m.target.nodeName === "META")) applyAttr(m.target, name);
        } else {
          for (var j = 0; j < m.addedNodes.length; j++) {
            var node = m.addedNodes[j];
            if (node.nodeType === 3) applyText(node);
            else if (node.nodeType === 1) applyTree(node);
          }
        }
      }
      busy = false;
    });
    mo.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ATTRS.concat(["content"])
    });
  }

  /* ---------- boot ---------- */
  function boot() {
    if (APP_MODE) {
      setHtmlLang("ar");
      return;
    }
    try {
      var q = new URLSearchParams(location.search).get("lang");
      if (q && SUPPORTED.indexOf(q) >= 0) {
        lang = q;
        try { localStorage.setItem(STORE_KEY, q); } catch (e) {}
        setHtmlLang(lang);
      }
    } catch (e) {}
    injectCss();
    buildSwitcher();
    apply(lang, { announce: false });
    observe();
    try { document.dispatchEvent(new CustomEvent("control:lang", { detail: { lang: lang } })); } catch (e) {}
  }

  lang = APP_MODE ? "ar" : (stored() || detect());
  setHtmlLang(lang);

  window.T = function (src) {
    var t = translate(src);
    return t == null ? src : t;
  };
  window.CONTROL_I18N_SET = set;
  window.CONTROL_I18N_LANG = function () { return lang; };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
