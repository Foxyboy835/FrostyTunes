/* New Year ball drop for the home page.
   Shows from Dec 31, 6 PM to Jan 2, 12 AM Toronto time. The ball waits at the top of the pole,
   falls during the last 60 seconds, and fireworks start at midnight.
   Testing: add ?ny=45 to the address to pretend it is 45 seconds before midnight (the clock keeps running). */
(function () {
    'use strict';
    var MIDNIGHT = Date.UTC(2027, 0, 1, 5, 0, 0);   // Jan 1, 2027 00:00 in Toronto (UTC-5)
    var YEAR = 2027;
    var SHOW_FROM = MIDNIGHT - 6 * 3600 * 1000;      // Dec 31, 6 PM
    var SHOW_UNTIL = MIDNIGHT + 24 * 3600 * 1000;    // Jan 2, 12 AM
    var DROP_SECONDS = 60;
    var section = document.getElementById('ny-ball');
    var canvas = document.getElementById('ny-canvas');
    var clockEl = document.getElementById('ny-clock');
    var subEl = document.getElementById('ny-sub');
    if (!section || !canvas || !canvas.getContext) return;

    var offset = 0;
    try {
        var m = /[?&]ny=(-?\d+)/.exec(location.search);
        if (m) offset = (MIDNIGHT - Number(m[1]) * 1000) - Date.now();
    } catch (e) {}
    function now() { return Date.now() + offset; }

    var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    var W = 960, H = 420, ctx = canvas.getContext('2d');
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.scale(dpr, dpr);

    // fixed sky and skyline so every visitor sees the same picture
    var seed = 7; function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    var stars = []; for (var i = 0; i < 90; i++) stars.push({ x: rnd() * W, y: rnd() * 230, r: 0.4 + rnd() * 1.1, p: rnd() * 6.28 });
    var buildings = [], bx = 0;
    while (bx < W) { var bw = 38 + Math.floor(rnd() * 56), bh = 70 + Math.floor(rnd() * 120); buildings.push({ x: bx, w: bw, h: bh, seed: Math.floor(rnd() * 1000) }); bx += bw; }
    var POLE_X = W / 2, POLE_TOP = 56, POLE_BOTTOM = H - 150, BALL_R = 24;

    var parts = [], confetti = [], lastBurst = 0, landedAt = null;
    function burst(x, y) {
        var hue = Math.floor(rnd() * 360), n = 46;
        for (var i = 0; i < n; i++) {
            var a = (i / n) * 6.283 + rnd() * 0.2, s = 1.4 + rnd() * 2.6;
            parts.push({ x: x, y: y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 1, hue: hue + rnd() * 30 });
        }
    }
    function pad(n) { return (n < 10 ? '0' : '') + n; }

    function drawBall(cx, cy, t) {
        var g = ctx.createRadialGradient(cx - 8, cy - 9, 2, cx, cy, BALL_R + 4);
        g.addColorStop(0, '#ffffff'); g.addColorStop(0.5, '#cfe0ff'); g.addColorStop(1, '#5d78b8');
        ctx.save();
        ctx.shadowColor = 'rgba(160,200,255,0.9)'; ctx.shadowBlur = 26;
        ctx.beginPath(); ctx.arc(cx, cy, BALL_R, 0, 6.283); ctx.fillStyle = g; ctx.fill();
        ctx.restore();
        ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, BALL_R, 0, 6.283); ctx.clip();
        for (var r = -3; r <= 3; r++) for (var c = -3; c <= 3; c++) {
            var px = cx + c * 8 + (r % 2 ? 4 : 0), py = cy + r * 8;
            var tw = Math.sin(t / 380 + r * 1.7 + c * 2.3);
            if (tw > 0.35) { ctx.fillStyle = 'rgba(255,255,255,' + (0.25 + tw * 0.5) + ')'; ctx.fillRect(px - 3, py - 3, 6, 6); }
            else if (tw < -0.7) { ctx.fillStyle = 'rgba(255,211,122,0.35)'; ctx.fillRect(px - 3, py - 3, 6, 6); }
            ctx.strokeStyle = 'rgba(40,60,110,0.35)'; ctx.lineWidth = 0.6; ctx.strokeRect(px - 4, py - 4, 8, 8);
        }
        ctx.restore();
    }

    function drawScene(ms, t) {
        var sky = ctx.createLinearGradient(0, 0, 0, H);
        sky.addColorStop(0, '#050816'); sky.addColorStop(0.7, '#10204a'); sky.addColorStop(1, '#1b2c5e');
        ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
        stars.forEach(function (s) {
            ctx.globalAlpha = reduce ? 0.7 : 0.45 + 0.45 * Math.sin(t / 700 + s.p);
            ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, 6.283); ctx.fill();
        });
        ctx.globalAlpha = 1;
        // pole
        ctx.fillStyle = '#9aa8c8'; ctx.fillRect(POLE_X - 2, POLE_TOP - 18, 4, H);
        ctx.fillStyle = '#ffd37a'; ctx.beginPath(); ctx.arc(POLE_X, POLE_TOP - 20, 4, 0, 6.283); ctx.fill();
        // skyline with lit windows
        buildings.forEach(function (b) {
            ctx.fillStyle = '#0a1024'; ctx.fillRect(b.x, H - b.h, b.w, b.h);
            for (var wy = H - b.h + 10; wy < H - 8; wy += 14) for (var wx = b.x + 6; wx < b.x + b.w - 8; wx += 11) {
                var on = ((wx * 31 + wy * 17 + b.seed) % 7) < 3;
                if (on) { ctx.fillStyle = 'rgba(255,214,130,0.75)'; ctx.fillRect(wx, wy, 4, 6); }
            }
        });
        ctx.fillStyle = '#060a16'; ctx.fillRect(0, H - 14, W, 14);
    }

    function frame() {
        var t = now(), ms = MIDNIGHT - t, secs = Math.ceil(ms / 1000);
        if (t < SHOW_FROM || t > SHOW_UNTIL) { section.hidden = true; return; }
        section.hidden = false;
        drawScene(ms, performance.now());

        // ball position: waits at the top, falls in the last minute
        var p = ms <= 0 ? 1 : (ms >= DROP_SECONDS * 1000 ? 0 : 1 - ms / (DROP_SECONDS * 1000));
        var ease = p; var cy = POLE_TOP + (POLE_BOTTOM - POLE_TOP) * ease;
        drawBall(POLE_X, cy, performance.now());

        // clock text
        if (ms > 0) {
            var h = Math.floor(secs / 3600), mi = Math.floor((secs % 3600) / 60), s = secs % 60;
            clockEl.textContent = (h > 0 ? h + ':' + pad(mi) : mi) + ':' + pad(s);
            subEl.textContent = ms > DROP_SECONDS * 1000 ? 'Until midnight (Toronto time). The ball drops in the last minute.' : 'The ball is dropping!';
            if (ms <= 10000) {
                ctx.save(); ctx.font = '800 150px Outfit, Arial, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                ctx.fillStyle = 'rgba(255,211,122,0.92)'; ctx.shadowColor = 'rgba(255,170,60,0.8)'; ctx.shadowBlur = 30;
                ctx.fillText(String(secs), POLE_X - 230, 190); ctx.restore();
            }
        } else {
            clockEl.textContent = '🎆 ' + YEAR;
            subEl.textContent = 'Happy New Year from Frosty Tunes!';
            if (landedAt === null) { landedAt = performance.now(); if (!reduce) { for (var k = 0; k < 150; k++) confetti.push({ x: rnd() * W, y: -rnd() * 200, vy: 1 + rnd() * 2, vx: (rnd() - 0.5) * 1.4, c: ['#ffd37a', '#ff6b8b', '#6bc6ff', '#fff'][k % 4], r: rnd() * 6 }); } }
            if (!reduce && performance.now() - lastBurst > 700 && parts.length < 600) { lastBurst = performance.now(); burst(120 + rnd() * (W - 240), 40 + rnd() * 160); }
            ctx.save(); ctx.font = '800 78px Outfit, Arial, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.fillStyle = '#ffd37a'; ctx.shadowColor = 'rgba(255,170,60,0.9)'; ctx.shadowBlur = 28;
            ctx.fillText('HAPPY NEW YEAR', POLE_X, 92); ctx.font = '800 58px Outfit, Arial, sans-serif'; ctx.fillText(String(YEAR), POLE_X, 160); ctx.restore();
        }
        // fireworks
        for (var i = parts.length - 1; i >= 0; i--) {
            var q = parts[i]; q.x += q.vx; q.y += q.vy; q.vy += 0.035; q.life -= 0.013;
            if (q.life <= 0) { parts.splice(i, 1); continue; }
            ctx.fillStyle = 'hsla(' + q.hue + ',100%,65%,' + q.life + ')'; ctx.fillRect(q.x, q.y, 2.4, 2.4);
        }
        for (var j = confetti.length - 1; j >= 0; j--) {
            var f = confetti[j]; f.x += f.vx; f.y += f.vy; if (f.y > H) { confetti.splice(j, 1); continue; }
            ctx.fillStyle = f.c; ctx.fillRect(f.x, f.y, f.r, f.r * 0.6);
        }
    }

    var last = 0;
    function loop(ts) {
        if (!document.hidden && ts - last > 30) { last = ts; frame(); }
        requestAnimationFrame(loop);
    }
    frame();
    if (!reduce) requestAnimationFrame(loop); else setInterval(frame, 1000);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'New Year ball drop animation counting down to midnight');
})();
