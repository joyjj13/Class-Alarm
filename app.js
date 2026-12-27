/**
 * Class Alarm - application logic (merged version)
 *
 * Days are indexed Monday = 0 ... Sunday = 6 everywhere in this file.
 * Data lives in localStorage. When the page runs inside Claude (window.claude exists)
 * and the viewer is signed in, the same data also syncs to a private cloud database.
 */
(() => {
  'use strict';

  /* ---------- constants ---------- */
  const COLORS = ['#4F46E5', '#0EA5E9', '#10B981', '#F59E0B', '#EF4444', '#EC4899', '#8B5CF6'];
  const SOUNDS = ['chime', 'bell', 'digital', 'sunrise', 'custom'];
  const MAX_SOUND_BYTES = 10 * 1024 * 1024;
  const GRACE = 180; // seconds after the ring time during which the alarm still rings
  const LS_LOCAL = 'ca.local', LS_CACHE = 'ca.cache', LS_ONBOARD = 'ca.onboarded', LS_OLD = 'classAlarm_v1';
  const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  /* ---------- tiny helpers ---------- */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const audio = () => window.alarmAudio;

  function readLS(k) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (_) { return null; } }
  function writeLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* quota or blocked */ } }
  function delLS(k) { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } }

  /* ---------- state ---------- */
  const defaults = () => ({
    days: [false, false, false, false, false, false, false],
    lead: 0, snooze: 5, sound: 'chime', volume: 0.8,
    hour12: true, lang: 'en', theme: 'auto', tz: 'Asia/Manila',
    log: {} // "YYYY-MM-DD|classId" -> "done" | "skipped"
  });

  const S = {
    classes: [], prefs: defaults(),
    armed: false, view: 'home', selDay: 0,
    db: null, uid: null, base: '', sync: 'local', remoteReady: false, uploadOffer: false,
    ring: null, snoozed: {}, notified: {},
    editingId: null, deleteArm: false, wipeArm: false,
    testing: false, testTimer: null, sig: '', custom: null
  };

  function cleanClass(c) {
    return {
      id: String(c.id),
      subject: String(c.subject || '').slice(0, 60),
      days: (Array.isArray(c.days) ? c.days : []).map(Number).filter((d) => d >= 0 && d <= 6),
      start: String(c.start || '08:00'),
      end: String(c.end || '09:00'),
      link: String(c.link || ''),
      teacher: String(c.teacher || '').slice(0, 60),
      color: COLORS.includes(c.color) ? c.color : COLORS[0],
      sound: SOUNDS.includes(c.sound) ? c.sound : ''
    };
  }

  function mergePrefs(p) {
    const d = defaults();
    const o = Object.assign(d, p || {});
    o.days = (Array.isArray(o.days) && o.days.length === 7) ? o.days.map(Boolean) : defaults().days;
    o.log = (o.log && typeof o.log === 'object') ? o.log : {};
    if (!SOUNDS.includes(o.sound)) o.sound = 'chime';
    o.volume = Math.min(1, Math.max(0.1, Number(o.volume) || 0.8));
    return o;
  }

  function sampleClasses() {
    const mk = (n, s, e, subj, color) => cleanClass({ id: 'sample-' + n, subject: subj, days: [0], start: s, end: e, link: 'meet.google.com/abc-defg-hij', teacher: '', color, sound: '' });
    return [mk('math', '08:00', '09:00', 'Math', COLORS[0]), mk('english', '09:30', '10:30', 'English', COLORS[1]), mk('science', '13:00', '14:00', 'Science', COLORS[2])];
  }

  /** Convert data saved by the earlier "classAlarm_v1" layout (Sunday = 0) into this layout. */
  function migrateOld() {
    const old = readLS(LS_OLD);
    if (!old || !Array.isArray(old.classes)) return null;
    const classes = old.classes.map((c) => cleanClass({
      id: c.id, subject: c.subject, days: (c.days || []).map((d) => (Number(d) + 6) % 7),
      start: c.startTime, end: c.endTime, link: c.meetLink, teacher: c.teacher, color: c.color, sound: c.sound
    }));
    const p = defaults(), dt = old.dayToggles || {}, s = old.settings || {};
    for (let d = 0; d < 7; d++) p.days[(d + 6) % 7] = !!dt[d];
    p.sound = SOUNDS.includes(s.sound) ? s.sound : p.sound;
    p.volume = (Number(s.volume) || 80) / 100;
    p.lead = Number(s.ringBeforeMinutes) || 0;
    p.snooze = Number(s.snoozeMinutes) || 5;
    p.theme = s.theme === 'light' ? 'light' : 'dark';
    p.hour12 = s.timeFormat !== '24h';
    p.tz = s.timezone || p.tz;
    p.lang = s.language === 'fil' ? 'fil' : 'en';
    return { classes, prefs: p };
  }

  /* ---------- i18n ---------- */
  function t(key, vars) {
    const lang = S.prefs.lang === 'fil' ? 'fil' : 'en';
    let s = (window.I18N[lang] && window.I18N[lang][key] !== undefined) ? window.I18N[lang][key] : (window.I18N.en[key] !== undefined ? window.I18N.en[key] : key);
    if (typeof s === 'string' && vars) Object.keys(vars).forEach((k) => { s = s.split('{' + k + '}').join(vars[k]); });
    return s;
  }

  /* ---------- time ---------- */
  function nowIn(tz) {
    const opts = { weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' };
    let parts;
    try { parts = new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: tz }, opts)).formatToParts(new Date()); }
    catch (_) { parts = new Intl.DateTimeFormat('en-US', opts).formatToParts(new Date()); }
    const g = (type) => parts.find((p) => p.type === type).value;
    return {
      dow: Math.max(0, WD.indexOf(g('weekday'))),
      secs: (Number(g('hour')) % 24) * 3600 + Number(g('minute')) * 60 + Number(g('second')),
      date: g('year') + '-' + g('month') + '-' + g('day')
    };
  }
  const toSecs = (hhmm) => { const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || ''); return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 : 0; };
  function fmtSecs(s, withSeconds) {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const tail = withSeconds ? ':' + pad(sec) : '';
    if (!S.prefs.hour12) return pad(h) + ':' + pad(m) + tail;
    return ((h % 12) || 12) + ':' + pad(m) + tail + ' ' + (h < 12 ? 'AM' : 'PM');
  }
  const fmtTime = (hhmm) => fmtSecs(toSecs(hhmm), false);
  function fmtSpan(total) {
    total = Math.max(0, Math.floor(total));
    const d = Math.floor(total / 86400), h = Math.floor((total % 86400) / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    if (d > 0) return d + 'd ' + h + 'h ' + pad(m) + 'm';
    if (h > 0) return h + ':' + pad(m) + ':' + pad(s);
    return pad(m) + ':' + pad(s);
  }

  /** Returns a clean https://meet.google.com/... URL, '' for empty input, or null when invalid. */
  function safeMeet(v) {
    v = String(v || '').trim();
    if (!v) return '';
    const m = /^(?:https?:\/\/)?(?:www\.)?meet\.google\.com\/([a-z0-9][a-z0-9\-_?=&.\/]*)$/i.exec(v);
    return m ? 'https://meet.google.com/' + m[1] : null;
  }
  const shortLink = (url) => String(url || '').replace(/^https?:\/\//i, '');

  /* ---------- persistence ---------- */
  function mirror() { writeLS(S.db ? LS_CACHE : LS_LOCAL, { classes: S.classes, prefs: S.prefs }); }
  function pruneLog() {
    const keys = Object.keys(S.prefs.log).sort();
    if (keys.length > 120) keys.slice(0, keys.length - 120).forEach((k) => delete S.prefs.log[k]);
  }
  function setSync(s) { S.sync = s; paintSync(); }
  function dbErr() { setSync(navigator.onLine ? 'syncing' : 'offline'); }

  function persistClass(c) {
    const i = S.classes.findIndex((x) => x.id === c.id);
    if (i >= 0) S.classes[i] = c; else S.classes.push(c);
    mirror();
    if (S.db) { setSync('syncing'); try { S.db.doc(S.base + '/' + c.id).set(Object.assign({ kind: 'class' }, c)).catch(dbErr); } catch (_) { dbErr(); } }
  }
  function removeClass(id) {
    S.classes = S.classes.filter((x) => x.id !== id);
    mirror();
    if (S.db) { setSync('syncing'); try { S.db.doc(S.base + '/' + id).delete().catch(dbErr); } catch (_) { dbErr(); } }
  }
  function persistPrefs() {
    pruneLog(); mirror();
    if (S.db) { setSync('syncing'); try { S.db.doc(S.base + '/prefs').set(Object.assign({ kind: 'prefs' }, S.prefs)).catch(dbErr); } catch (_) { dbErr(); } }
  }

  /* ---------- status engine ---------- */
  const classesOn = (d) => S.classes.filter((c) => c.days.includes(d)).sort((a, b) => toSecs(a.start) - toSecs(b.start));
  const keyFor = (date, id) => date + '|' + id;

  function statusOf(c, now) {
    const key = keyFor(now.date, c.id), logv = S.prefs.log[key];
    const trig = toSecs(c.start) - S.prefs.lead * 60, end = toSecs(c.end);
    if (S.ring && S.ring.key === key) return 'ringing';
    if (logv === 'skipped') return 'skipped';
    if (logv === 'done') return 'done';
    if (!S.prefs.days[now.dow]) return 'off';
    if (S.snoozed[key] && Date.now() < S.snoozed[key]) return 'snoozed';
    if (now.secs < trig) return 'scheduled';
    if (now.secs < end) return 'live';
    return 'missed';
  }

  /** The next class whose alarm has not rung yet, looking up to a week ahead across switched-on days. */
  function nextUp(now) {
    for (let k = 0; k < 8; k++) {
      const d = (now.dow + k) % 7;
      if (!S.prefs.days[d]) continue;
      for (const c of classesOn(d)) {
        const trig = toSecs(c.start) - S.prefs.lead * 60;
        if (k === 0) {
          const key = keyFor(now.date, c.id);
          if (S.prefs.log[key]) continue;
          if (now.secs >= toSecs(c.end)) continue;
          const snoozing = S.snoozed[key] && Date.now() < S.snoozed[key];
          if (now.secs >= trig && !snoozing) continue;
          return { c, k, d, secsUntil: trig - now.secs, startIn: toSecs(c.start) - now.secs, snoozeLeft: snoozing ? (S.snoozed[key] - Date.now()) / 1000 : 0 };
        }
        return { c, k, d, secsUntil: k * 86400 + trig - now.secs, startIn: k * 86400 + toSecs(c.start) - now.secs, snoozeLeft: 0 };
      }
    }
    return null;
  }

  /* ---------- wake lock + notifications ---------- */
  let wake = null;
  async function holdWake() {
    try {
      if (navigator.wakeLock && !wake) {
        wake = await navigator.wakeLock.request('screen');
        wake.addEventListener('release', () => { wake = null; paintPermissions(); renderHeroState(); });
      }
    } catch (_) { wake = null; }
    paintPermissions(); renderHeroState();
  }
  async function dropWake() { try { if (wake) await wake.release(); } catch (_) { /* ignore */ } wake = null; paintPermissions(); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.armed) holdWake(); tick(); });

  async function askNotifications() {
    if (!('Notification' in window)) { toast(t('toastNotifNone')); paintPermissions(); return 'unsupported'; }
    let r = 'default';
    try { r = await Notification.requestPermission(); } catch (_) { r = Notification.permission; }
    paintPermissions();
    return r;
  }

  function notifyClass(c, key) {
    if (!('Notification' in window) || Notification.permission !== 'granted' || S.notified[key]) return;
    S.notified[key] = true;
    const title = c.subject + ' — ' + fmtTime(c.start);
    const body = t('alarmJoinBtn') + (c.link ? ' • ' + shortLink(c.link) : '');
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.ready.then((reg) => reg.showNotification(title, { body, icon: './icons/icon.svg', badge: './icons/icon.svg', tag: 'class-alarm-' + c.id, requireInteraction: true, data: { classId: c.id } })).catch(() => {});
      } else {
        const n = new Notification(title, { body, icon: './icons/icon.svg', tag: 'class-alarm-' + c.id });
        n.onclick = () => { window.focus(); n.close(); };
      }
    } catch (_) { /* ignore */ }
  }

  /* ---------- ringing ---------- */
  function ringFor(c, now, isTest) {
    const key = isTest ? 'test|test' : keyFor(now.date, c.id);
    S.ring = { key, c, test: !!isTest };
    stopTestSound();
    $('#alWhen').textContent = (!isTest && S.prefs.lead > 0) ? t('alStartLead', { n: S.prefs.lead }) : t('alStart');
    $('#alName').textContent = c.subject;
    $('#alTime').textContent = fmtTime(c.start) + ' – ' + fmtTime(c.end) + (c.teacher ? '  ·  ' + c.teacher : '');
    $('#alSnooze').textContent = t('alarmSnoozeBtn', { n: S.prefs.snooze });
    const link = safeMeet(c.link);
    $('#alMeetUrl').textContent = link ? shortLink(link) : '';
    for (const id of ['#alJoin', '#alDismiss']) {
      const el = $(id);
      if (link) { el.setAttribute('href', link); el.setAttribute('target', '_blank'); } else { el.removeAttribute('href'); el.removeAttribute('target'); }
    }
    $('#alJoin').classList.toggle('hidden', !link);
    $('#alHint').textContent = (link ? t('alarmHintLink') : t('alarmHintNoLink')) + (audio().unlocked ? '' : ' ' + t('alarmHintSound'));
    const todays = classesOn(now.dow), idx = todays.findIndex((x) => x.id === c.id), nx = (!isTest && idx >= 0) ? todays[idx + 1] : null;
    $('#alNext').textContent = nx ? t('alarmNextUp') + ' ' + nx.subject + ' (' + fmtTime(nx.start) + ')' : '';
    $('#alarm').classList.remove('hidden');
    document.title = t('appName') + ' – ' + c.subject;
    audio().setVolume(S.prefs.volume);
    audio().startLoop(c.sound || S.prefs.sound);
    try { if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 300]); } catch (_) { /* ignore */ }
    if (!isTest) notifyClass(c, key);
    paint(true);
  }

  function endRing(result) {
    if (!S.ring) return;
    const r = S.ring; S.ring = null;
    audio().stop();
    $('#alarm').classList.add('hidden');
    document.title = t('appName');
    if (!r.test && result !== 'snooze') {
      delete S.snoozed[r.key];
      if (result === 'done') { S.prefs.log[r.key] = 'done'; persistPrefs(); }
    }
    paint(true);
    if (!r.test) window.setTimeout(tick, 350); // back-to-back classes: arm the next one right away
  }

  $('#alJoin').addEventListener('click', () => endRing('done'));
  $('#alDismiss').addEventListener('click', () => endRing('done'));
  $('#alSnooze').addEventListener('click', () => {
    if (S.ring && !S.ring.test) S.snoozed[S.ring.key] = Date.now() + S.prefs.snooze * 60000;
    const n = S.prefs.snooze;
    endRing('snooze');
    toast(t('toastSnoozed', { n }));
  });

  /* ---------- 1-second loop ---------- */
  function tick() {
    const now = nowIn(S.prefs.tz);
    $('#liveClock').textContent = fmtSecs(now.secs, true);
    if (S.lastDate && S.lastDate !== now.date) { S.selDay = now.dow; S.notified = {}; S.sig = ''; }
    S.lastDate = now.date;

    if (!S.ring && S.prefs.days[now.dow]) {
      for (const c of classesOn(now.dow)) {
        const key = keyFor(now.date, c.id);
        if (S.prefs.log[key]) continue;
        const trig = toSecs(c.start) - S.prefs.lead * 60, end = toSecs(c.end), snz = S.snoozed[key];
        let go;
        if (snz) go = Date.now() >= snz && now.secs < end;
        else go = now.secs >= trig && now.secs < trig + GRACE && now.secs < end;
        if (go) { delete S.snoozed[key]; ringFor(c, now, false); break; }
      }
    } else if (S.ring && !S.ring.test && S.prefs.log[S.ring.key]) {
      endRing('remote'); // dismissed on another device
    }
    paint(false);
  }
  window.setInterval(tick, 1000);

  /* ---------- painting ---------- */
  function paint(force) {
    const now = nowIn(S.prefs.tz), nx = nextUp(now);
    const sts = classesOn(S.selDay).map((c) => c.id + ':' + (S.selDay === now.dow ? statusOf(c, now) : 'x')).join(',');
    const live = classesOn(now.dow).map((c) => statusOf(c, now)).join(',');
    const sig = [S.prefs.lang, S.armed, !!wake, S.prefs.days.join(''), S.selDay, sts, live, nx ? nx.c.id + nx.k + (nx.snoozeLeft ? 's' : '') : '-', S.uploadOffer, S.classes.length, S.prefs.hour12, S.prefs.lead, now.dow, S.prefs.tz].join('|');
    if (force || sig !== S.sig) {
      S.sig = sig;
      renderHome(now, nx);
      if (S.view === 'schedule') renderSchedule();
    }
    const cd = $('#heroCount');
    if (cd && nx) cd.textContent = fmtSpan(nx.snoozeLeft ? nx.snoozeLeft : (S.prefs.lead > 0 ? nx.secsUntil : nx.startIn));
  }

  function renderHeroState() {
    const btn = $('#startAlarmsBtn'), lbl = $('#startAlarmsLabel');
    btn.classList.toggle('armed', S.armed);
    $('#armedDot').classList.toggle('armed', S.armed);
    lbl.textContent = S.armed ? (wake ? t('alarmsArmedLabel') : t('alarmsArmedNoWake')) : t('startAlarmsBtn');
    $('#startAlarmsHint').classList.toggle('hidden', S.armed);
  }

  function renderHome(now, nx) {
    $('#homeHeading').textContent = t('daysFull')[now.dow];
    $('#todayDateText').textContent = now.date;
    $('#tzPill').textContent = S.prefs.tz;
    renderHeroState();

    // in-progress banner (first unhandled class that already started)
    const banner = $('#inProgressBanner');
    const ongoing = S.prefs.days[now.dow] && !S.ring ? classesOn(now.dow).find((c) => statusOf(c, now) === 'live') : null;
    if (ongoing) {
      $('#inProgressSubject').textContent = ongoing.subject;
      $('#inProgressTime').textContent = fmtTime(ongoing.start) + ' – ' + fmtTime(ongoing.end);
      const j = $('#inProgressJoinBtn'), link = safeMeet(ongoing.link);
      if (link) { j.setAttribute('href', link); j.classList.remove('hidden'); } else { j.removeAttribute('href'); j.classList.add('hidden'); }
      j.dataset.join = keyFor(now.date, ongoing.id);
      banner.classList.remove('hidden');
    } else banner.classList.add('hidden');

    // next class
    const badge = $('#nextClassStatus'), body = $('#nextClassBody');
    if (!nx) {
      badge.className = 'status-badge'; badge.textContent = '';
      const anyOn = S.prefs.days.some(Boolean);
      body.innerHTML = '<h3 class="next-class-title">' + esc(anyOn ? t('noMoreToday') : t('noNextTitle')) + '</h3><p class="empty-inline">' + esc(t('noNextDesc')) + '</p>';
    } else {
      const st = nx.k === 0 ? statusOf(nx.c, now) : 'scheduled';
      badge.className = 'status-badge status-' + st; badge.textContent = t('status' + st[0].toUpperCase() + st.slice(1));
      const when = nx.k === 0 ? fmtTime(nx.c.start) : t('nextOnDay', { day: t('daysFull')[nx.d], time: fmtTime(nx.c.start) });
      const label = nx.snoozeLeft ? t('statusSnoozed') : (S.prefs.lead > 0 ? t('alarmRingsIn') : t('classStartsIn'));
      body.innerHTML = '<div class="next-class-main"><div><h3 class="next-class-title" style="color:' + esc(nx.c.color) + '">' + esc(nx.c.subject) + '</h3>' +
        '<p class="next-class-meta num">' + esc(when) + ' – ' + esc(fmtTime(nx.c.end)) + (nx.c.teacher ? ' • ' + esc(nx.c.teacher) : '') + '</p></div>' +
        '<div class="countdown-box"><span class="countdown-label">' + esc(label) + '</span><span class="countdown-value" id="heroCount"></span></div></div>';
    }

    // day tiles
    $('#dayTogglesGrid').innerHTML = t('daysShort').map((d, i) => {
      const n = classesOn(i).length, on = S.prefs.days[i];
      return '<div class="day-tile' + (on ? ' enabled' : '') + (i === S.selDay ? ' selected' : '') + (i === now.dow ? ' today' : '') + '" data-tile="' + i + '">' +
        '<button type="button" class="day-name" data-pick="' + i + '" aria-label="' + esc(t('daysFull')[i]) + '">' + esc(d) + '</button>' +
        '<button type="button" class="toggle-switch" role="switch" aria-checked="' + on + '" data-day="' + i + '" aria-label="' + esc(t('daysFull')[i]) + ' alarm"></button>' +
        '<span class="day-count num">' + n + '</span></div>';
    }).join('');

    // class list for the selected day
    $('#selectedDayLabel').textContent = t('daysFull')[S.selDay];
    const list = classesOn(S.selDay), box = $('#todayClassList'), isToday = S.selDay === now.dow;
    if (!list.length) { box.innerHTML = '<p class="empty-inline">' + esc(t('noClassesForDay')) + '</p>'; return; }
    box.innerHTML = (!S.prefs.days[S.selDay] ? '<p class="empty-inline" style="margin:0">' + esc(t('daysFull')[S.selDay] + ' ' + t('dayTurnedOff')) + '</p>' : '') + list.map((c) => {
      const st = isToday ? statusOf(c, now) : (S.prefs.days[S.selDay] ? 'scheduled' : 'off');
      const link = safeMeet(c.link), key = keyFor(now.date, c.id);
      const canSkip = isToday && (st === 'scheduled' || st === 'snoozed' || st === 'live');
      return '<article class="class-item' + (st === 'skipped' ? ' skipped' : '') + '" style="--c:' + esc(c.color) + '">' +
        '<div class="class-item-top"><div><h4 class="class-item-title">' + esc(c.subject) + '</h4>' +
        '<p class="class-item-time">' + esc(fmtTime(c.start)) + ' – ' + esc(fmtTime(c.end)) + (c.teacher ? ' • ' + esc(c.teacher) : '') + '</p></div>' +
        '<span class="status-badge status-' + esc(st) + '">' + esc(t('status' + st[0].toUpperCase() + st.slice(1))) + '</span></div>' +
        '<div class="class-item-actions">' +
        (link ? '<a class="btn btn-sm ' + (st === 'live' ? 'btn-success' : 'btn-secondary') + '" href="' + esc(link) + '" target="_blank" rel="noopener noreferrer"' + (isToday && st === 'live' ? ' data-join="' + esc(key) + '"' : '') + '>' + esc(st === 'live' ? t('joinNowBtn') : t('openMeetBtn')) + '</a>' : '') +
        (canSkip ? '<button type="button" class="btn btn-sm" data-skip="' + esc(c.id) + '">' + esc(t('skipClassBtn')) + '</button>' : '') +
        (isToday && st === 'skipped' ? '<button type="button" class="btn btn-sm" data-unskip="' + esc(c.id) + '">' + esc(t('unskipClassBtn')) + '</button>' : '') +
        '<button type="button" class="btn btn-sm" data-edit="' + esc(c.id) + '">' + esc(t('editBtn')) + '</button>' +
        '</div></article>';
    }).join('');
  }

  function renderSchedule() {
    const box = $('#scheduleGroupedList');
    if (!S.classes.length) {
      box.innerHTML = '<div class="card empty"><h3>' + esc(t('emptyScheduleTitle')) + '</h3><p class="muted">' + esc(t('emptyScheduleDesc')) + '</p><button type="button" class="btn btn-primary" id="sampleBtn">' + esc(t('loadSampleBtn')) + '</button><span class="muted" style="font-size:.82rem">' + esc(t('sampleNote')) + '</span></div>';
      return;
    }
    let html = '';
    for (let d = 0; d < 7; d++) {
      const list = classesOn(d); if (!list.length) continue;
      html += '<div class="dayblock"><h3>' + esc(t('daysFull')[d]) + ' <span class="chip">' + esc(S.prefs.days[d] ? t('dayOn') : t('dayOff')) + '</span></h3><div class="class-list">' +
        list.map((c) => '<article class="sched" style="--c:' + esc(c.color) + '"><div class="info"><b>' + esc(c.subject) + '</b><span class="num">' + esc(fmtTime(c.start)) + ' – ' + esc(fmtTime(c.end)) + (c.teacher ? ' · ' + esc(c.teacher) : '') + (c.link ? ' · ' + esc(shortLink(c.link)) : '') + '</span></div><button type="button" class="btn btn-sm" data-edit="' + esc(c.id) + '">' + esc(t('editBtn')) + '</button></article>').join('') +
        '</div></div>';
    }
    box.innerHTML = html;
  }

  function paintSync() {
    const map = { local: ['', 'syncLocal'], synced: ['synced', 'syncSynced'], syncing: ['syncing', 'syncSyncing'], offline: ['offline', 'syncOffline'], connecting: ['syncing', 'syncConnecting'] };
    const [cls, key] = map[S.sync] || map.local;
    $('#syncPill').className = 'sync-pill ' + cls;
    $('#syncText').textContent = t(key);
  }

  function paintPermissions() {
    const set = (id, text, ok, bad) => { const b = $(id); b.textContent = text; b.className = 'status-badge' + (ok ? ' status-done' : bad ? ' status-missed' : ''); };
    set('#permAudioBadge', audio().unlocked ? t('permGranted') : t('permPrompt'), audio().unlocked, false);
    if (!('Notification' in window)) set('#permNotifBadge', t('permUnsupported'));
    else if (Notification.permission === 'granted') set('#permNotifBadge', t('permGranted'), true);
    else if (Notification.permission === 'denied') set('#permNotifBadge', t('permBlocked'), false, true);
    else set('#permNotifBadge', t('permPrompt'));
    if (!('wakeLock' in navigator)) set('#permWakeBadge', t('permUnsupported'));
    else set('#permWakeBadge', wake ? t('permActive') : t('permIdle'), !!wake);
  }

  function paintAccount() { $('#accountNote').textContent = S.db ? t('acctCloud') : t('acctLocal'); $('#wipeBtn').textContent = S.wipeArm ? t('wipeConfirm') : t('wipeBtn'); }

  const SUN = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>';
  const MOON = '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>';
  function applyTheme() {
    const r = document.documentElement;
    if (S.prefs.theme === 'auto') r.removeAttribute('data-theme'); else r.setAttribute('data-theme', S.prefs.theme);
    const dark = S.prefs.theme === 'dark' || (S.prefs.theme === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    $('#themeIcon').innerHTML = dark ? SUN : MOON;
  }

  function applyLang() {
    $$('[data-i18n]').forEach((el) => { const v = t(el.getAttribute('data-i18n')); if (typeof v === 'string') el.textContent = v; });
    document.documentElement.lang = S.prefs.lang === 'fil' ? 'fil' : 'en';
    $('#quickLangBtn').textContent = S.prefs.lang === 'fil' ? 'FIL' : 'EN';
    $('#optRing0').textContent = t('ringAtStart');
    [1, 5, 10, 15].forEach((n) => { const e = $('#optRing' + n); if (e) e.textContent = t('ringMinBefore', { n }); });
    [1, 3, 5, 10, 15].forEach((n) => { const e = $('#optSnooze' + n); if (e) e.textContent = t('setSnoozeMin', { n }); });
    $('#editTitle').textContent = S.editingId ? t('modalEditTitle') : t('modalAddTitle');
    $('#fDays').innerHTML = t('daysShort').map((d, i) => '<input type="checkbox" id="fd' + i + '" value="' + i + '"><label for="fd' + i + '">' + esc(d) + '</label>').join('');
    if (S.ring) $('#alSnooze').textContent = t('alarmSnoozeBtn', { n: S.prefs.snooze });
    $('#testSoundBtn').textContent = S.testing ? t('stopTestBtn') : t('testSoundBtn');
    paintAccount(); paintSync(); paintPermissions();
    if ($('#customName')) { $('#customName').textContent = S.custom ? S.custom.name : t('customNone'); }
  }

  function fillSettings() {
    const p = S.prefs, set = (sel, v) => { const e = $(sel); if (e && document.activeElement !== e) e.value = String(v); };
    set('#setLead', p.lead); set('#setSnooze', p.snooze); set('#setSound', p.sound); set('#setVol', Math.round(p.volume * 100));
    $('#volValue').textContent = Math.round(p.volume * 100) + '%';
    set('#setLang', p.lang); set('#setTheme', p.theme); set('#setHour', p.hour12 ? '12' : '24');
    if (![...$('#setTz').options].some((o) => o.value === p.tz)) { const o = document.createElement('option'); o.value = o.textContent = p.tz; $('#setTz').appendChild(o); }
    set('#setTz', p.tz);
  }

  function toast(msg) {
    const el = document.createElement('div'); el.className = 'toast'; el.textContent = msg;
    $('#toastContainer').appendChild(el);
    window.setTimeout(() => el.remove(), 3200);
  }

  /* ---------- navigation + clicks ---------- */
  function switchView(v) {
    S.view = v;
    $$('.view').forEach((x) => x.classList.toggle('active', x.id === 'view-' + v));
    $$('[data-view]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-view') === v));
    if (v === 'schedule') renderSchedule();
    if (v === 'settings') { fillSettings(); paintPermissions(); }
    window.scrollTo(0, 0);
  }

  document.addEventListener('click', (e) => {
    const nav = e.target.closest('[data-view]');
    if (nav) { switchView(nav.getAttribute('data-view')); return; }

    const sw = e.target.closest('[data-day]');
    if (sw) { const i = Number(sw.dataset.day); S.prefs.days[i] = !S.prefs.days[i]; S.selDay = i; persistPrefs(); paint(true); return; }
    const pick = e.target.closest('[data-pick]');
    if (pick) { S.selDay = Number(pick.dataset.pick); paint(true); return; }
    const tile = e.target.closest('[data-tile]');
    if (tile) { S.selDay = Number(tile.dataset.tile); paint(true); return; }

    const sk = e.target.closest('[data-skip]');
    if (sk) { S.prefs.log[keyFor(nowIn(S.prefs.tz).date, sk.dataset.skip)] = 'skipped'; persistPrefs(); toast(t('toastSkipped')); paint(true); return; }
    const us = e.target.closest('[data-unskip]');
    if (us) { delete S.prefs.log[keyFor(nowIn(S.prefs.tz).date, us.dataset.unskip)]; persistPrefs(); toast(t('toastUnskipped')); paint(true); return; }

    const jn = e.target.closest('[data-join]');
    if (jn) { const k = jn.dataset.join; if (k && !S.prefs.log[k]) { S.prefs.log[k] = 'done'; persistPrefs(); } window.setTimeout(() => paint(true), 0); return; } // the link itself still opens

    const ed = e.target.closest('[data-edit]');
    if (ed) { openEditor(ed.dataset.edit); return; }
    if (e.target.closest('#sampleBtn')) { loadSamples(); return; }
  });

  $('#quickLangBtn').addEventListener('click', () => { S.prefs.lang = S.prefs.lang === 'fil' ? 'en' : 'fil'; persistPrefs(); applyLang(); fillSettings(); paint(true); });
  $('#quickThemeBtn').addEventListener('click', () => {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark' || (S.prefs.theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    S.prefs.theme = dark ? 'light' : 'dark'; persistPrefs(); applyTheme(); fillSettings();
  });

  $('#startAlarmsBtn').addEventListener('click', async () => {
    if (S.armed) { S.armed = false; dropWake(); toast(t('toastDisarmed')); paint(true); return; }
    audio().setVolume(S.prefs.volume); audio().unlock(); audio().primeCustom();
    S.armed = true; paint(true);
    await holdWake();
    if ('Notification' in window && Notification.permission === 'default') await askNotifications();
    toast(t('toastArmed')); paintPermissions(); tick();
  });

  $('#homeAddClassBtn').addEventListener('click', openChooser);
  $('#scheduleAddBtn').addEventListener('click', openChooser);
  $('#uploadBtn').addEventListener('click', uploadLocal);
  $('#uploadSkip').addEventListener('click', () => { S.uploadOffer = false; paint(true); });


  /* ---------- add class: manual or upload ---------- */
  const LS_IMPNOTE = 'ca.importNote';
  const show = (sel, on) => $(sel).classList.toggle('hidden', !on);
  function openChooser() { show('#addChooser', true); }
  function closeChooser() { show('#addChooser', false); }
  $('#chooseManual').addEventListener('click', () => { closeChooser(); openEditor(null); });
  $('#chooseUpload').addEventListener('click', () => { closeChooser(); openImport(); });
  $('#chooserCancel').addEventListener('click', closeChooser);
  $('#addChooser').addEventListener('click', (e) => { if (e.target.id === 'addChooser') closeChooser(); });

  const imp = { rows: [], token: 0, url: null };
  function impStage(name) { ['impPick', 'impBusy', 'impError', 'impReview'].forEach((id) => show('#' + id, id === name)); }
  function openImport() {
    imp.token++; imp.rows = []; $('#impFile').value = ''; $('#impBulk').value = '';
    $('#impFixMsg').classList.add('hidden');
    impStage('impPick'); show('#importModal', true);
  }
  function closeImport() { imp.token++; show('#importModal', false); if (imp.url) { try { URL.revokeObjectURL(imp.url); } catch (_) { } imp.url = null; } }
  $('#impClose').addEventListener('click', closeImport);
  $('#importModal').addEventListener('click', (e) => { if (e.target.id === 'importModal') closeImport(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#importModal').classList.contains('hidden')) closeImport();
    else if (!$('#addChooser').classList.contains('hidden')) closeChooser();
  });
  $('#impRetry').addEventListener('click', () => openImport());
  $('#impBack').addEventListener('click', () => openImport());
  $('#impManual').addEventListener('click', () => { closeImport(); openEditor(null); });

  const drop = $('#impDrop');
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) startImport(f); });
  $('#impFile').addEventListener('change', () => { const f = $('#impFile').files[0]; if (f) startImport(f); });

  async function startImport(file) {
    const my = ++imp.token;
    impStage('impBusy'); $('#impBar').style.width = '4%'; $('#impBusyText').textContent = t('impBusyPrep');
    let r;
    try {
      if (!window.ScheduleImport) { const e = new Error('lib'); e.code = 'lib'; throw e; }
      r = await window.ScheduleImport.readFile(file, (status, p) => {
        if (my !== imp.token) return;
        $('#impBar').style.width = Math.max(4, Math.min(100, Math.round((Number(p) || 0) * 100))) + '%';
        $('#impBusyText').textContent = status === 'loading' ? t('impBusyPrep') : status === 'reading' ? t('impBusyPdf', { n: Math.max(1, Math.round((Number(p) || 0) * 6)) }) : t('impBusyRead');
      });
    } catch (err) {
      if (my !== imp.token) return;
      const code = ['toobig', 'heic', 'unknown', 'lib', 'read'].includes(err && err.code) ? err.code : 'read';
      $('#impErrorText').textContent = t({ toobig: 'errToobig', heic: 'errHeic', unknown: 'errUnknown', lib: 'errLib', read: 'errRead' }[code]);
      impStage('impError'); return;
    }
    if (my !== imp.token) return;
    if (imp.url) { try { URL.revokeObjectURL(imp.url); } catch (_) { } imp.url = null; }
    const items = (r.items || []);
    if (!items.length) { $('#impErrorText').textContent = t('impNone'); impStage('impError'); return; }

    const colorOf = {}; let ci = 0;
    imp.rows = items.map((it, i) => {
      const k = String(it.subject).toLowerCase();
      if (!(k in colorOf)) colorOf[k] = COLORS[ci++ % COLORS.length];
      const warn = (it.warn || []).slice();
      return { n: i, on: true, subject: it.subject, days: (it.days || []).slice(), start: it.start || '', end: it.end || '', link: it.link || '', teacher: it.teacher || '', color: colorOf[k], warn };
    });
    // duplicates of classes already saved are off by default
    imp.rows.forEach((row) => { if (isDup(row)) { row.dup = true; row.on = false; } });
    const preview = $('#impPreview');
    if (r.preview) { preview.src = r.preview; preview.classList.remove('hidden'); if (/^blob:/.test(r.preview)) imp.url = r.preview; } else { preview.removeAttribute('src'); preview.classList.add('hidden'); }
    $('#impText').textContent = r.text || '';
    $('#impSummary').textContent = (items.length === 1 ? t('impFoundOne') : t('impFound', { n: items.length })) + (r.skipped ? ' ' + t('impSkipped', { n: r.skipped }) : '');
    $('#impFixMsg').classList.add('hidden');
    renderImpRows(); impStage('impReview');
  }

  function isDup(row) {
    const sub = row.subject.trim().toLowerCase();
    return row.days.length > 0 && S.classes.some((c) => c.subject.trim().toLowerCase() === sub && c.start === row.start && row.days.some((d) => c.days.includes(d)));
  }
  function rowProblem(row) {
    if (!row.subject.trim()) return t('errSubjectRequired');
    if (!row.days.length) return t('errDaysRequired');
    if (!row.start || !row.end || toSecs(row.end) <= toSecs(row.start)) return t('errTimesRequired');
    if (safeMeet(row.link) === null) return t('errMeetInvalid');
    return '';
  }
  function renderImpRows() {
    const warnText = { ampm: 'warnAmpm', noEnd: 'warnNoEnd', noDay: 'warnNoDay', noTime: 'warnNoTime' };
    $('#impRows').innerHTML = imp.rows.map((row) => {
      const bad = row.on && rowProblem(row);
      const warns = row.warn.map((w) => warnText[w] ? '<li>' + esc(t(warnText[w])) + '</li>' : '').join('') + (row.dup ? '<li>' + esc(t('warnDup')) + '</li>' : '');
      return '<div class="imp-row' + (row.on ? '' : ' off') + (bad ? ' bad' : '') + '" data-n="' + row.n + '" style="border-left:5px solid ' + esc(row.color) + '">' +
        '<div class="imp-top"><input type="checkbox" data-f="on"' + (row.on ? ' checked' : '') + ' aria-label="' + esc(row.subject) + '">' +
        '<input type="text" data-f="subject" value="' + esc(row.subject) + '" maxlength="60" aria-label="' + esc(t('fieldSubject')) + '">' +
        '<button type="button" class="icon-btn" data-f="del" aria-label="' + esc(t('impRemoveRow')) + '">✕</button></div>' +
        '<div class="daypick">' + t('daysShort').map((d, i) => '<input type="checkbox" id="ir' + row.n + 'd' + i + '" data-f="day" value="' + i + '"' + (row.days.includes(i) ? ' checked' : '') + '><label for="ir' + row.n + 'd' + i + '">' + esc(d) + '</label>').join('') + '</div>' +
        '<div class="row"><input type="time" data-f="start" value="' + esc(row.start) + '" aria-label="' + esc(t('fieldStart')) + '"><input type="time" data-f="end" value="' + esc(row.end) + '" aria-label="' + esc(t('fieldEnd')) + '">' +
        '<input type="text" data-f="link" inputmode="url" value="' + esc(row.link) + '" placeholder="meet.google.com/..." aria-label="Meet link" style="flex:1;min-width:0"></div>' +
        (warns ? '<ul class="imp-warn">' + warns + '</ul>' : '') + '</div>';
    }).join('');
    updateImpSave();
  }
  function updateImpSave() {
    const n = imp.rows.filter((r) => r.on).length;
    $('#impSave').textContent = n === 0 ? t('impAddNone') : n === 1 ? t('impAddOne') : t('impAddN', { n });
    $('#impSave').disabled = n === 0 && !isReplace();
  }
  const isReplace = () => ($('input[name=impMode]:checked') || {}).value === 'replace';
  $$('input[name=impMode]').forEach((r) => r.addEventListener('change', () => { $('#impReplaceWarn').style.fontWeight = isReplace() ? '800' : ''; updateImpSave(); }));

  function onImpEdit(e) {
    const el = e.target, rowEl = el.closest('.imp-row'); if (!rowEl) return;
    const row = imp.rows.find((r) => r.n === Number(rowEl.getAttribute('data-n'))); if (!row) return;
    const f = el.getAttribute('data-f');
    if (f === 'on') { row.on = el.checked; rowEl.classList.toggle('off', !row.on); }
    else if (f === 'subject') row.subject = el.value;
    else if (f === 'start' || f === 'end' || f === 'link') row[f] = el.value;
    else if (f === 'day') row.days = $$('input[data-f=day]:checked', rowEl).map((i) => Number(i.value)).sort();
    else return;
    // editing a flagged value counts as the user having checked it
    if (['start', 'end', 'day'].includes(f)) row.warn = row.warn.filter((w) => !(f === 'day' ? w === 'noDay' : w === 'ampm' || w === 'noEnd' || w === 'noTime'));
    rowEl.classList.toggle('bad', row.on && !!rowProblem(row));
    updateImpSave();
  }
  $('#impRows').addEventListener('change', onImpEdit);
  $('#impRows').addEventListener('input', (e) => { if (e.target.getAttribute('data-f') === 'subject' || e.target.getAttribute('data-f') === 'link') onImpEdit(e); });
  $('#impRows').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f=del]'); if (!b) return;
    const n = Number(b.closest('.imp-row').getAttribute('data-n'));
    imp.rows = imp.rows.filter((r) => r.n !== n);
    if (!imp.rows.length) { openImport(); return; }
    renderImpRows();
  });
  $('#impSave').addEventListener('click', () => {
    const bulk = safeMeet($('#impBulk').value);
    if (bulk === null) { const m = $('#impFixMsg'); m.textContent = t('errMeetInvalid'); m.classList.remove('hidden'); return; }
    const chosen = imp.rows.filter((r) => r.on);
    const bad = chosen.some((r) => rowProblem(r));
    if (bad) { const m = $('#impFixMsg'); m.textContent = t('impFix'); m.classList.remove('hidden'); renderImpRows(); const f = $('#impRows .imp-row.bad'); if (f && f.scrollIntoView) f.scrollIntoView({ block: 'center' }); return; }
    if (isReplace()) S.classes.slice().forEach((c) => removeClass(c.id));
    chosen.forEach((r, i) => {
      const id = 'c' + Date.now().toString(36) + i.toString(36) + Math.random().toString(36).slice(2, 5);
      persistClass(cleanClass({ id, subject: r.subject.trim(), days: r.days, start: r.start, end: r.end, link: safeMeet(r.link) || bulk || '', teacher: r.teacher.trim(), color: r.color, sound: '' }));
    });
    closeImport();
    try { localStorage.setItem(LS_IMPNOTE, '1'); } catch (_) { }
    show('#importNotice', true);
    toast(t('toastImportedFile', { n: chosen.length }));
    switchView('schedule'); paint(true);
  });
  $('#importNoticeBtn').addEventListener('click', () => { show('#importNotice', false); try { localStorage.removeItem(LS_IMPNOTE); } catch (_) { } });
  try { if (localStorage.getItem(LS_IMPNOTE)) show('#importNotice', true); } catch (_) { }

  /* ---------- editor ---------- */
  function openEditor(id) {
    S.editingId = id; S.deleteArm = false;
    const c = id ? S.classes.find((x) => x.id === id) : null;
    $('#editTitle').textContent = id ? t('modalEditTitle') : t('modalAddTitle');
    $('#fSubject').value = c ? c.subject : '';
    $('#fStart').value = c ? c.start : '08:00'; $('#fEnd').value = c ? c.end : '09:00';
    $('#fLink').value = c ? c.link : ''; $('#fTeacher').value = c ? c.teacher : ''; $('#fSound').value = c ? c.sound : '';
    $$('#fDays input').forEach((i) => { i.checked = c ? c.days.includes(Number(i.value)) : Number(i.value) === S.selDay; });
    const col = c ? c.color : COLORS[0];
    $('#fColors').innerHTML = COLORS.map((k, i) => '<input type="radio" name="fcolor" id="fc' + i + '" value="' + k + '"' + (k === col ? ' checked' : '') + '><label for="fc' + i + '" style="--c:' + k + '" aria-label="Color ' + (i + 1) + '"></label>').join('');
    $('#fDelete').classList.toggle('hidden', !id);
    $('#fDelete').textContent = t('deleteBtn');
    $('#fErr').classList.add('hidden'); $('#fErr').textContent = '';
    $('#editor').classList.remove('hidden');
    window.setTimeout(() => $('#fSubject').focus(), 30);
  }
  function closeEditor() { $('#editor').classList.add('hidden'); S.editingId = null; S.deleteArm = false; }
  $('#fCancel').addEventListener('click', closeEditor);
  $('#editor').addEventListener('click', (e) => { if (e.target.id === 'editor') closeEditor(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#editor').classList.contains('hidden')) closeEditor(); });
  $('#fDelete').addEventListener('click', () => {
    if (!S.deleteArm) { S.deleteArm = true; $('#fDelete').textContent = t('deleteConfirm'); return; }
    if (S.editingId) { removeClass(S.editingId); toast(t('toastDeleted')); }
    closeEditor(); paint(true); renderSchedule();
  });
  $('#editForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const subject = $('#fSubject').value.trim(), days = $$('#fDays input:checked').map((i) => Number(i.value));
    const start = $('#fStart').value, end = $('#fEnd').value, link = safeMeet($('#fLink').value);
    const err = !subject ? t('errSubjectRequired') : !days.length ? t('errDaysRequired') : (!start || !end || toSecs(end) <= toSecs(start)) ? t('errTimesRequired') : link === null ? t('errMeetInvalid') : '';
    if (err) { const el = $('#fErr'); el.textContent = err; el.classList.remove('hidden'); return; }
    const color = ($('#fColors input:checked') || {}).value || COLORS[0];
    const id = S.editingId || 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    persistClass(cleanClass({ id, subject, days, start, end, link, teacher: $('#fTeacher').value.trim(), color, sound: $('#fSound').value }));
    closeEditor(); toast(t('toastSaved')); paint(true); renderSchedule();
  });

  function loadSamples() { sampleClasses().forEach(persistClass); toast(t('toastSampleLoaded')); paint(true); renderSchedule(); }

  /* ---------- settings ---------- */
  const bind = (sel, fn) => $(sel).addEventListener('change', () => { fn($(sel).value); persistPrefs(); });
  bind('#setLead', (v) => { S.prefs.lead = Number(v); paint(true); });
  bind('#setSnooze', (v) => { S.prefs.snooze = Number(v); });
  bind('#setSound', (v) => { S.prefs.sound = v; audio().setVolume(S.prefs.volume); audio().playOnce(v); paintPermissions(); });
  bind('#setTheme', (v) => { S.prefs.theme = v; applyTheme(); });
  bind('#setHour', (v) => { S.prefs.hour12 = v === '12'; tick(); paint(true); });
  bind('#setTz', (v) => { S.prefs.tz = v; tick(); paint(true); });
  bind('#setLang', (v) => { S.prefs.lang = v; applyLang(); fillSettings(); paint(true); });
  $('#setVol').addEventListener('input', () => { S.prefs.volume = Number($('#setVol').value) / 100; $('#volValue').textContent = $('#setVol').value + '%'; audio().setVolume(S.prefs.volume); });
  $('#setVol').addEventListener('change', persistPrefs);

  function stopTestSound() {
    if (!S.testing) return;
    S.testing = false; window.clearTimeout(S.testTimer); audio().stop(); $('#testSoundBtn').textContent = t('testSoundBtn');
  }
  $('#testSoundBtn').addEventListener('click', () => {
    if (S.testing) { stopTestSound(); return; }
    S.testing = true; $('#testSoundBtn').textContent = t('stopTestBtn');
    audio().setVolume(S.prefs.volume); audio().startLoop(S.prefs.sound); paintPermissions();
    S.testTimer = window.setTimeout(stopTestSound, 10000);
  });
  $('#previewAlarmBtn').addEventListener('click', () => {
    const base = S.classes[0] || sampleClasses()[0];
    ringFor(Object.assign({}, base, { subject: base.subject || t('testAlarmName') }), nowIn(S.prefs.tz), true);
  });
  $('#notifBtn').addEventListener('click', async () => {
    const r = await askNotifications();
    if (r === 'granted') toast(t('toastNotifGranted')); else if (r === 'denied') toast(t('toastNotifDenied'));
  });

  /* backup */
  const payload = () => ({ version: 2, exportedAt: new Date().toISOString(), classes: S.classes, prefs: S.prefs });
  $('#exportBtn').addEventListener('click', () => {
    try {
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload(), null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = 'class-alarm-backup-' + nowIn(S.prefs.tz).date + '.json';
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      toast(t('toastExported'));
    } catch (_) { toast(t('toastCopyFailed')); }
  });
  $('#copyJson').addEventListener('click', async () => {
    const txt = JSON.stringify({ classes: S.classes, prefs: S.prefs }, null, 2);
    try { await navigator.clipboard.writeText(txt); toast(t('toastCopied')); }
    catch (_) { $('#importText').value = txt; $('#importText').select(); toast(t('toastCopyFailed')); }
  });
  function importData(text) {
    try {
      const o = JSON.parse(text);
      let arr = Array.isArray(o) ? o : o.classes, n = 0, migrated = null;
      if (!Array.isArray(arr)) throw new Error('bad');
      // Files from the earlier layout use startTime/endTime/meetLink and Sunday = 0.
      const oldLayout = !Array.isArray(o) && arr.some((c) => c && c.startTime !== undefined) && !('prefs' in o);
      if (oldLayout) {
        migrated = arr.map((c) => ({ id: c.id, subject: c.subject, days: (c.days || []).map((d) => (Number(d) + 6) % 7), start: c.startTime, end: c.endTime, link: c.meetLink, teacher: c.teacher, color: c.color, sound: c.sound }));
        arr = migrated;
      }
      arr.forEach((c, i) => {
        if (!c || !c.subject) return;
        const l = safeMeet(c.link);
        persistClass(cleanClass(Object.assign({}, c, { id: c.id || 'i' + Date.now().toString(36) + i, link: l || '' }))); n++;
      });
      if (!Array.isArray(o) && o.prefs) { S.prefs = mergePrefs(Object.assign({}, S.prefs, o.prefs)); persistPrefs(); applyTheme(); applyLang(); fillSettings(); }
      toast(t('toastImported', { n })); $('#importText').value = ''; paint(true); renderSchedule();
    } catch (_) { toast(t('toastImportError')); }
  }
  $('#importBtn').addEventListener('click', () => importData($('#importText').value));
  $('#importFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    const r = new FileReader(); r.onload = () => importData(String(r.result)); r.readAsText(f); e.target.value = '';
  });

  $('#wipeBtn').addEventListener('click', async () => {
    if (!S.wipeArm) { S.wipeArm = true; paintAccount(); window.setTimeout(() => { S.wipeArm = false; paintAccount(); }, 4000); return; }
    S.wipeArm = false;
    const ids = S.classes.map((c) => c.id);
    if (S.db) { try { await Promise.all(ids.map((i) => S.db.doc(S.base + '/' + i).delete()).concat([S.db.doc(S.base + '/prefs').delete()])); } catch (_) { /* ignore */ } }
    S.classes = []; S.prefs = defaults(); delLS(LS_LOCAL); delLS(LS_CACHE); delLS(LS_OLD); await idbDel('customSound'); applyCustom(null);
    applyTheme(); applyLang(); fillSettings(); paint(true); renderSchedule(); paintAccount(); toast(t('toastWiped'));
  });

  /* ---------- cloud sync (only active inside Claude; harmless elsewhere) ---------- */
  function uploadLocal() {
    const loc = readLS(LS_LOCAL); if (!loc || !S.db) return;
    (loc.classes || []).forEach((c) => persistClass(cleanClass(c)));
    S.prefs = mergePrefs(loc.prefs); persistPrefs();
    delLS(LS_LOCAL); S.uploadOffer = false; applyTheme(); applyLang(); fillSettings(); paint(true);
  }
  function onRemote(snap) {
    let prefs = null; const classes = [];
    snap.docs.forEach((d) => {
      const v = d.data(); if (!v) return;
      if (d.id === 'prefs') prefs = v; else if (v.kind === 'class') classes.push(cleanClass(Object.assign({}, v, { id: d.id })));
    });
    S.classes = classes;
    if (prefs) S.prefs = mergePrefs(prefs);
    S.remoteReady = true;
    const fromCache = !!(snap.metadata && snap.metadata.fromCache), pending = !!(snap.metadata && snap.metadata.hasPendingWrites);
    setSync(fromCache ? (navigator.onLine ? 'syncing' : 'offline') : (pending ? 'syncing' : 'synced'));
    const loc = readLS(LS_LOCAL);
    S.uploadOffer = !fromCache && !classes.length && !prefs && !!(loc && loc.classes && loc.classes.length);
    mirror(); applyTheme(); applyLang(); fillSettings();
    if (S.ring && !S.ring.test && S.prefs.log[S.ring.key]) endRing('remote');
    paint(true); if (S.view === 'schedule') renderSchedule();
  }
  async function connect() {
    try {
      if (!window.claude || !window.claude.use) return;
      const [db, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
      if (!db || !user) return;
      const uid = await user.id(); if (!uid) return;
      S.db = db; S.uid = uid; S.base = 'data/users/' + uid;
      setSync('connecting');
      const cache = readLS(LS_CACHE);
      if (cache) { S.classes = (cache.classes || []).map(cleanClass); S.prefs = mergePrefs(cache.prefs); applyTheme(); applyLang(); fillSettings(); } else { S.classes = []; }
      const timer = window.setTimeout(() => { if (!S.remoteReady) setSync(navigator.onLine ? 'syncing' : 'offline'); }, 10000);
      db.collection(S.base).onSnapshot((snap) => { window.clearTimeout(timer); onRemote(snap); }, () => { window.clearTimeout(timer); setSync('offline'); });
      paintAccount(); paint(true);
    } catch (_) { S.db = null; setSync('local'); }
  }
  window.addEventListener('online', () => { if (S.db) setSync('syncing'); });
  window.addEventListener('offline', () => { if (S.db) setSync('offline'); });


  /* ---------- custom alarm sound (kept in IndexedDB on this device) ---------- */
  function idbOpen() {
    return new Promise((res, rej) => {
      if (!window.indexedDB) { rej(new Error('no indexedDB')); return; }
      const r = window.indexedDB.open('class-alarm', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('files');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function idbGet(k) {
    try {
      const db = await idbOpen();
      return await new Promise((res, rej) => { const q = db.transaction('files').objectStore('files').get(k); q.onsuccess = () => res(q.result || null); q.onerror = () => rej(q.error); });
    } catch (_) { return null; }
  }
  async function idbPut(k, v) {
    const db = await idbOpen();
    return new Promise((res, rej) => { const tx = db.transaction('files', 'readwrite'); tx.objectStore('files').put(v, k); tx.oncomplete = () => res(true); tx.onerror = () => rej(tx.error); });
  }
  async function idbDel(k) {
    try {
      const db = await idbOpen();
      await new Promise((res, rej) => { const tx = db.transaction('files', 'readwrite'); tx.objectStore('files').delete(k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    } catch (_) { /* ignore */ }
  }

  function applyCustom(rec) {
    if (S.custom && S.custom.url) { try { URL.revokeObjectURL(S.custom.url); } catch (_) { /* ignore */ } }
    if (rec && rec.blob) {
      const url = URL.createObjectURL(rec.blob);
      S.custom = { name: rec.name || 'sound', url };
      audio().setCustom(url);
    } else { S.custom = null; audio().setCustom(''); }
    paintCustom();
  }
  function paintCustom() {
    const has = !!S.custom;
    $('#customName').textContent = has ? S.custom.name : t('customNone');
    $('#removeSoundBtn').classList.toggle('hidden', !has);
    $('#optCustom').disabled = !has; $('#optCustomClass').disabled = !has;
    fillSettings();
  }
  function checkPlayable(blob) {
    return new Promise((resolve) => {
      const u = URL.createObjectURL(blob), a = new Audio(); let done = false;
      const fin = (ok) => { if (done) return; done = true; try { URL.revokeObjectURL(u); } catch (_) { /* ignore */ } resolve(ok); };
      a.addEventListener('loadedmetadata', () => fin(true));
      a.addEventListener('error', () => fin(false));
      window.setTimeout(() => fin(false), 6000);
      a.src = u;
    });
  }
  $('#soundFile').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (f.size > MAX_SOUND_BYTES) { toast(t('customSoundBig')); return; }
    const looksAudio = /^audio\//.test(f.type) || /\.(mp3|wav|ogg|m4a|aac|oga|opus|flac|webm)$/i.test(f.name);
    if (!looksAudio || !(await checkPlayable(f))) { toast(t('customSoundBad')); return; }
    const rec = { name: f.name, blob: f };
    let saved = true;
    try { await idbPut('customSound', rec); } catch (_) { saved = false; }
    applyCustom(rec);
    S.prefs.sound = 'custom'; persistPrefs(); fillSettings();
    audio().setVolume(S.prefs.volume); audio().unlock(); audio().playOnce('custom'); paintPermissions();
    toast(saved ? t('customSoundSaved', { name: f.name }) : t('customSoundNotSaved'));
  });
  $('#removeSoundBtn').addEventListener('click', async () => {
    audio().stop(); await idbDel('customSound'); applyCustom(null);
    if (S.prefs.sound === 'custom') { S.prefs.sound = 'chime'; persistPrefs(); }
    S.classes.filter((c) => c.sound === 'custom').forEach((c) => persistClass(Object.assign({}, c, { sound: '' })));
    fillSettings(); toast(t('customSoundRemoved'));
  });

  /* ---------- onboarding + PWA ---------- */
  $('#onboardDoneBtn').addEventListener('click', () => { writeLS(LS_ONBOARD, true); $('#onboardingModal').classList.add('hidden'); });

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;
    navigator.serviceWorker.register('./sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'OPEN_ALARM' && event.data.classId && !S.ring) {
        const c = S.classes.find((x) => x.id === event.data.classId);
        if (c) ringFor(c, nowIn(S.prefs.tz), false);
      }
    });
  }

  /* ---------- boot ---------- */
  (function boot() {
    let loc = readLS(LS_LOCAL);
    if (!loc) loc = migrateOld();
    if (loc) { S.classes = (loc.classes || []).map(cleanClass); S.prefs = mergePrefs(loc.prefs); }
    else if (!window.claude) { // first run outside Claude: start with the three sample classes and Monday on
      S.classes = sampleClasses(); S.prefs.days[0] = true;
    }
    if (!readLS(LS_LOCAL)) writeLS(LS_LOCAL, { classes: S.classes, prefs: S.prefs });
    S.selDay = nowIn(S.prefs.tz).dow;
    audio().setVolume(S.prefs.volume);
    applyTheme(); applyLang(); fillSettings(); setSync('local');
    if (!readLS(LS_ONBOARD)) $('#onboardingModal').classList.remove('hidden');
    tick(); paint(true);
    idbGet('customSound').then((rec) => { if (rec && rec.blob) applyCustom(rec); else paintCustom(); });
    registerServiceWorker();
    connect();
  })();
})();
