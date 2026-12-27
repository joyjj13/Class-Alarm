/**
 * Class Alarm - schedule importer
 *
 * Turns a schedule file (photo, PDF, Excel, CSV, text) into a list of class rows:
 *   { subject, days:[0..6 Mon=0], start:'HH:MM', end:'HH:MM', link, teacher, warn:[codes] }
 *
 * Nothing here is saved automatically. The app shows every row for review first,
 * because reading a picture is never 100% reliable.
 *
 * Parsing (pure functions, also usable from Node for tests):
 *   parseWords(words)  words = [{text,x0,y0,x1,y1}] from OCR or a PDF text layer
 *   parseTable(rows, spans)  rows = array of arrays of strings (CSV / Excel)
 *   parseText(text)    plain text, one class per line
 *
 * Reading files (browser only): readFile(file, onProgress) loads Tesseract.js (images),
 * pdf.js (PDF) and SheetJS (Excel) from a CDN the first time they are needed.
 */
(function (root) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* basic helpers                                                       */
  /* ------------------------------------------------------------------ */
  const DAY_WORDS = [
    ['monday', 'mon', 'lunes', 'lun'],
    ['tuesday', 'tues', 'tue', 'martes', 'mar'],
    ['wednesday', 'wed', 'miyerkules', 'miyerkoles', 'miy'],
    ['thursday', 'thurs', 'thur', 'thu', 'huwebes', 'huw'],
    ['friday', 'fri', 'biyernes', 'biy'],
    ['saturday', 'sat', 'sabado', 'sab'],
    ['sunday', 'sun', 'linggo', 'lin']
  ];
  const DAY_ALT = DAY_WORDS.map((a) => a.slice().sort((x, y) => y.length - x.length).join('|')).join('|');
  const DAY_TOKEN_RE = new RegExp('\\b(' + DAY_ALT + ')\\b\\.?', 'ig');
  const DAY_RANGE_RE = new RegExp('\\b(' + DAY_ALT + ')\\b\\.?\\s*(?:-|to|until)\\s*\\b(' + DAY_ALT + ')\\b\\.?', 'ig');
  const COMPACT_RE = /(?<![A-Za-z])(?:Th|TH|Su|SU|[MTWFS]){2,}(?![A-Za-z])/g;
  const BREAK_RE = /^(lunch|lunch ?break|break|break ?time|recess|vacant|vacancy|free|free ?time|snacks?|no class|n\/a|tba|rest|dismissal|dinner|merienda)\b/i;
  const HEADER_NOISE = /^(time|oras|hour|hours|day|days|schedule|period|subject|subjects|class|classes|room|sched|timetable|w\/?|\|)$/i;

  const norm = (s) => String(s == null ? '' : s)
    .replace(/[\u2012-\u2015\u2212]/g, '-')
    .replace(/[\u00a0\u2009\u202f]/g, ' ')
    .replace(/[|_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = (min) => pad(Math.floor(min / 60)) + ':' + pad(min % 60);
  const median = (a) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  function dayIdx(w) {
    w = String(w).toLowerCase().replace(/[^a-zñ]/g, '');
    if (!w) return -1;
    for (let i = 0; i < 7; i++) if (DAY_WORDS[i].includes(w)) return i;
    return -1;
  }

  /* ------------------------------------------------------------------ */
  /* days                                                                */
  /* ------------------------------------------------------------------ */
  function compactDays(tok) {
    const out = []; let i = 0;
    while (i < tok.length) {
      const two = tok.slice(i, i + 2);
      if (two === 'Th' || two === 'TH') { out.push(3); i += 2; }
      else if (two === 'Su' || two === 'SU') { out.push(6); i += 2; }
      else {
        const c = tok[i], k = 'MTWFS'.indexOf(c);
        if (k < 0) return null;
        out.push([0, 1, 2, 4, 5][k]); i += 1;
      }
    }
    for (let j = 1; j < out.length; j++) if (out[j] <= out[j - 1]) return null; // MWF, TTh ok; SS, ST not
    return out.length >= 2 ? out : null;
  }

  /** Days found in a piece of text, plus the text with those day words removed. */
  function extractDays(text) {
    const days = new Set(); let rest = text;
    rest = rest.replace(DAY_RANGE_RE, (m, a, b) => {
      let x = dayIdx(a), y = dayIdx(b);
      if (x < 0 || y < 0) return m;
      for (let k = 0, d = x; k < 7; k++, d = (d + 1) % 7) { days.add(d); if (d === y) break; }
      return ' ';
    });
    rest = rest.replace(DAY_TOKEN_RE, (m, w) => { const d = dayIdx(w); if (d < 0) return m; days.add(d); return ' '; });
    rest = rest.replace(COMPACT_RE, (m) => { const c = compactDays(m); if (!c) return m; c.forEach((d) => days.add(d)); return ' '; });
    return { days: Array.from(days).sort((a, b) => a - b), rest };
  }

  /* ------------------------------------------------------------------ */
  /* times                                                               */
  /* ------------------------------------------------------------------ */
  const TNUM = '(\\d{1,2})(?:[:.](\\d{2}))?\\s?([ap]\\.?m\\b\\.?)?';
  const RANGE_RE = new RegExp('(?<![\\d:.])' + TNUM + '\\s*(?:-|to|until|till|~)\\s*' + TNUM + '(?![\\d])', 'i');
  const MIL_RE = /(?<![\d:.])([01]\d|2[0-3])([0-5]\d)\s*-\s*([01]\d|2[0-3])([0-5]\d)(?!\d)/;
  const SINGLE_RE = /(?<![\d:.])(?:(\d{1,2})[:.](\d{2})\s?([ap]\.?m\b\.?)?|(\d{1,2})\s?([ap]\.?m\b\.?))/i;

  const merOf = (m) => (m ? m.replace(/[^a-z]/gi, '')[0].toLowerCase() : '');
  function toMin(h, m, mer) {
    h = Number(h); m = Number(m || 0);
    if (mer === 'p' && h < 12) h += 12;
    if (mer === 'a' && h === 12) h = 0;
    return h * 60 + m;
  }
  function validHM(h, m) { return h >= 0 && h <= 24 && m >= 0 && m < 60; }

  /** Finds the first time or time range in text. Returns null when there is none. */
  function findTime(text) {
    text = String(text).replace(/[\u2012-\u2015\u2212]/g, '-');
    let m = RANGE_RE.exec(text);
    if (m) {
      const [, h1, m1, a1, h2, m2, a2] = m;
      const hasMin = m1 !== undefined || m2 !== undefined, hasMer = !!(a1 || a2);
      if (hasMin || hasMer) {
        if (validHM(+h1, +(m1 || 0)) && validHM(+h2, +(m2 || 0))) {
          const warn = [];
          let s, e; const x1 = merOf(a1), x2 = merOf(a2);
          if (x1 && x2) { s = toMin(h1, m1, x1); e = toMin(h2, m2, x2); }
          else if (x2) { s = toMin(h1, m1, x2); e = toMin(h2, m2, x2); if (s >= e && s >= 720) s -= 720; }
          else if (x1) { s = toMin(h1, m1, x1); e = toMin(h2, m2, x1); if (e <= s) e += 720; }
          else {
            s = toMin(h1, m1, ''); e = toMin(h2, m2, '');
            const guess = (h, mm) => (h >= 1 && h <= 6 && !/^0/.test(String(h)) ? h * 60 + (mm || 0) + 720 : null);
            if (+h1 <= 12 && +h2 <= 12) {
              const g1 = guess(+h1, +(m1 || 0)), g2 = guess(+h2, +(m2 || 0));
              if (g1 !== null) { s = g1; warn.push('ampm'); }
              if (g2 !== null) { e = g2; if (!warn.includes('ampm')) warn.push('ampm'); }
              if (e <= s) e += 720;
            }
          }
          if (e > s && e - s <= 12 * 60) return { start: s, end: e, warn, index: m.index, length: m[0].length };
        }
      }
    }
    m = MIL_RE.exec(text);
    if (m) {
      const s = +m[1] * 60 + +m[2], e = +m[3] * 60 + +m[4];
      if (e - s >= 20 && e - s <= 12 * 60) return { start: s, end: e, warn: [], index: m.index, length: m[0].length };
    }
    m = SINGLE_RE.exec(text);
    if (m) {
      const h = m[1] !== undefined ? m[1] : m[4], mi = m[2], mer = merOf(m[3] || m[5]);
      if (validHM(+h, +(mi || 0))) {
        let s = toMin(h, mi, mer); const warn = [];
        if (!mer && +h >= 1 && +h <= 6) { s += 720; warn.push('ampm'); }
        return { start: s, end: null, warn, index: m.index, length: m[0].length };
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* subject cleanup + row building                                      */
  /* ------------------------------------------------------------------ */
  const LINK_RE = /(?:https?:\/\/)?meet\.google\.com\/[a-z0-9\-_?=&.\/]+/i;
  function cleanSubject(s) {
    // trim stray punctuation and OCR noise (table borders read as / \\ ~ etc.) from both ends
    s = norm(s).replace(/^[^A-Za-zÀ-ÿ0-9(]+|[^A-Za-zÀ-ÿ0-9)]+$/g, '').replace(/\s{2,}/g, ' ');
    return s;
  }
  const hasLetters = (s) => /[A-Za-zÀ-ÿ]{2,}/.test(s);
  const isBreak = (s) => BREAK_RE.test(s.trim());
  const TEACHER_RE = /^(mr|ms|mrs|miss|dr|prof|sir|ma'?am|maam|engr|atty|teacher|tr|t\.)\b\.?\s*\S+/i;

  function finishItem(it) {
    if (!it.warn) it.warn = [];
    if (it.start == null || it.start === '') { it.start = ''; it.end = ''; it.warn.push('noTime'); }
    else if (it.end == null || it.end === '') { const e = Math.min(23 * 60 + 59, it.startMin + 60); it.end = hhmm(e); it.warn.push('noEnd'); }
    if (!it.days || !it.days.length) { it.days = []; it.warn.push('noDay'); }
    it.warn = Array.from(new Set(it.warn));
    delete it.startMin;
    it.link = it.link || ''; it.teacher = it.teacher || '';
    return it;
  }
  function makeItem(subject, days, t, extra) {
    const it = Object.assign({ subject, days: days.slice(), link: '', teacher: '', warn: [] }, extra || {});
    if (t) { it.startMin = t.start; it.start = hhmm(t.start); it.end = t.end != null ? hhmm(t.end) : ''; it.warn = it.warn.concat(t.warn || []); }
    return it;
  }

  /** Join the same subject/time on different days into one row (Mon + Wed + Fri). */
  function mergeDays(items) {
    const map = new Map(), out = [];
    items.forEach((it) => {
      const key = [it.subject.toLowerCase(), it.start, it.end, it.link, it.teacher.toLowerCase()].join('|');
      if (it.start && map.has(key)) {
        const t = map.get(key);
        it.days.forEach((d) => { if (!t.days.includes(d)) t.days.push(d); });
        t.days.sort((a, b) => a - b);
        it.warn.forEach((w) => { if (!t.warn.includes(w)) t.warn.push(w); });
      } else { if (it.start) map.set(key, it); out.push(it); }
    });
    // rows without days keep their warning; clear 'noDay' when days were filled in by merging
    out.forEach((it) => { if (it.days.length) it.warn = it.warn.filter((w) => w !== 'noDay'); });
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* list mode: one class per line                                       */
  /* ------------------------------------------------------------------ */
  function parseLines(lines) {
    const items = []; let curDays = [], pending = '', open = null, skipped = 0;
    for (const raw of lines) {
      let line = norm(raw);
      if (!line) continue;
      let link = '';
      const lm = LINK_RE.exec(line);
      if (lm) { link = lm[0]; line = norm(line.replace(lm[0], ' ')); }
      const t = findTime(line);
      const ex = extractDays(t ? line.slice(0, t.index) + ' ' + line.slice(t.index + t.length) : line);
      let subject = cleanSubject(ex.rest);
      if (!t) {
        if (open && !open.subject && hasLetters(subject)) { open.subject = subject; open = null; continue; }
        if (ex.days.length && !hasLetters(subject)) { curDays = ex.days; pending = ''; continue; }
        if (hasLetters(subject) && !HEADER_NOISE.test(subject)) pending = subject;
        continue;
      }
      if (!hasLetters(subject)) subject = '';
      if (!subject && pending) subject = pending;
      pending = '';
      const days = ex.days.length ? ex.days : curDays;
      const it = makeItem(subject, days, t, { link });
      if (!subject) open = it; else open = null;
      items.push(it);
    }
    const kept = [];
    items.forEach((it) => {
      if (!it.subject) { skipped++; return; }
      if (isBreak(it.subject)) { skipped++; return; }
      kept.push(finishItem(it));
    });
    return { items: mergeDays(kept), skipped };
  }

  function parseText(text) { return Object.assign({ mode: 'list' }, parseLines(String(text).split(/\r?\n/))); }

  /* ------------------------------------------------------------------ */
  /* word boxes -> lines                                                 */
  /* ------------------------------------------------------------------ */
  function prepWords(words) {
    return words.map((w) => ({ text: String(w.text || '').trim(), x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 }))
      .filter((w) => w.text)
      .map((w) => Object.assign(w, { cx: (w.x0 + w.x1) / 2, cy: (w.y0 + w.y1) / 2, h: Math.max(1, w.y1 - w.y0) }));
  }
  function groupLines(words, mh) {
    const ws = words.slice().sort((a, b) => a.cy - b.cy);
    const lines = [];
    ws.forEach((w) => {
      const l = lines.find((ln) => Math.abs(ln.cy - w.cy) <= Math.max(mh * 0.6, 3));
      if (l) { l.words.push(w); l.cy = (l.cy * (l.words.length - 1) + w.cy) / l.words.length; } else lines.push({ cy: w.cy, words: [w] });
    });
    lines.forEach((l) => {
      l.words.sort((a, b) => a.x0 - b.x0);
      l.text = l.words.map((w) => w.text).join(' ');
      l.y0 = Math.min(...l.words.map((w) => w.y0)); l.y1 = Math.max(...l.words.map((w) => w.y1));
    });
    return lines.sort((a, b) => a.cy - b.cy);
  }

  /* ------------------------------------------------------------------ */
  /* grid mode: days across the top, times down the side                 */
  /* ------------------------------------------------------------------ */
  function findHeader(lines) {
    let best = null;
    for (const ln of lines) {
      const real = ln.words.filter((w) => !HEADER_NOISE.test(w.text));
      const dw = [], seen = new Set();
      ln.words.forEach((w) => { const d = dayIdx(w.text); if (d >= 0 && !seen.has(d)) { seen.add(d); dw.push({ w, d }); } });
      if (dw.length >= 3 && dw.length >= real.length * 0.6) { if (!best || dw.length > best.dw.length) best = { ln, dw }; }
    }
    return best;
  }

  function parseGrid(words, lines, header, mh) {
    const cols = header.dw.slice().sort((a, b) => a.w.cx - b.w.cx);
    const bounds = cols.map((c, i) => {
      const prev = cols[i - 1], next = cols[i + 1];
      const left = prev ? (prev.w.cx + c.w.cx) / 2 : c.w.cx - (next.w.cx - c.w.cx) / 2;
      const right = next ? (next.w.cx + c.w.cx) / 2 : c.w.cx + (c.w.cx - prev.w.cx) / 2;
      return { d: c.d, left, right };
    });
    const timeRight = bounds[0].left;
    const headerBottom = header.ln.y1;

    // time labels in the left margin
    const leftWords = words.filter((w) => w.cx < timeRight && w.cy > headerBottom - mh * 0.2);
    const labelLines = groupLines(leftWords, mh);
    let rows = [];
    labelLines.forEach((ln) => { const t = findTime(ln.text); if (t) rows.push({ cy: ln.cy, start: t.start, end: t.end, warn: t.warn || [] }); });
    rows.sort((a, b) => a.cy - b.cy);

    const colText = (b) => words.filter((w) => w.cx >= b.left && w.cx < b.right && w.cy > headerBottom + mh * 0.2);
    const items = [];
    let skipped = 0;

    if (rows.length) {
      const pitch = rows.length > 1 ? median(rows.slice(1).map((r, i) => r.cy - rows[i].cy)) : mh * 3;
      rows.forEach((r, i) => {
        r.top = i === 0 ? r.cy - pitch / 2 : (rows[i - 1].cy + r.cy) / 2;
        r.bottom = i === rows.length - 1 ? r.cy + pitch / 2 : (r.cy + rows[i + 1].cy) / 2;
        if (r.end == null) {
          if (i + 1 < rows.length) r.end = rows[i + 1].start;
          else r.end = r.start + Math.round(median(rows.slice(1).map((x, k) => x.start - rows[k].start).filter((v) => v > 0)) || 60);
          r.endGuessed = i === rows.length - 1;
        }
      });
      const rowOf = (cy) => rows.findIndex((r) => cy >= r.top && cy < r.bottom);
      bounds.forEach((b) => {
        const lns = groupLines(colText(b), mh);
        const blocks = []; // {row, lines[]}
        lns.forEach((ln) => {
          const ri = rowOf(ln.cy); if (ri < 0) return;
          const last = blocks[blocks.length - 1];
          if (last && last.row === ri) last.lines.push(ln.text); else blocks.push({ row: ri, lines: [ln.text] });
        });
        const day = []; // per column items before merging adjacent rows
        blocks.forEach((bk) => {
          const text = bk.lines.join(' \n ');
          const subj = subjectFromLines(bk.lines);
          if (!subj.subject) return;
          if (isBreak(subj.subject)) { skipped++; return; }
          const r = rows[bk.row];
          day.push({ subject: subj.subject, teacher: subj.teacher, row: bk.row, rowEnd: bk.row, start: r.start, end: r.end, warn: (r.warn || []).concat(r.endGuessed ? ['noEnd'] : []), own: findTime(text) });
        });
        // join adjacent rows with the same subject (a class that spans two time slots)
        const joined = [];
        day.forEach((it) => {
          const p = joined[joined.length - 1];
          if (p && p.subject.toLowerCase() === it.subject.toLowerCase() && it.row === p.rowEnd + 1) { p.end = it.end; p.rowEnd = it.row; } else joined.push(it);
        });
        joined.forEach((it) => {
          let t = { start: it.start, end: it.end, warn: it.warn };
          if (it.own && it.own.end != null) t = { start: it.own.start, end: it.own.end, warn: it.own.warn };
          items.push(finishItem(makeItem(it.subject, [b.d], t, { teacher: it.teacher })));
        });
      });
    } else {
      // no time column: each cell has to carry its own time
      bounds.forEach((b) => {
        const lns = groupLines(colText(b), mh);
        const blocks = []; let cur = null;
        lns.forEach((ln) => {
          if (cur && ln.y0 - cur.y1 <= mh * 1.1) { cur.lines.push(ln.text); cur.y1 = ln.y1; } else { cur = { lines: [ln.text], y1: ln.y1 }; blocks.push(cur); }
        });
        blocks.forEach((bk) => {
          const text = bk.lines.join(' ');
          const t = findTime(text); const subj = subjectFromLines(bk.lines.map((l) => { const x = findTime(l); return x ? l.slice(0, x.index) + ' ' + l.slice(x.index + x.length) : l; }));
          if (!subj.subject || isBreak(subj.subject)) return;
          items.push(finishItem(makeItem(subj.subject, [b.d], t, { teacher: subj.teacher })));
        });
      });
    }
    return { items: mergeDays(items), skipped };
  }

  /** First readable line of a cell = subject; a "Mr./Ms. ..." line = teacher. */
  function subjectFromLines(lines) {
    let subject = '', teacher = '';
    lines.forEach((l) => {
      const clean = cleanSubject(l);
      if (!clean) return;
      if (!teacher && TEACHER_RE.test(clean)) { teacher = clean.slice(0, 60); return; }
      if (!subject && hasLetters(clean)) subject = clean;
    });
    return { subject, teacher };
  }

  function parseWords(rawWords) {
    const words = prepWords(rawWords);
    if (!words.length) return { items: [], mode: 'none', skipped: 0, text: '' };
    const mh = median(words.map((w) => w.h));
    const lines = groupLines(words, mh);
    const text = lines.map((l) => l.text).join('\n');
    const header = findHeader(lines);
    if (header) {
      const g = parseGrid(words, lines, header, mh);
      if (g.items.length) return Object.assign({ mode: 'grid', text }, g);
    }
    return Object.assign({ mode: 'list', text }, parseLines(lines.map((l) => l.text)));
  }

  /* ------------------------------------------------------------------ */
  /* tables: CSV and Excel                                               */
  /* ------------------------------------------------------------------ */
  const COLNAMES = {
    subject: /^(subject|subjects|course|class|title|name|course ?title|subject ?name|description)$/i,
    days: /^(day|days|weekday|weekdays|schedule ?days?)$/i,
    time: /^(time|times|oras|schedule|hours?)$/i,
    start: /^(start|start ?time|from|begin|time ?in)$/i,
    end: /^(end|end ?time|to|until|time ?out|finish)$/i,
    link: /^(link|meet|meet ?link|google ?meet|url|meeting|meeting ?link)$/i,
    teacher: /^(teacher|instructor|professor|prof|faculty|adviser|teacher ?name)$/i
  };

  function parseTable(rows, spans) {
    rows = rows.map((r) => r.map((c) => String(c == null ? '' : c).replace(/\r/g, '').trim()));
    const text = rows.map((r) => r.filter(Boolean).join('  ')).filter(Boolean).join('\n');
    // 1) grid: a row with 3+ day names
    for (let ri = 0; ri < Math.min(rows.length, 8); ri++) {
      const dc = []; const seen = new Set();
      rows[ri].forEach((c, ci) => { const d = dayIdx(c); if (d >= 0 && !seen.has(d)) { seen.add(d); dc.push({ ci, d }); } });
      if (dc.length >= 3) {
        const g = tableGrid(rows, ri, dc, spans || {});
        if (g.items.length) return Object.assign({ mode: 'table-grid', text }, g);
      }
    }
    // 2) records with a header row (Subject, Day, Time ...)
    for (let ri = 0; ri < Math.min(rows.length, 5); ri++) {
      const map = {};
      rows[ri].forEach((c, ci) => { for (const k in COLNAMES) if (!(k in map) && COLNAMES[k].test(c.trim())) map[k] = ci; });
      if (map.subject !== undefined && (map.days !== undefined || map.time !== undefined) && (map.time !== undefined || map.start !== undefined)) {
        const r = tableRecords(rows, ri, map);
        if (r.items.length) return Object.assign({ mode: 'table-records', text }, r);
      }
    }
    // 3) fall back to reading each row as a line of text
    return Object.assign({ mode: 'list', text }, parseLines(rows.map((r) => r.filter(Boolean).join('  '))));
  }

  function tableRecords(rows, hr, map) {
    const items = []; let skipped = 0;
    for (let ri = hr + 1; ri < rows.length; ri++) {
      const r = rows[ri]; if (!r.some(Boolean)) continue;
      const subject = cleanSubject(r[map.subject] || '');
      if (!subject) continue;
      if (isBreak(subject)) { skipped++; continue; }
      const days = map.days !== undefined ? extractDays(r[map.days] || '').days : extractDays(r[map.time] || '').days;
      let t = null;
      if (map.start !== undefined && map.end !== undefined && r[map.start] && r[map.end]) t = findTime(r[map.start] + ' - ' + r[map.end]);
      if (!t && map.time !== undefined) t = findTime(r[map.time] || '');
      if (!t && map.start !== undefined) t = findTime(r[map.start] || '');
      const lm = map.link !== undefined ? LINK_RE.exec(r[map.link] || '') : null;
      items.push(finishItem(makeItem(subject, days, t, { link: lm ? lm[0] : '', teacher: map.teacher !== undefined ? cleanSubject(r[map.teacher] || '').slice(0, 60) : '' })));
    }
    return { items: mergeDays(items), skipped };
  }

  function tableGrid(rows, hr, dc, spans) {
    const firstDay = Math.min(...dc.map((x) => x.ci));
    const labels = [];
    for (let ri = hr + 1; ri < rows.length; ri++) {
      const label = rows[ri].slice(0, firstDay).join(' ');
      const t = findTime(label);
      labels.push({ ri, t });
    }
    const timed = labels.filter((l) => l.t);
    const items = []; let skipped = 0;
    // end of a row when the label is a single time = start of the next labelled row
    const rowSpan = (ri) => {
      const l = labels.find((x) => x.ri === ri); if (!l || !l.t) return null;
      if (l.t.end != null) return { start: l.t.start, end: l.t.end, warn: l.t.warn };
      const idx = timed.indexOf(l), nx = timed[idx + 1];
      if (nx) return { start: l.t.start, end: nx.t.start, warn: l.t.warn };
      const step = median(timed.slice(1).map((x, k) => x.t.start - timed[k].t.start).filter((v) => v > 0)) || 60;
      return { start: l.t.start, end: l.t.start + step, warn: (l.t.warn || []).concat(['noEnd']) };
    };
    dc.forEach(({ ci, d }) => {
      const col = [];
      timed.forEach((l) => {
        const cell = rows[l.ri][ci]; if (!cell) return;
        const lines = cell.split(/\n/).map((x) => x.trim()).filter(Boolean);
        const subj = subjectFromLines(lines);
        if (!subj.subject) return;
        if (isBreak(subj.subject)) { skipped++; return; }
        let t = rowSpan(l.ri);
        const span = spans[l.ri + ',' + ci];
        if (span && span > 1) { const last = rowSpan(l.ri + span - 1); if (last) t = { start: t.start, end: last.end, warn: t.warn }; }
        col.push({ subject: subj.subject, teacher: subj.teacher, ri: l.ri, spanned: !!(span && span > 1), start: t.start, end: t.end, warn: t.warn || [] });
      });
      const joined = [];
      col.forEach((it) => {
        const p = joined[joined.length - 1];
        const prevTimedIdx = p ? timed.findIndex((x) => x.ri === p.ri) : -1;
        const adjacent = p && prevTimedIdx >= 0 && timed[prevTimedIdx + 1] && timed[prevTimedIdx + 1].ri === it.ri && p.end === it.start;
        if (p && !p.spanned && !it.spanned && adjacent && p.subject.toLowerCase() === it.subject.toLowerCase()) { p.end = it.end; p.ri = it.ri; } else joined.push(it);
      });
      joined.forEach((it) => items.push(finishItem(makeItem(it.subject, [d], { start: it.start, end: it.end, warn: it.warn }, { teacher: it.teacher }))));
    });
    return { items: mergeDays(items), skipped };
  }

  /** Simple CSV/TSV reader (handles quotes). */
  function parseCSV(text) {
    const first = text.split(/\r?\n/, 1)[0] || '';
    const delim = (first.match(/\t/g) || []).length >= 2 ? '\t' : ((first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',');
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
    row.push(cell); rows.push(row);
    return rows.filter((r) => r.some((x) => String(x).trim()));
  }

  function parseDelimitedOrText(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const delimited = lines.length > 1 && lines.slice(0, 5).every((l) => (l.match(/[,;\t]/g) || []).length >= 2);
    if (delimited) return parseTable(parseCSV(text));
    return parseText(text);
  }

  /* ------------------------------------------------------------------ */
  /* Reading files in the browser                                        */
  /* ------------------------------------------------------------------ */
  const config = {
    tesseractSrc: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
    tesseractOptions: {}, // e.g. { workerPath, corePath, langPath } to self-host
    pdfSrc: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
    pdfWorkerSrc: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
    xlsxSrc: 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
    maxBytes: 15 * 1024 * 1024,
    psm: '11'
  };
  const loaded = {};
  function loadScript(src) {
    if (loaded[src]) return loaded[src];
    loaded[src] = new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = src; s.async = true;
      s.onload = () => res(); s.onerror = () => { delete loaded[src]; rej(new Error('script:' + src)); };
      document.head.appendChild(s);
    });
    return loaded[src];
  }

  function fileKind(file) {
    const n = (file.name || '').toLowerCase(), ty = file.type || '';
    if (/^image\//.test(ty) || /\.(png|jpe?g|webp|bmp|gif)$/.test(n)) return /heic|heif/.test(ty + n) ? 'heic' : 'image';
    if (/\.hei[cf]$/.test(n)) return 'heic';
    if (ty === 'application/pdf' || /\.pdf$/.test(n)) return 'pdf';
    if (/\.(xlsx|xlsm|xls|ods)$/.test(n) || /spreadsheet|excel/.test(ty)) return 'sheet';
    if (/\.(csv|tsv)$/.test(n) || ty === 'text/csv') return 'csv';
    if (/\.txt$/.test(n) || ty === 'text/plain') return 'text';
    return 'unknown';
  }

  /** Make a phone photo easier to read: sensible size, grayscale, stretched contrast. */
  /** Unsharp mask: tightens soft text from slightly blurry photos. */
  function sharpen(d, w, h) {
    const src = new Uint8ClampedArray(w * h); for (let i = 0; i < src.length; i++) src[i] = d[i * 4];
    const tmp = new Float32Array(w * h), blur = new Float32Array(w * h), r = 2;
    for (let y = 0; y < h; y++) { let acc = 0; for (let x = -r; x <= r; x++) acc += src[y * w + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) { tmp[y * w + x] = acc / (2 * r + 1); acc += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)]; } }
    for (let x = 0; x < w; x++) { let acc = 0; for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) { blur[y * w + x] = acc / (2 * r + 1); acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; } }
    for (let i = 0; i < src.length; i++) { const v = Math.max(0, Math.min(255, src[i] + 1.5 * (src[i] - blur[i]))); d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; }
  }

  async function prepImage(blob) {
    let bmp;
    try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (_) { bmp = await createImageBitmap(blob); }
    const target = bmp.width < 1600 ? 2 : (bmp.width > 3200 ? 3200 / bmp.width : 1);
    const w = Math.round(bmp.width * target), h = Math.round(bmp.height * target);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.imageSmoothingQuality = 'high'; g.drawImage(bmp, 0, 0, w, h);
    const img = g.getImageData(0, 0, w, h), d = img.data, hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) { const v = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = d[i + 1] = d[i + 2] = v; hist[v]++; }
    const total = w * h; let lo = 0, hi = 255, acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > total * 0.01) { lo = v; break; } }
    acc = 0; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > total * 0.01) { hi = v; break; } }
    const span = Math.max(40, hi - lo);
    for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, ((d[i] - lo) * 255) / span)); d[i] = d[i + 1] = d[i + 2] = v; }
    if ((typeof window !== 'undefined' && window.__sharpen !== false)) sharpen(d, w, h);
    g.putImageData(img, 0, 0);
    return deskew(c);
  }

  /** Straighten a slightly tilted photo: pick the angle where text lines line up best. */
  function deskew(canvas) {
    try {
      const sw = Math.min(700, canvas.width), sh = Math.max(1, Math.round(canvas.height * sw / canvas.width));
      const sm = document.createElement('canvas'); sm.width = sw; sm.height = sh;
      const sg = sm.getContext('2d', { willReadFrequently: true });
      sg.drawImage(canvas, 0, 0, sw, sh);
      const data = sg.getImageData(0, 0, sw, sh).data, xs = [], ys = [];
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (data[(y * sw + x) * 4] < 110) { xs.push(x); ys.push(y); }
      if (xs.length < 200) return canvas;
      const stride = Math.max(1, Math.floor(xs.length / 40000));
      const score = (deg) => {
        const r = deg * Math.PI / 180, cs = Math.cos(r), sn = Math.sin(r), off = sw * 0.5 + 10, bins = new Float64Array(sh + sw + 40);
        for (let i = 0; i < xs.length; i += stride) { const v = Math.round(ys[i] * cs - xs[i] * sn + off); if (v >= 0 && v < bins.length) bins[v]++; }
        let sum = 0, sum2 = 0; for (let i = 0; i < bins.length; i++) { sum += bins[i]; sum2 += bins[i] * bins[i]; }
        return sum2 / (sum || 1);
      };
      let best = 0, bestScore = score(0);
      for (let a = -6; a <= 6; a += 0.5) { const sc = score(a); if (sc > bestScore) { bestScore = sc; best = a; } }
      for (let a = best - 0.5; a <= best + 0.5; a += 0.1) { const sc = score(a); if (sc > bestScore) { bestScore = sc; best = a; } }
      if (Math.abs(best) < 0.4 || bestScore < score(0) * 1.03) return canvas;
      const out = document.createElement('canvas'); out.width = canvas.width; out.height = canvas.height;
      const og = out.getContext('2d');
      og.fillStyle = '#fff'; og.fillRect(0, 0, out.width, out.height);
      og.translate(out.width / 2, out.height / 2); og.rotate(-best * Math.PI / 180); og.drawImage(canvas, -out.width / 2, -out.height / 2);
      return out;
    } catch (_) { return canvas; }
  }

  /** OCR one canvas. Tries several page-layout modes and keeps the one that finds the most classes. */
  async function ocrCanvas(canvas, onProgress, parse) {
    await loadScript(config.tesseractSrc);
    const T = root.Tesseract;
    const worker = await T.createWorker('eng', 1, Object.assign({
      logger: (m) => { if (onProgress && m.status) onProgress(m.status, m.progress || 0); }
    }, config.tesseractOptions));
    const toWords = (data) => (data.words || []).map((w) => ({ text: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 }));
    try {
      let best = null;
      for (const psm of [config.psm, '6', '4', '3']) {
        await worker.setParameters({ tessedit_pageseg_mode: psm, preserve_interword_spaces: '1' });
        const { data } = await worker.recognize(canvas);
        const words = toWords(data);
        if (!parse) return words;
        const r = parse(words);
        if (!best || r.items.length > best.items.length) best = r;
        if (best.items.length >= 3) break;
      }
      return best;
    } finally { try { await worker.terminate(); } catch (_) { /* ignore */ } }
  }
  async function readPdf(file, onProgress) {
    await loadScript(config.pdfSrc);
    const pdfjs = root.pdfjsLib; pdfjs.GlobalWorkerOptions.workerSrc = config.pdfWorkerSrc;
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const all = []; let text = '', skipped = 0, mode = 'list', preview = null;
    for (let p = 1; p <= Math.min(doc.numPages, 6); p++) {
      if (onProgress) onProgress('reading', p / Math.min(doc.numPages, 6));
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      let words = [];
      tc.items.forEach((it) => {
        if (!it.str || !it.str.trim()) return;
        const fs = Math.abs(it.transform[3]) || it.height || 10;
        const x = it.transform[4], yb = vp.height - it.transform[5];
        words.push({ text: it.str, x0: x, x1: x + (it.width || fs * it.str.length * 0.5), y0: yb - fs, y1: yb });
      });
      if (p === 1) { // preview image of page 1
        const sv = page.getViewport({ scale: 1.4 }), cv = document.createElement('canvas');
        cv.width = sv.width; cv.height = sv.height;
        await page.render({ canvasContext: cv.getContext('2d'), viewport: sv }).promise;
        preview = cv.toDataURL('image/jpeg', 0.8);
        if (words.length < 5) { // scanned PDF: read the picture instead
          const cv2 = document.createElement('canvas'), v2 = page.getViewport({ scale: 2.5 });
          cv2.width = v2.width; cv2.height = v2.height;
          const g2 = cv2.getContext('2d'); g2.fillStyle = '#fff'; g2.fillRect(0, 0, cv2.width, cv2.height);
          await page.render({ canvasContext: g2, viewport: v2 }).promise;
          words = await ocrCanvas(cv2, onProgress);
        }
      }
      const r = parseWords(words);
      all.push(...r.items); text += (text ? '\n' : '') + r.text; skipped += r.skipped || 0; mode = r.mode;
    }
    return { items: mergeDays(all), text, skipped, mode, preview };
  }

  async function readSheet(file) {
    await loadScript(config.xlsxSrc);
    const wb = root.XLSX.read(await file.arrayBuffer(), { type: 'array' });
    let best = { items: [] };
    for (const name of wb.SheetNames.slice(0, 5)) {
      const ws = wb.Sheets[name];
      const rows = root.XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: false });
      const full = root.XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true });
      // merged cells: copy the value to the first cell only, remember how many rows it spans
      const spans = {}; const grid = full.map((r) => r.slice());
      (ws['!merges'] || []).forEach((m) => { if (m.e.r > m.s.r) spans[m.s.r + ',' + m.s.c] = m.e.r - m.s.r + 1; });
      // keep blank rows out but keep indices consistent with spans: use the full grid
      const r = parseTable(grid.some((x) => x.some((c) => String(c).trim())) ? grid : rows, spans);
      if (r.items.length > best.items.length) best = r;
    }
    return best;
  }

  /**
   * Read a file and return { items, text, skipped, mode, kind, preview }.
   * Throws Error with .code in: 'toobig', 'heic', 'unknown', 'lib', 'read'.
   */
  async function readFile(file, onProgress) {
    const kind = fileKind(file);
    const fail = (code) => { const e = new Error(code); e.code = code; return e; };
    if (file.size > config.maxBytes) throw fail('toobig');
    if (kind === 'heic') throw fail('heic');
    if (kind === 'unknown') throw fail('unknown');
    try {
      if (kind === 'image') {
        if (onProgress) onProgress('loading', 0);
        const canvas = await prepImage(file);
        const r = await ocrCanvas(canvas, onProgress, parseWords);
        return Object.assign(r, { kind, preview: URL.createObjectURL(file) });
      }
      if (kind === 'pdf') { const r = await readPdf(file, onProgress); return Object.assign(r, { kind }); }
      if (kind === 'sheet') { const r = await readSheet(file); return Object.assign({ kind, preview: null }, r); }
      const text = await file.text();
      const r = parseDelimitedOrText(text);
      return Object.assign(r, { kind, preview: null });
    } catch (e) {
      if (e && e.code) throw e;
      const err = new Error(String(e && e.message || e)); err.code = /^script:/.test(err.message) ? 'lib' : 'read'; throw err;
    }
  }

  const api = { parseWords, parseTable, parseText, parseCSV, parseDelimitedOrText, findTime, extractDays, readFile, fileKind, config, hhmm, prepImage, deskew };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ScheduleImport = api;
})(typeof window !== 'undefined' ? window : globalThis);
