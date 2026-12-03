/* Frosty Tunes: shows article text with simple Discord-style formatting.
   Plain text goes in, DOM nodes come out. Nothing is ever read as HTML, and only http(s) links are made. */
(function () {
    "use strict";

    function el(tag, text) {
        var node = document.createElement(tag);
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function makeLink(label, url) {
        var a = el("a", label);
        a.href = url;
        a.rel = "noopener noreferrer";
        a.target = "_blank";
        return a;
    }

    // code | **bold** | ~~strike~~ | *italic* | [text](https://link) | https://bare.link
    var INLINE = /`([^`\n]+)`|\*\*(.+?)\*\*|~~(.+?)~~|\*([^\s*](?:[^*\n]*[^\s*])?)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"]+)/g;

    function inline(parent, text, depth) {
        var re = new RegExp(INLINE.source, "g");
        var last = 0, m;
        while ((m = re.exec(text)) !== null) {
            if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
            if (m[1] !== undefined) {
                parent.appendChild(el("code", m[1]));
            } else if (m[2] !== undefined || m[3] !== undefined || m[4] !== undefined) {
                var tag = m[2] !== undefined ? "strong" : (m[3] !== undefined ? "s" : "em");
                var inner = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
                var node = el(tag);
                if (depth < 3) inline(node, inner, depth + 1); else node.textContent = inner;
                parent.appendChild(node);
            } else if (m[5] !== undefined) {
                parent.appendChild(makeLink(m[5], m[6]));
            } else {
                var url = m[7], trail = "";
                var t;
                while ((t = /[.,;:!?)\]]$/.exec(url)) !== null) { trail = t[0] + trail; url = url.slice(0, -1); }
                parent.appendChild(makeLink(url, url));
                if (trail) parent.appendChild(document.createTextNode(trail));
            }
            last = re.lastIndex;
        }
        if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
    }

    function lines(parent, rows) {
        rows.forEach(function (row, i) {
            if (i) parent.appendChild(el("br"));
            inline(parent, row, 0);
        });
    }

    function render(container, source) {
        container.textContent = "";
        var rows = String(source == null ? "" : source).replace(/\r\n?/g, "\n").split("\n");
        var para = [];
        var i = 0;

        function flush() {
            if (!para.length) return;
            var p = el("p");
            lines(p, para);
            container.appendChild(p);
            para = [];
        }

        while (i < rows.length) {
            var row = rows[i];

            if (/^```/.test(row)) {
                flush();
                var code = [];
                i++;
                while (i < rows.length && !/^```/.test(rows[i])) { code.push(rows[i]); i++; }
                i++;   // the closing fence (or the end)
                var pre = el("pre");
                pre.appendChild(el("code", code.join("\n")));
                container.appendChild(pre);
                continue;
            }
            if (!row.trim()) { flush(); i++; continue; }

            var h = /^(#{1,3})\s+(.+)$/.exec(row);
            if (h) {
                flush();
                var heading = el(h[1].length === 1 ? "h3" : "h4");
                inline(heading, h[2].trim(), 0);
                container.appendChild(heading);
                i++;
                continue;
            }
            if (/^>\s?/.test(row)) {
                flush();
                var quote = [];
                while (i < rows.length && /^>\s?/.test(rows[i])) { quote.push(rows[i].replace(/^>\s?/, "")); i++; }
                var bq = el("blockquote");
                lines(bq, quote);
                container.appendChild(bq);
                continue;
            }
            if (/^\s*[-*]\s+\S/.test(row) || /^\s*\d+[.)]\s+\S/.test(row)) {
                flush();
                var ordered = /^\s*\d+[.)]\s+/.test(row);
                var itemRe = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*]\s+(.*)$/;
                var list = el(ordered ? "ol" : "ul");
                while (i < rows.length && itemRe.test(rows[i])) {
                    var li = el("li");
                    inline(li, itemRe.exec(rows[i])[1], 0);
                    list.appendChild(li);
                    i++;
                }
                container.appendChild(list);
                continue;
            }
            para.push(row);
            i++;
        }
        flush();
    }

    window.FrostyArticle = { render: render };
})();
