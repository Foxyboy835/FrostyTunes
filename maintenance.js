/* Frosty Tunes: shows a pop-up while the owner has maintenance mode on (Housekeeping > Control panel).
   If anything goes wrong (offline, blocked) it does nothing and the page works as normal. */
(function () {
    "use strict";
    var API = "https://api.frostytunes.com";

    function seenKey(since) { return "ft_maint_seen:" + (since || ""); }
    function wasDismissed(since) {
        try { return sessionStorage.getItem(seenKey(since)) === "1"; } catch (e) { return false; }
    }
    function remember(since) {
        try { sessionStorage.setItem(seenKey(since), "1"); } catch (e) { /* ignore */ }
    }

    function show(info) {
        if (document.getElementById("ft-maint")) return;
        var style = document.createElement("style");
        style.textContent =
            "#ft-maint{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:1rem;background:rgba(5,9,18,.72);backdrop-filter:blur(4px);font-family:'Outfit',system-ui,sans-serif}" +
            "#ft-maint .box{max-width:460px;width:100%;background:#0f172a;color:#f8fafc;border:1px solid rgba(245,158,11,.6);border-radius:18px;padding:1.6rem;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.5)}" +
            "#ft-maint .icon{font-size:2.2rem}" +
            "#ft-maint h2{font-size:1.35rem;margin:.4rem 0 .6rem}" +
            "#ft-maint p{color:#cbd5e1;line-height:1.55;margin:0 0 1.1rem;overflow-wrap:anywhere;white-space:pre-line}" +
            "#ft-maint button{font:inherit;font-weight:600;border:0;border-radius:10px;padding:.6rem 1.4rem;cursor:pointer;background:#f59e0b;color:#0b111e}" +
            "#ft-maint button:hover{background:#d98a06}";
        document.head.appendChild(style);

        var overlay = document.createElement("div");
        overlay.id = "ft-maint";
        overlay.setAttribute("role", "alertdialog");
        overlay.setAttribute("aria-modal", "true");
        overlay.setAttribute("aria-labelledby", "ft-maint-title");
        overlay.setAttribute("aria-describedby", "ft-maint-text");
        var box = document.createElement("div");
        box.className = "box";
        var icon = document.createElement("div"); icon.className = "icon"; icon.setAttribute("aria-hidden", "true"); icon.textContent = "🛠️";
        var title = document.createElement("h2"); title.id = "ft-maint-title"; title.textContent = "Frosty Tunes is under maintenance";
        var text = document.createElement("p"); text.id = "ft-maint-text"; text.textContent = info.message;
        var close = document.createElement("button"); close.type = "button"; close.textContent = "Got it";
        function dismiss() { remember(info.since); overlay.remove(); document.removeEventListener("keydown", onKey); }
        function onKey(e) { if (e.key === "Escape") dismiss(); }
        close.addEventListener("click", dismiss);
        document.addEventListener("keydown", onKey);
        box.appendChild(icon); box.appendChild(title); box.appendChild(text); box.appendChild(close);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        close.focus();
    }

    fetch(API + "/maintenance", { cache: "no-store" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (info) {
            if (info && info.on === true && typeof info.message === "string" && !wasDismissed(info.since)) show(info);
        })
        .catch(function () { /* stay quiet */ });
})();
