// Frosty Tunes background music (Kevin MacLeod, "Wish Background", CC BY 4.0).
// Click to start, never autoplays. It remembers "on" and the place in the song, and tries to carry on when you open another page
// (a browser may ask for one tap first, which the button shows).
(function () {
  'use strict';
  var SRC = '/Wish-background-by-Kevin-Macleod.mp3', KEY = 'ft_music';
  var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

  var css = document.createElement('style');
  css.textContent =
    '#snow-burst{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:40}' +
    '#music-btn{position:fixed;left:18px;bottom:18px;z-index:50;display:flex;align-items:center;gap:.6rem;min-height:48px;padding:.7rem 1.15rem;border-radius:999px;cursor:pointer;font:700 .95rem/1 inherit;font-family:inherit;color:#f8fafc;background:#0f172a;border:1.5px solid rgba(255,255,255,.35);box-shadow:0 10px 30px rgba(0,0,0,.4)}' +
    '#music-btn:hover{border-color:rgba(255,255,255,.6)}#music-btn:focus-visible{outline:3px solid #5cb8ff;outline-offset:3px}' +
    '#music-btn[aria-pressed="true"]{background:#0a4fa8;border-color:#8cc8ff}#music-btn svg{flex:none}' +
    '.ff-credit{margin-top:.6rem!important;font-size:.8rem!important;opacity:.85}.ff-credit a{color:inherit}' +
    '@media(max-width:480px){#music-btn{left:12px;bottom:12px;padding:.6rem .95rem}}' +
    '@media(prefers-reduced-motion:reduce){#snow-burst{display:none}}';
  document.head.appendChild(css);

  var bc = document.createElement('canvas'); bc.id = 'snow-burst'; bc.setAttribute('aria-hidden', 'true');
  var btn = document.createElement('button'); btn.type = 'button'; btn.id = 'music-btn'; btn.setAttribute('aria-pressed', 'false');
  btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg><span id="music-label">Music off</span>';
  document.body.appendChild(bc); document.body.appendChild(btn);
  var label = document.getElementById('music-label'), bx = bc.getContext('2d');

  // the credit CC BY asks for, on every page that can play the music
  var foot = document.querySelector('footer.ff');
  if (foot && !foot.querySelector('.ff-credit')) {
    var p = document.createElement('p'); p.className = 'ff-credit';
    p.innerHTML = 'Music: &ldquo;Wish Background&rdquo; by Kevin MacLeod (<a href="https://incompetech.com" target="_blank" rel="noopener noreferrer">incompetech.com</a>), licensed under <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>.';
    var first = foot.querySelector('p'); if (first && first.nextSibling) foot.insertBefore(p, first.nextSibling); else foot.appendChild(p);
  }

  var audio = null, on = false, run = 0, saver = null;
  function read() { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; } }
  function write(o) { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) { /* storage blocked: it just will not carry over */ } }
  function remember() { if (audio) write({ on: on, t: audio.currentTime || 0, at: Date.now() }); }
  function setState(v, text) { on = v; btn.setAttribute('aria-pressed', v ? 'true' : 'false'); label.textContent = text || (v ? 'Music on' : 'Music off'); }
  function make() { if (!audio) { audio = new Audio(SRC); audio.loop = true; audio.volume = 0.35; audio.preload = 'none'; } return audio; }

  function burst() {
    if (reduce) return;
    var my = ++run, w = bc.width = innerWidth, h = bc.height = innerHeight, t0 = performance.now(), DUR = 4200;
    var f = Array.from({ length: 170 }, function () { return { x: Math.random() * w, y: -20 - Math.random() * h * 0.7, r: Math.random() * 3 + 1.2, v: 3 + Math.random() * 4.5, ph: Math.random() * 6.28, a: 0.55 + Math.random() * 0.45 }; });
    (function frame(now) {
      if (my !== run) { bx.clearRect(0, 0, w, h); return; }
      var e = now - t0; bx.clearRect(0, 0, w, h);
      if (e > DUR) return;
      var fade = e > DUR - 900 ? (DUR - e) / 900 : 1;
      f.forEach(function (q) { q.y += q.v; q.x += Math.sin(q.y / 28 + q.ph) * 1.4; bx.globalAlpha = q.a * fade; bx.fillStyle = '#fff'; bx.beginPath(); bx.arc(q.x, q.y, q.r, 0, 6.2832); bx.fill(); });
      requestAnimationFrame(frame);
    })(t0);
  }

  function start(fromSaved, at) {
    var a = make();
    if (fromSaved && at > 0) { try { a.currentTime = at; } catch (e) { /* not seekable yet */ } }
    var p = a.play();
    setState(true);
    clearInterval(saver); saver = setInterval(remember, 1000);
    if (p && p.catch) p.catch(function () {
      clearInterval(saver); setState(false, fromSaved ? 'Tap for music' : 'Music unavailable');
      if (!fromSaved) setTimeout(function () { if (!on) label.textContent = 'Music off'; }, 2500);
    });
  }

  btn.addEventListener('click', function () {
    if (on) { audio.pause(); clearInterval(saver); setState(false); write({ on: false, t: audio.currentTime || 0, at: Date.now() }); return; }
    var saved = read();
    start(!!(saved && saved.t), saved && saved.t ? saved.t : 0);
    burst();
  });
  window.addEventListener('pagehide', remember);

  // another page of the site: carry on where the song was (only if it was playing a moment ago)
  var saved = read();
  if (saved && saved.on && Date.now() - saved.at < 60000) start(true, (saved.t || 0) + (Date.now() - saved.at) / 1000);
})();
