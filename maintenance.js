/* Frosty Tunes: top-of-page bars.
   Red    = an open incident the owner chose to show (Housekeeping > Incidents).
   Yellow = maintenance mode is on (Housekeeping > Control panel).
   If anything goes wrong (offline, blocked) it does nothing and the page works as normal. */
(function () {
    "use strict";
    var API = "https://api.frostytunes.com";

    function make(cls, role, label, title, message, link) {
        var bar = document.createElement("div");
        bar.className = "ft-bar " + cls;
        bar.setAttribute("role", role);
        var strong = document.createElement("strong");
        strong.textContent = label + (title ? " " + title : "");
        bar.appendChild(strong);
        if (message) {
            var text = document.createElement("span");
            text.textContent = " " + message;
            bar.appendChild(text);
        }
        if (link) {
            var a = document.createElement("a");
            a.href = "/status/";
            a.textContent = "Details";
            bar.appendChild(a);
        }
        return bar;
    }

    function show(info) {
        var bars = [];
        var onStatusPage = /^\/status(\/|$)/.test(location.pathname);
        var inc = info.incident;
        if (inc && typeof inc.title === "string") {
            var more = inc.more > 0 ? " (+" + inc.more + " more)" : "";
            bars.push(make("red", "alert", "Problem:", inc.title + more, typeof inc.message === "string" ? inc.message : "", !onStatusPage));
        }
        if (info.on === true && typeof info.message === "string") {
            bars.push(make("yellow", "status", "Maintenance:", "", info.message, false));
        }
        if (!bars.length || document.getElementById("ft-bars")) return;

        var style = document.createElement("style");
        style.textContent =
            "#ft-bars{position:relative;z-index:9999;font-family:'Outfit',system-ui,sans-serif}" +
            "#ft-bars .ft-bar{padding:.6rem 1rem;text-align:center;font-size:.95rem;line-height:1.45;overflow-wrap:anywhere;white-space:pre-line}" +
            "#ft-bars .red{background:#b91c1c;color:#fff}" +
            "#ft-bars .yellow{background:#f59e0b;color:#0b111e}" +
            "#ft-bars a{color:inherit;font-weight:700;text-decoration:underline;margin-left:.6rem;white-space:nowrap}";
        document.head.appendChild(style);
        var wrap = document.createElement("div");
        wrap.id = "ft-bars";
        bars.forEach(function (b) { wrap.appendChild(b); });
        document.body.insertBefore(wrap, document.body.firstChild);
    }

    fetch(API + "/maintenance", { cache: "no-store" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (info) { if (info) show(info); })
        .catch(function () { /* stay quiet */ });
})();
