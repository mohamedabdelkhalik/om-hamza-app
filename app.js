(() => {
  'use strict';

  const STORAGE_KEY = 'om_hamza_app_v1';
  const DEFAULT_CHILDREN = ['حمزة', 'نورهان'];
  const BACKUP_VERSION = 1;
  const REPEAT_ALERT_MS = 5 * 60 * 1000; // re-ring an unconfirmed dose every 5 minutes
  const WAKING_START_MINS = 6 * 60; // 06:00
  const WAKING_END_MINS = 24 * 60; // midnight (exclusive)

  function getTodayKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function defaultState() {
    return {
      children: [...DEFAULT_CHILDREN],
      medicines: [],
      doseLogs: {}, // key: "YYYY-MM-DD|medId|HH:MM" -> { status: 'done'|'snoozed'|'triggered', snoozeUntil?: number, doneAt?: number }
      notes: [],
      azkarProgress: {
        date: getTodayKey(),
        counts: {} // zikrId -> remaining count
      },
      tasbih: {
        date: getTodayKey(),
        phrase: 'سبحان الله',
        target: 33,
        current: 0,
        todayTotal: 0
      },
      settings: {
        voiceEnabled: true,
        chimeEnabled: true
      }
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      const merged = {
        ...base,
        ...parsed,
        children: Array.isArray(parsed.children) && parsed.children.length > 0 ? parsed.children : [...DEFAULT_CHILDREN],
        medicines: Array.isArray(parsed.medicines) ? parsed.medicines : [],
        doseLogs: parsed.doseLogs && typeof parsed.doseLogs === 'object' ? parsed.doseLogs : {},
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
        azkarProgress: parsed.azkarProgress || base.azkarProgress,
        tasbih: { ...base.tasbih, ...(parsed.tasbih || {}) },
        settings: { ...base.settings, ...(parsed.settings || {}) }
      };
      const today = getTodayKey();
      if (merged.azkarProgress.date !== today) {
        merged.azkarProgress = { date: today, counts: {} };
      }
      if (merged.tasbih.date !== today) {
        merged.tasbih.date = today;
        merged.tasbih.todayTotal = 0;
      }
      return merged;
    } catch (e) {
      return defaultState();
    }
  }

  let state = loadState();
  let selectedChildFilter = 'ALL';
  let activeAzkarCat = 'morning';
  let activeSchedMode = 'interval';
  let activeAlarm = null;
  let alarmRepeatTimer = null;
  let wakeLockSentinel = null;
  let deferredInstallPrompt = null;
  let audioCtx = null;

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      showToast('تعذر حفظ البيانات في ذاكرة المتصفح');
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTimeAr(hhmm) {
    if (!hhmm || !hhmm.includes(':')) return hhmm || '';
    const [hStr, mStr] = hhmm.split(':');
    let h = parseInt(hStr, 10);
    const period = h >= 12 ? 'م' : 'ص';
    h = h % 12;
    if (h === 0) h = 12;
    return `${h}:${mStr} ${period}`;
  }

  function parseMinutes(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  }

  function minutesToHHMM(totalMins) {
    const wrapped = ((totalMins % 1440) + 1440) % 1440;
    const h = String(Math.floor(wrapped / 60)).padStart(2, '0');
    const m = String(wrapped % 60).padStart(2, '0');
    return `${h}:${m}`;
  }

  function computeIntervalTimes(startTime, intervalHours, wakingOnly) {
    if (!startTime) return { times: [], excluded: [] };
    const startMins = parseMinutes(startTime);
    const step = Math.max(1, Number(intervalHours) || 8) * 60;
    const count = Math.floor(1440 / step);
    const set = new Set();
    for (let i = 0; i < count; i++) {
      set.add(minutesToHHMM(startMins + i * step));
    }
    const all = Array.from(set).sort();
    if (!wakingOnly) return { times: all, excluded: [] };
    const times = all.filter((t) => {
      const m = parseMinutes(t);
      return m >= WAKING_START_MINS && m < WAKING_END_MINS;
    });
    const excluded = all.filter((t) => times.indexOf(t) === -1);
    return { times, excluded };
  }

  function buildMedicineSpeechText(med) {
    const child = (med.childName || '').trim();
    const name = (med.name || 'الدواء').trim();
    const dose = (med.dose || '').trim();
    let phrase = child ? `تنبيه، ميعاد ${name} ل${child}` : `تنبيه، ميعاد ${name}`;
    if (dose) phrase += `، الجرعة ${dose}`;
    return phrase;
  }

  // ==================== TOAST ====================
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 2800);
  }

  // ==================== AUDIO & ARABIC SPEECH ====================
  function playChime() {
    if (!state.settings.chimeEnabled) return;
    try {
      const AudioContextCls = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCls) return;
      if (!audioCtx) audioCtx = new AudioContextCls();
      if (audioCtx.state === 'suspended') audioCtx.resume();

      const now = audioCtx.currentTime;
      const notes = [587.33, 783.99, 1046.5]; // D5, G5, C6 pleasant chime
      notes.forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.18);
        gain.gain.setValueAtTime(0.001, now + idx * 0.18);
        gain.gain.exponentialRampToValueAtTime(0.22, now + idx * 0.18 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.18 + 0.45);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + idx * 0.18);
        osc.stop(now + idx * 0.18 + 0.48);
      });
    } catch (e) {}
  }

  function speakArabic(text) {
    if (!state.settings.voiceEnabled) return;
    if (!('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'ar-EG';
      utter.rate = 0.94;
      utter.pitch = 1.02;

      const voices = window.speechSynthesis.getVoices();
      const arVoice =
        voices.find((v) => /ar-EG/i.test(v.lang)) ||
        voices.find((v) => /ar/i.test(v.lang));
      if (arVoice) utter.voice = arVoice;

      window.speechSynthesis.speak(utter);
    } catch (e) {}
  }

  function playAlertSoundAndSpeak(text) {
    playChime();
    if (navigator.vibrate) {
      try { navigator.vibrate([220, 100, 220, 100, 320]); } catch (e) {}
    }
    setTimeout(() => speakArabic(text), 620);
  }

  function showSystemNotification(title, body) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then((reg) => {
          reg.showNotification(title, {
            body,
            icon: './icons/icon-192.png',
            badge: './icons/icon-192.png',
            dir: 'rtl',
            lang: 'ar',
            vibrate: [200, 100, 200]
          });
        }).catch(() => {});
      } else {
        new Notification(title, { body, icon: './icons/icon-192.png', dir: 'rtl', lang: 'ar' });
      }
    } catch (e) {}
  }

  // ==================== DIALOG HELPERS & FALLBACK ====================
  function setupDialogFallbacks() {
    const dialogs = document.querySelectorAll('dialog');
    dialogs.forEach((dialog) => {
      dialog.addEventListener('close', () => {
        dialog.returnValue = '';
      });
    });

    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e, dialog) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
        let pressedOutside = false;
        dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
        dialog.addEventListener('pointerup', (e) => {
          if (pressedOutside && outside(e, dialog)) dialog.close();
        });
      }
    }

    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dlg = document.getElementById(btn.dataset.close);
        if (dlg && dlg.open) dlg.close();
      });
    });
  }

  // ==================== THEME (3-STATE IN SETTINGS) ====================
  function applyThemeFromStorage() {
    let stored = null;
    try { stored = localStorage.getItem('color-scheme'); } catch (e) {}
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.content = stored === 'dark' || stored === 'light' ? stored : 'light dark';
    }
    const activeVal = stored === 'dark' || stored === 'light' ? stored : 'system';
    document.querySelectorAll('[data-theme-val]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeVal === activeVal);
    });
  }

  function setTheme(val) {
    try {
      if (val === 'system') {
        localStorage.removeItem('color-scheme');
      } else {
        localStorage.setItem('color-scheme', val);
      }
    } catch (e) {}
    applyThemeFromStorage();
  }

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') applyThemeFromStorage();
  });

  // ==================== NAVIGATION TABS ====================
  function switchTab(tabId) {
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      const active = panel.id === tabId;
      panel.hidden = !active;
      panel.classList.toggle('active', active);
    });
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      const active = btn.dataset.tab === tabId;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
  }

  // ==================== MEDICINES & DOSES ====================
  function isMedicineActiveToday(med) {
    if (med.paused) return false;
    if (!med.startDate || !med.days) return true;
    const start = new Date(`${med.startDate}T00:00:00`);
    const today = new Date(`${getTodayKey()}T00:00:00`);
    const diffDays = Math.floor((today - start) / 86400000);
    return diffDays >= 0 && diffDays < Number(med.days);
  }

  function getTodayDoses() {
    const today = getTodayKey();
    const list = [];
    for (const med of state.medicines) {
      if (!isMedicineActiveToday(med)) continue;
      if (selectedChildFilter !== 'ALL' && med.childName !== selectedChildFilter) continue;
      for (const time of med.times || []) {
        const logKey = `${today}|${med.id}|${time}`;
        const log = state.doseLogs[logKey] || {};
        list.push({
          logKey,
          med,
          time,
          minutes: parseMinutes(time),
          status: log.status || 'pending',
          snoozeUntil: log.snoozeUntil || null
        });
      }
    }
    list.sort((a, b) => a.minutes - b.minutes);
    return list;
  }

  function renderChildFilterChips() {
    const container = document.getElementById('childFilterChips');
    const names = Array.from(new Set([
      ...state.children,
      ...state.medicines.map((m) => m.childName).filter(Boolean)
    ]));
    const chips = [
      `<button type="button" class="chip ${selectedChildFilter === 'ALL' ? 'active' : ''}" data-filter="ALL">الكل</button>`,
      ...names.map((name) =>
        `<button type="button" class="chip ${selectedChildFilter === name ? 'active' : ''}" data-filter="${escapeHtml(name)}">${escapeHtml(name)}</button>`
      )
    ];
    container.innerHTML = chips.join('');
    container.querySelectorAll('.chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedChildFilter = btn.dataset.filter;
        renderMedicinesUI();
      });
    });
  }

  function renderMedicinesUI() {
    renderChildFilterChips();
    const doses = getTodayDoses();
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();

    // Progress badge
    const doneCount = doses.filter((d) => d.status === 'done').length;
    document.getElementById('todayProgressBadge').textContent = `${doneCount} / ${doses.length}`;

    // Hero next dose
    const nextDose = doses.find((d) => d.status !== 'done' && d.minutes >= nowMins) || doses.find((d) => d.status !== 'done');
    const heroTitle = document.getElementById('nextDoseTitle');
    const heroSub = document.getElementById('nextDoseSub');
    if (nextDose) {
      heroTitle.textContent = `${nextDose.med.name} — ${nextDose.med.childName}`;
      const diff = nextDose.minutes - nowMins;
      let timeHint = formatTimeAr(nextDose.time);
      if (diff > 0) {
        const hrs = Math.floor(diff / 60);
        const mins = diff % 60;
        const left = hrs > 0 ? `بعد ${hrs} س و ${mins} د` : `بعد ${mins} دقيقة`;
        timeHint += ` (${left})`;
      } else if (diff < 0) {
        timeHint += ' (فات ميعادها — في انتظار التأكيد)';
      } else {
        timeHint += ' (الآن!)';
      }
      heroSub.textContent = nextDose.med.dose ? `${timeHint} • ${nextDose.med.dose}` : timeHint;
    } else if (doses.length > 0) {
      heroTitle.textContent = 'أحسنتِ! تم أخذ جميع جرعات اليوم ✅';
      heroSub.textContent = 'بارك الله في حمزة ونورهان وأتمّ عليهما العافية';
    } else {
      heroTitle.textContent = 'لا توجد جرعات مجدولة اليوم';
      heroSub.textContent = 'اضغطي "+ دواء جديد" لتسجيل مواعيد أدوية حمزة ونورهان بالتنبيه الصوتي';
    }

    // Today's doses list
    const dosesListEl = document.getElementById('todayDosesList');
    if (doses.length === 0) {
      dosesListEl.innerHTML = `
        <div class="card empty-card">
          <strong>لا توجد جرعات اليوم</strong>
          <p>يمكنك إضافة دواء جديد وسيتم تنبيهك بصوت عربي واضح في كل ميعاد.</p>
        </div>`;
    } else {
      dosesListEl.innerHTML = doses.map((d) => {
        const isDone = d.status === 'done';
        const isOverdue = !isDone && d.minutes < nowMins;
        return `
          <article class="card dose-card ${isDone ? 'is-done' : ''} ${isOverdue ? 'is-overdue' : ''}">
            <div class="dose-info">
              <div class="dose-top">
                <span class="time-pill">${escapeHtml(formatTimeAr(d.time))}</span>
                <span class="child-pill">${escapeHtml(d.med.childName)}</span>
                ${isDone ? '<span class="badge">تم ✅</span>' : isOverdue ? '<span class="badge badge-muted">متأخرة</span>' : ''}
              </div>
              <div class="dose-name">${escapeHtml(d.med.name)}</div>
              ${d.med.dose ? `<div class="dose-meta">${escapeHtml(d.med.dose)}</div>` : ''}
            </div>
            <div class="dose-actions">
              <button type="button" class="btn btn-sm btn-soft" data-speak-med="${escapeHtml(d.med.id)}" aria-label="سماع التنبيه الصوتي">🔊</button>
              <button type="button" class="btn btn-sm ${isDone ? 'btn-outline' : 'btn-success-soft'}" data-toggle-dose="${escapeHtml(d.logKey)}">
                ${isDone ? 'تراجع' : 'تم ✅'}
              </button>
            </div>
          </article>`;
      }).join('');
    }

    dosesListEl.querySelectorAll('[data-toggle-dose]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.toggleDose;
        const curr = state.doseLogs[key];
        if (curr && curr.status === 'done') {
          delete state.doseLogs[key];
        } else {
          state.doseLogs[key] = { status: 'done', doneAt: Date.now() };
          showToast('تم تسجيل أخذ الجرعة ✅');
        }
        saveState();
        renderMedicinesUI();
      });
    });

    dosesListEl.querySelectorAll('[data-speak-med]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const med = state.medicines.find((m) => m.id === btn.dataset.speakMed);
        if (med) playAlertSoundAndSpeak(buildMedicineSpeechText(med));
      });
    });

    // All registered medicines
    const filteredMeds = selectedChildFilter === 'ALL'
      ? state.medicines
      : state.medicines.filter((m) => m.childName === selectedChildFilter);

    document.getElementById('medsCountBadge').textContent = String(filteredMeds.length);
    const medsListEl = document.getElementById('medsList');
    if (filteredMeds.length === 0) {
      medsListEl.innerHTML = `
        <div class="card empty-card">
          <strong>لم يتم إضافة أدوية بعد</strong>
          <p>أضيفي اسم الدواء للطفل (حمزة أو نورهان) ومواعيده.</p>
        </div>`;
    } else {
      medsListEl.innerHTML = filteredMeds.map((med) => `
        <article class="card">
          <div class="med-item-head">
            <div>
              <div class="dose-top">
                <span class="child-pill">${escapeHtml(med.childName)}</span>
                ${med.paused ? '<span class="badge badge-muted">متوقف مؤقتاً</span>' : `<span class="badge">${escapeHtml(med.days || 5)} أيام</span>`}
              </div>
              <div class="dose-name">${escapeHtml(med.name)}</div>
              ${med.dose ? `<div class="dose-meta">${escapeHtml(med.dose)}</div>` : ''}
            </div>
          </div>
          <div class="med-times-list">
            ${(med.times || []).map((t) => `<span class="time-pill">${escapeHtml(formatTimeAr(t))}</span>`).join('')}
          </div>
          <div class="med-item-actions">
            <button type="button" class="btn btn-sm btn-soft" data-speak-med="${escapeHtml(med.id)}">🔊 تجربة الصوت</button>
            <button type="button" class="btn btn-sm btn-outline" data-ics-med="${escapeHtml(med.id)}">📅 تقويم الموبايل</button>
            <button type="button" class="btn btn-sm btn-outline" data-edit-med="${escapeHtml(med.id)}">تعديل</button>
            <button type="button" class="btn btn-sm btn-outline" data-pause-med="${escapeHtml(med.id)}">${med.paused ? 'تفعيل' : 'إيقاف'}</button>
            <button type="button" class="btn btn-sm btn-danger-soft" data-del-med="${escapeHtml(med.id)}">حذف</button>
          </div>
        </article>`).join('');
    }

    medsListEl.querySelectorAll('[data-speak-med]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const med = state.medicines.find((m) => m.id === btn.dataset.speakMed);
        if (med) playAlertSoundAndSpeak(buildMedicineSpeechText(med));
      });
    });

    medsListEl.querySelectorAll('[data-ics-med]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const med = state.medicines.find((m) => m.id === btn.dataset.icsMed);
        if (med) downloadMedicineICS(med);
      });
    });

    medsListEl.querySelectorAll('[data-edit-med]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const med = state.medicines.find((m) => m.id === btn.dataset.editMed);
        if (med) openMedDialog(med);
      });
    });

    medsListEl.querySelectorAll('[data-pause-med]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const med = state.medicines.find((m) => m.id === btn.dataset.pauseMed);
        if (!med) return;
        med.paused = !med.paused;
        saveState();
        renderMedicinesUI();
        showToast(med.paused ? 'تم إيقاف الدواء مؤقتاً' : 'تم تفعيل الدواء');
      });
    });

    medsListEl.querySelectorAll('[data-del-med]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const med = state.medicines.find((m) => m.id === btn.dataset.delMed);
        if (!med) return;
        if (!confirm(`هل تريدين حذف "${med.name}" لـ ${med.childName}؟`)) return;
        state.medicines = state.medicines.filter((m) => m.id !== med.id);
        saveState();
        renderMedicinesUI();
        showToast('تم حذف الدواء');
      });
    });
  }

  // ==================== ICS CALENDAR EXPORT ====================
  function downloadMedicineICS(med) {
    const startStr = (med.startDate || getTodayKey()).replace(/-/g, '');
    const days = Math.max(1, Number(med.days) || 5);
    const summary = `ميعاد ${med.name} ل${med.childName}`;
    const desc = med.dose ? `الجرعة: ${med.dose}` : summary;
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//OmHamzaApp//MedicineReminders//AR'
    ];

    (med.times || []).forEach((time, i) => {
      const [hh, mm] = time.split(':');
      const endMins = parseMinutes(time) + 15;
      const endHHMM = minutesToHHMM(endMins).replace(':', '');
      lines.push(
        'BEGIN:VEVENT',
        `UID:${med.id}-${i}@omhamza.local`,
        `DTSTART:${startStr}T${hh}${mm}00`,
        `DTEND:${startStr}T${endHHMM}00`,
        `RRULE:FREQ=DAILY;COUNT=${days}`,
        `SUMMARY:${summary}`,
        `DESCRIPTION:${desc}`,
        'BEGIN:VALARM',
        'TRIGGER:PT0M',
        'ACTION:DISPLAY',
        `DESCRIPTION:${summary}`,
        'END:VALARM',
        'END:VEVENT'
      );
    });

    lines.push('END:VCALENDAR');
    const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `medicine-${med.childName}-${med.name}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('تم تنزيل ملف التقويم — افتحيه لإضافة التنبيه لمنبه الموبايل');
  }

  // ==================== MEDICINE DIALOG ====================
  function renderQuickChildChipsInDialog(selectedName) {
    const box = document.getElementById('medChildQuickChips');
    box.innerHTML = state.children.map((name) =>
      `<button type="button" class="chip ${selectedName === name ? 'active' : ''}" data-pick-child="${escapeHtml(name)}">${escapeHtml(name)}</button>`
    ).join('');
    box.querySelectorAll('[data-pick-child]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById('medChildInput').value = btn.dataset.pickChild;
        renderQuickChildChipsInDialog(btn.dataset.pickChild);
      });
    });
  }

  function updateIntervalPreview() {
    const start = document.getElementById('medFirstTime').value || '08:00';
    const interval = document.getElementById('medIntervalHours').value || '8';
    const wakingOnly = document.getElementById('medWakingOnly').checked;
    const result = computeIntervalTimes(start, interval, wakingOnly);
    const el = document.getElementById('intervalPreview');
    if (result.times.length === 0) {
      el.textContent = 'كل المواعيد وقعت في وقت النوم — ألغي «تجنب أوقات النوم» أو خففي التكرار';
      return;
    }
    let text = `المواعيد اليومية: ${result.times.map(formatTimeAr).join(' • ')}`;
    if (result.excluded.length > 0) {
      text += ` (تم استبعاد ${result.excluded.map(formatTimeAr).join(' • ')} — وقت النوم)`;
    }
    el.textContent = text;
  }

  function setSchedMode(mode) {
    activeSchedMode = mode;
    document.querySelectorAll('[data-sched-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.schedMode === mode);
    });
    document.getElementById('intervalModeBox').hidden = mode !== 'interval';
    document.getElementById('customModeBox').hidden = mode !== 'custom';
  }

  function addCustomTimeRow(val = '08:00') {
    const container = document.getElementById('customTimesContainer');
    const row = document.createElement('div');
    row.className = 'custom-time-row';
    row.innerHTML = `
      <input type="time" class="form-control custom-time-input" value="${escapeHtml(val)}" required>
      <button type="button" class="btn btn-sm btn-danger-soft" aria-label="حذف الميعاد">✕</button>`;
    row.querySelector('button').addEventListener('click', () => {
      if (container.children.length > 1) row.remove();
    });
    container.appendChild(row);
  }

  function openMedDialog(med = null) {
    const dlg = document.getElementById('medDialog');
    document.getElementById('medDialogTitle').textContent = med ? 'تعديل بيانات الدواء' : 'إضافة دواء جديد';
    document.getElementById('medEditId').value = med ? med.id : '';
    const defaultChild = med ? med.childName : (selectedChildFilter !== 'ALL' ? selectedChildFilter : state.children[0] || 'حمزة');
    document.getElementById('medChildInput').value = defaultChild;
    renderQuickChildChipsInDialog(defaultChild);

    document.getElementById('medNameInput').value = med ? med.name : '';
    document.getElementById('medDoseInput').value = med ? (med.dose || '') : '';
    document.getElementById('medDaysInput').value = med ? (med.days || 5) : 5;

    const customContainer = document.getElementById('customTimesContainer');
    customContainer.innerHTML = '';

    if (med && med.mode === 'custom') {
      setSchedMode('custom');
      (med.times || ['08:00']).forEach((t) => addCustomTimeRow(t));
    } else {
      setSchedMode('interval');
      document.getElementById('medIntervalHours').value = med && med.intervalHours ? String(med.intervalHours) : '8';
      document.getElementById('medFirstTime').value = med && med.firstTime ? med.firstTime : '08:00';
      document.getElementById('medWakingOnly').checked =
        med && typeof med.wakingOnly === 'boolean' ? med.wakingOnly : true;
      addCustomTimeRow('08:00');
      addCustomTimeRow('20:00');
      updateIntervalPreview();
    }

    dlg.showModal();
  }

  // ==================== AZKAR ====================
  function getZikrRemaining(item) {
    const saved = state.azkarProgress.counts[item.id];
    return typeof saved === 'number' ? saved : item.count;
  }

  function renderAzkar() {
    const cat = window.AZKAR_DATA[activeAzkarCat] || window.AZKAR_DATA.morning;
    document.getElementById('azkarCatTitle').textContent = cat.title;
    document.getElementById('azkarCatSubtitle').textContent = cat.subtitle;

    document.querySelectorAll('[data-azkar-cat]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.azkarCat === activeAzkarCat);
    });

    let completed = 0;
    const html = cat.items.map((item) => {
      const rem = getZikrRemaining(item);
      const done = rem <= 0;
      if (done) completed++;
      return `
        <button type="button" class="zikr-card ${done ? 'is-complete' : ''}" data-zikr-id="${escapeHtml(item.id)}">
          <p class="zikr-text">${escapeHtml(item.text)}</p>
          <div class="zikr-foot">
            <span class="zikr-note">${escapeHtml(item.note || '')}</span>
            <span class="zikr-counter">${done ? 'تم ✓' : `${rem} / ${item.count}`}</span>
          </div>
        </button>`;
    }).join('');

    const pct = cat.items.length ? Math.round((completed / cat.items.length) * 100) : 0;
    document.getElementById('azkarProgressBar').style.width = `${pct}%`;
    document.getElementById('azkarProgressText').textContent = `${completed} من ${cat.items.length} مكتمل`;

    const listEl = document.getElementById('azkarList');
    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-zikr-id]').forEach((card) => {
      card.addEventListener('click', () => {
        const id = card.dataset.zikrId;
        const item = cat.items.find((x) => x.id === id);
        if (!item) return;
        const rem = getZikrRemaining(item);
        if (rem <= 0) return;
        state.azkarProgress.date = getTodayKey();
        state.azkarProgress.counts[id] = rem - 1;
        if (navigator.vibrate) {
          try { navigator.vibrate(rem - 1 === 0 ? [35, 40, 35] : 18); } catch (e) {}
        }
        saveState();
        renderAzkar();
      });
    });
  }

  // ==================== TASBIH ====================
  function renderTasbih() {
    document.getElementById('tasbihPhraseSelect').value = state.tasbih.phrase;
    document.getElementById('tasbihTargetSelect').value = String(state.tasbih.target);
    document.getElementById('tasbihActivePhrase').textContent = state.tasbih.phrase;
    document.getElementById('tasbihCountDisplay').textContent = String(state.tasbih.current);
    document.getElementById('tasbihTargetDisplay').textContent =
      state.tasbih.target > 0 ? `الهدف: ${state.tasbih.target}` : 'تسبيح مفتوح';
    document.getElementById('tasbihTodayTotal').textContent = String(state.tasbih.todayTotal);
  }

  // ==================== NOTES & APPOINTMENTS ====================
  function renderNotes() {
    const listEl = document.getElementById('notesList');
    if (state.notes.length === 0) {
      listEl.innerHTML = `
        <div class="card empty-card">
          <strong>المفكرة فارغة حالياً</strong>
          <p>سجلي مواعيد الأطباء، التطعيمات، طلبات البيت، أو أي ميعاد مهم.</p>
        </div>`;
      return;
    }

    const sorted = [...state.notes].sort((a, b) => Number(a.done) - Number(b.done));
    listEl.innerHTML = sorted.map((note) => `
      <article class="card note-card ${note.done ? 'is-done' : ''}">
        <div class="dose-top">
          ${note.date ? `<span class="child-pill">📅 ${escapeHtml(note.date)}</span>` : ''}
          ${note.time ? `<span class="time-pill">⏰ ${escapeHtml(formatTimeAr(note.time))}</span>` : ''}
        </div>
        <div class="note-title" style="margin-top:0.35rem">${escapeHtml(note.title)}</div>
        ${note.details ? `<p class="note-details">${escapeHtml(note.details)}</p>` : ''}
        <div class="med-item-actions">
          <button type="button" class="btn btn-sm ${note.done ? 'btn-outline' : 'btn-success-soft'}" data-done-note="${escapeHtml(note.id)}">
            ${note.done ? 'إعادة فتح' : 'تم ✅'}
          </button>
          <button type="button" class="btn btn-sm btn-soft" data-speak-note="${escapeHtml(note.id)}">🔊 قراءة</button>
          <button type="button" class="btn btn-sm btn-outline" data-edit-note="${escapeHtml(note.id)}">تعديل</button>
          <button type="button" class="btn btn-sm btn-danger-soft" data-del-note="${escapeHtml(note.id)}">حذف</button>
        </div>
      </article>`).join('');

    listEl.querySelectorAll('[data-done-note]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const n = state.notes.find((x) => x.id === btn.dataset.doneNote);
        if (!n) return;
        n.done = !n.done;
        saveState();
        renderNotes();
      });
    });

    listEl.querySelectorAll('[data-speak-note]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const n = state.notes.find((x) => x.id === btn.dataset.speakNote);
        if (n) playAlertSoundAndSpeak(`تنبيه ميعاد، ${n.title}`);
      });
    });

    listEl.querySelectorAll('[data-edit-note]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const n = state.notes.find((x) => x.id === btn.dataset.editNote);
        if (n) openNoteDialog(n);
      });
    });

    listEl.querySelectorAll('[data-del-note]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.notes = state.notes.filter((x) => x.id !== btn.dataset.delNote);
        saveState();
        renderNotes();
        showToast('تم حذف الملاحظة');
      });
    });
  }

  function openNoteDialog(note = null) {
    document.getElementById('noteDialogTitle').textContent = note ? 'تعديل الميعاد / الملاحظة' : 'ميعاد أو ملاحظة جديدة';
    document.getElementById('noteEditId').value = note ? note.id : '';
    document.getElementById('noteTitleInput').value = note ? note.title : '';
    document.getElementById('noteDetailsInput').value = note ? (note.details || '') : '';
    document.getElementById('noteDateInput').value = note ? (note.date || '') : getTodayKey();
    document.getElementById('noteTimeInput').value = note ? (note.time || '') : '';
    document.getElementById('noteDialog').showModal();
  }

  // ==================== SETTINGS CHILDREN LIST ====================
  function renderSettingsChildren() {
    const box = document.getElementById('settingsChildrenList');
    box.innerHTML = state.children.map((name) => `
      <span class="chip">
        ${escapeHtml(name)}
        ${state.children.length > 1 ? `<button type="button" data-remove-child="${escapeHtml(name)}" style="border:none;background:none;color:inherit;cursor:pointer;padding:0 0.25rem;min-block-size:24px;min-inline-size:24px" aria-label="حذف ${escapeHtml(name)}">✕</button>` : ''}
      </span>`).join('');

    box.querySelectorAll('[data-remove-child]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.removeChild;
        state.children = state.children.filter((c) => c !== target);
        saveState();
        renderSettingsChildren();
        renderMedicinesUI();
      });
    });
  }

  // ==================== ALARM SCHEDULER ====================
  function triggerAlarmModal(alarmObj) {
    activeAlarm = alarmObj;
    const dlg = document.getElementById('alarmDialog');
    document.getElementById('alarmDialogTitle').textContent = alarmObj.title;
    const kicker = document.getElementById('alarmKicker');
    if (kicker) kicker.textContent = alarmObj.isLate ? 'فات الميعاد' : 'حان الآن الميعاد';
    document.getElementById('alarmDialogSub').textContent = alarmObj.sub;
    document.getElementById('alarmDoneBtn').textContent = alarmObj.type === 'med' ? '✅ تم أخذ الجرعة' : '✅ تم الاطلاع';

    if (!dlg.open) dlg.showModal();
    playAlertSoundAndSpeak(alarmObj.speechText);
    showSystemNotification(alarmObj.title, alarmObj.sub || alarmObj.speechText);

    clearTimeout(alarmRepeatTimer);
    alarmRepeatTimer = setTimeout(() => {
      if (dlg.open && activeAlarm) {
        speakArabic(activeAlarm.speechText);
      }
    }, 6500);
  }

  function closeAlarmModal() {
    clearTimeout(alarmRepeatTimer);
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (e) {}
    }
    const dlg = document.getElementById('alarmDialog');
    if (dlg.open) dlg.close();
    activeAlarm = null;
  }

  // A dose added today with a time that already passed is not a missed dose:
  // the medicine did not exist yet. Older medicines (no createdAt) always qualify.
  function doseWasAlreadyScheduled(med, time) {
    if (!med.createdAt) return true;
    const doseMoment = new Date(`${getTodayKey()}T${time}:00`).getTime();
    return doseMoment >= Number(med.createdAt);
  }

  // Rings for every dose whose time has already come today and is still untaken,
  // including doses missed while the app was closed or the phone was locked.
  // `force` re-rings unconfirmed doses right away (on open / on returning to the app).
  function checkDueAlarms(force) {
    if (activeAlarm) return;
    const now = new Date();
    const today = getTodayKey();
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const nowTs = Date.now();

    // 1. Check medicines
    for (const med of state.medicines) {
      if (!isMedicineActiveToday(med)) continue;
      const dueTimes = (med.times || [])
        .filter((time) => parseMinutes(time) <= nowMins)
        .filter((time) => doseWasAlreadyScheduled(med, time))
        .sort((a, b) => parseMinutes(a) - parseMinutes(b));

      for (const time of dueTimes) {
        const logKey = `${today}|${med.id}|${time}`;
        const log = state.doseLogs[logKey];
        if (log && log.status === 'done') continue;
        if (log && log.status === 'snoozed' && log.snoozeUntil && nowTs < log.snoozeUntil) continue;
        if (log && log.status === 'triggered' && !force && nowTs - (log.triggeredAt || 0) < REPEAT_ALERT_MS) continue;

        const lateBy = nowMins - parseMinutes(time);
        const isLate = lateBy >= 1;
        state.doseLogs[logKey] = { status: 'triggered', triggeredAt: nowTs };
        saveState();
        const speechText = isLate
          ? `فات ميعاد ${med.name} ل${med.childName}${med.dose ? `، الجرعة ${med.dose}` : ''}`
          : buildMedicineSpeechText(med);
        triggerAlarmModal({
          type: 'med',
          logKey,
          title: isLate ? `فات ميعاد ${med.name} ل${med.childName}` : `ميعاد ${med.name} ل${med.childName}`,
          sub: `${formatTimeAr(time)}${med.dose ? ` • ${med.dose}` : ''}${isLate ? ' • الجرعة متأخرة' : ''}`,
          isLate,
          speechText
        });
        return;
      }
    }

    // 2. Check scheduled notes
    for (const note of state.notes) {
      if (note.done || !note.time) continue;
      const targetDate = note.date || today;
      if (targetDate !== today) continue;
      if (parseMinutes(note.time) > nowMins) continue;
      if (note.snoozeUntil && nowTs < note.snoozeUntil) continue;
      if (note.alerted && (!force || nowTs - (note.alertedAt || 0) < REPEAT_ALERT_MS)) continue;

      note.alerted = true;
      note.alertedAt = nowTs;
      delete note.snoozeUntil;
      saveState();
      const speechText = `تنبيه ميعاد، ${note.title}`;
      triggerAlarmModal({
        type: 'note',
        noteId: note.id,
        title: note.title,
        sub: note.details || formatTimeAr(note.time),
        speechText
      });
      return;
    }
  }

  // ==================== WAKE LOCK & NOTIFICATIONS ====================
  async function toggleWakeLock() {
    const btn = document.getElementById('wakeLockBtn');
    if (!('wakeLock' in navigator)) {
      showToast('المتصفح لا يدعم إبقاء الشاشة نشطة');
      return;
    }
    try {
      if (wakeLockSentinel) {
        await wakeLockSentinel.release();
        wakeLockSentinel = null;
        btn.setAttribute('aria-pressed', 'false');
        showToast('تم إيقاف وضع إبقاء الشاشة نشطة');
      } else {
        wakeLockSentinel = await navigator.wakeLock.request('screen');
        btn.setAttribute('aria-pressed', 'true');
        showToast('الشاشة ستبقى نشطة لمتابعة تنبيهات الأدوية 🔔');
        wakeLockSentinel.addEventListener('release', () => {
          wakeLockSentinel = null;
          btn.setAttribute('aria-pressed', 'false');
        });
      }
    } catch (e) {
      showToast('تعذر تفعيل وضع إبقاء الشاشة نشطة');
    }
  }

  function updateNotifBanner() {
    const banner = document.getElementById('notifBanner');
    if (!('Notification' in window)) {
      banner.hidden = true;
      return;
    }
    banner.hidden = Notification.permission === 'granted' || Notification.permission === 'denied';
  }

  // ==================== BACKUP (EXPORT / IMPORT) ====================
  function exportBackup() {
    try {
      const payload = {
        app: 'om-hamza-app',
        version: BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        state
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `om-hamza-backup-${getTodayKey()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('تم تنزيل النسخة الاحتياطية — احتفظي بالملف في مكان آمن');
    } catch (e) {
      showToast('تعذر إنشاء النسخة الاحتياطية');
    }
  }

  function importBackupFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let incoming = null;
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        incoming = parsed && parsed.state ? parsed.state : parsed;
      } catch (e) {
        showToast('الملف مش نسخة احتياطية صالحة');
        return;
      }
      if (!incoming || !Array.isArray(incoming.medicines) || !Array.isArray(incoming.notes)) {
        showToast('الملف مش نسخة احتياطية صالحة');
        return;
      }
      const medCount = incoming.medicines.length;
      const noteCount = incoming.notes.length;
      if (!confirm(`هيتم استبدال البيانات الحالية بـ ${medCount} دواء و${noteCount} ملاحطة من الملف. متابعة؟`)) {
        return;
      }
      const base = defaultState();
      state = {
        ...base,
        ...incoming,
        children: Array.isArray(incoming.children) && incoming.children.length > 0 ? incoming.children : [...DEFAULT_CHILDREN],
        medicines: incoming.medicines,
        doseLogs: incoming.doseLogs && typeof incoming.doseLogs === 'object' ? incoming.doseLogs : {},
        notes: incoming.notes,
        azkarProgress: incoming.azkarProgress || base.azkarProgress,
        tasbih: { ...base.tasbih, ...(incoming.tasbih || {}) },
        settings: { ...base.settings, ...(incoming.settings || {}) }
      };
      saveState();
      renderMedicinesUI();
      renderAzkar();
      renderTasbih();
      renderNotes();
      const dlg = document.getElementById('settingsDialog');
      if (dlg.open) dlg.close();
      showToast('تم استرجاع النسخة الاحتياطية ✅');
    };
    reader.onerror = () => showToast('تعذر قراءة الملف');
    reader.readAsText(file);
  }

  // ==================== INIT & EVENT WIRING ====================
  function init() {
    // Today Arabic date
    try {
      document.getElementById('todayDateLabel').textContent = new Intl.DateTimeFormat('ar-EG', {
        weekday: 'long',
        day: 'numeric',
        month: 'long'
      }).format(new Date());
    } catch (e) {}

    setupDialogFallbacks();
    applyThemeFromStorage();
    updateNotifBanner();

    // Bottom navigation
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Topbar buttons
    document.getElementById('wakeLockBtn').addEventListener('click', toggleWakeLock);
    document.getElementById('openSettingsBtn').addEventListener('click', () => {
      document.getElementById('settingVoiceEnabled').checked = state.settings.voiceEnabled;
      document.getElementById('settingChimeEnabled').checked = state.settings.chimeEnabled;
      renderSettingsChildren();
      applyThemeFromStorage();
      document.getElementById('settingsDialog').showModal();
    });

    document.getElementById('enableNotifBtn').addEventListener('click', async () => {
      try {
        const perm = await Notification.requestPermission();
        updateNotifBanner();
        if (perm === 'granted') showToast('تم تفعيل الإشعارات بنجاح 🔔');
      } catch (e) {}
    });

    // Medicine modal events
    document.getElementById('openAddMedBtn').addEventListener('click', () => openMedDialog(null));
    document.querySelectorAll('[data-sched-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setSchedMode(btn.dataset.schedMode));
    });
    document.getElementById('medIntervalHours').addEventListener('change', updateIntervalPreview);
    document.getElementById('medWakingOnly').addEventListener('change', updateIntervalPreview);
    document.getElementById('medFirstTime').addEventListener('input', updateIntervalPreview);
    document.getElementById('addCustomTimeBtn').addEventListener('click', () => addCustomTimeRow('14:00'));

    document.getElementById('medVoicePreviewBtn').addEventListener('click', () => {
      const childName = document.getElementById('medChildInput').value.trim() || 'حمزة';
      const name = document.getElementById('medNameInput').value.trim() || 'دواء البرد';
      const dose = document.getElementById('medDoseInput').value.trim();
      playAlertSoundAndSpeak(buildMedicineSpeechText({ childName, name, dose }));
    });

    document.getElementById('medForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const editId = document.getElementById('medEditId').value;
      const childName = document.getElementById('medChildInput').value.trim();
      const name = document.getElementById('medNameInput').value.trim();
      const dose = document.getElementById('medDoseInput').value.trim();
      const days = Math.max(1, Number(document.getElementById('medDaysInput').value) || 5);

      let times = [];
      let intervalHours = null;
      let firstTime = null;
      let wakingOnly = false;
      if (activeSchedMode === 'interval') {
        intervalHours = Number(document.getElementById('medIntervalHours').value) || 8;
        firstTime = document.getElementById('medFirstTime').value || '08:00';
        wakingOnly = document.getElementById('medWakingOnly').checked;
        const computed = computeIntervalTimes(firstTime, intervalHours, wakingOnly);
        times = computed.times;
        if (times.length === 0) {
          showToast('كل المواعيد وقعت في وقت النوم — ألغي «تجنب أوقات النوم» أو خففي التكرار');
          return;
        }
      } else {
        times = Array.from(document.querySelectorAll('.custom-time-input'))
          .map((i) => i.value)
          .filter(Boolean);
        times = Array.from(new Set(times)).sort();
      }

      if (!childName || !name || times.length === 0) {
        showToast('يرجى إدخال الاسم واسم الدواء وميعاد واحد على الأقل');
        return;
      }

      if (!state.children.includes(childName)) {
        state.children.push(childName);
      }

      if (editId) {
        const idx = state.medicines.findIndex((m) => m.id === editId);
        if (idx >= 0) {
          state.medicines[idx] = {
            ...state.medicines[idx],
            childName,
            name,
            dose,
            days,
            mode: activeSchedMode,
            intervalHours,
            firstTime,
            wakingOnly,
            times
          };
        }
        showToast('تم تعديل الدواء بنجاح');
      } else {
        state.medicines.push({
          id: 'med_' + Date.now(),
          childName,
          name,
          dose,
          days,
          startDate: getTodayKey(),
          createdAt: Date.now(),
          mode: activeSchedMode,
          intervalHours,
          firstTime,
          wakingOnly,
          times,
          paused: false
        });
        showToast(`تم حفظ ${name} ل${childName} ✅`);
      }

      saveState();
      renderMedicinesUI();
      document.getElementById('medDialog').close();
    });

    // Azkar events
    document.querySelectorAll('[data-azkar-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeAzkarCat = btn.dataset.azkarCat;
        renderAzkar();
      });
    });

    document.getElementById('resetAzkarBtn').addEventListener('click', () => {
      const cat = window.AZKAR_DATA[activeAzkarCat];
      if (!cat) return;
      cat.items.forEach((item) => { delete state.azkarProgress.counts[item.id]; });
      saveState();
      renderAzkar();
      showToast('تم تصفير عداد القسم');
    });

    // Tasbih events
    document.getElementById('tasbihPhraseSelect').addEventListener('change', (e) => {
      state.tasbih.phrase = e.target.value;
      state.tasbih.current = 0;
      saveState();
      renderTasbih();
    });

    document.getElementById('tasbihTargetSelect').addEventListener('change', (e) => {
      state.tasbih.target = Number(e.target.value);
      saveState();
      renderTasbih();
    });

    document.getElementById('tasbihTapBtn').addEventListener('click', () => {
      state.tasbih.date = getTodayKey();
      state.tasbih.current += 1;
      state.tasbih.todayTotal += 1;
      const reached = state.tasbih.target > 0 && state.tasbih.current === state.tasbih.target;
      if (navigator.vibrate) {
        try { navigator.vibrate(reached ? [40, 60, 40] : 16); } catch (e) {}
      }
      if (reached) showToast(`ما شاء الله! اكتمل هدف ${state.tasbih.target}`);
      saveState();
      renderTasbih();
    });

    document.getElementById('tasbihResetBtn').addEventListener('click', () => {
      state.tasbih.current = 0;
      saveState();
      renderTasbih();
    });

    // Notes events
    document.getElementById('openAddNoteBtn').addEventListener('click', () => openNoteDialog(null));
    document.getElementById('noteForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const editId = document.getElementById('noteEditId').value;
      const title = document.getElementById('noteTitleInput').value.trim();
      const details = document.getElementById('noteDetailsInput').value.trim();
      const date = document.getElementById('noteDateInput').value;
      const time = document.getElementById('noteTimeInput').value;
      if (!title) return;

      if (editId) {
        const idx = state.notes.findIndex((n) => n.id === editId);
        if (idx >= 0) {
          state.notes[idx] = { ...state.notes[idx], title, details, date, time, alerted: false };
        }
      } else {
        state.notes.push({
          id: 'note_' + Date.now(),
          title,
          details,
          date,
          time,
          done: false,
          alerted: false
        });
      }
      saveState();
      renderNotes();
      document.getElementById('noteDialog').close();
      showToast('تم حفظ الملاحظة');
    });

    // Alarm modal buttons
    document.getElementById('alarmSpeakAgainBtn').addEventListener('click', () => {
      if (activeAlarm) playAlertSoundAndSpeak(activeAlarm.speechText);
    });

    document.getElementById('alarmSnoozeBtn').addEventListener('click', () => {
      if (!activeAlarm) return;
      const snoozeUntil = Date.now() + 10 * 60 * 1000;
      if (activeAlarm.type === 'med') {
        state.doseLogs[activeAlarm.logKey] = { status: 'snoozed', snoozeUntil };
      } else if (activeAlarm.type === 'note') {
        const n = state.notes.find((x) => x.id === activeAlarm.noteId);
        if (n) n.snoozeUntil = snoozeUntil;
      }
      saveState();
      closeAlarmModal();
      showToast('تم التأجيل 10 دقائق ⏰');
    });

    document.getElementById('alarmDoneBtn').addEventListener('click', () => {
      if (!activeAlarm) return;
      if (activeAlarm.type === 'med') {
        state.doseLogs[activeAlarm.logKey] = { status: 'done', doneAt: Date.now() };
        renderMedicinesUI();
      } else if (activeAlarm.type === 'note') {
        const n = state.notes.find((x) => x.id === activeAlarm.noteId);
        if (n) n.done = true;
        renderNotes();
      }
      saveState();
      closeAlarmModal();
      showToast('تم التسجيل بنجاح ✅');
    });

    // Settings events
    document.querySelectorAll('[data-theme-val]').forEach((btn) => {
      btn.addEventListener('click', () => setTheme(btn.dataset.themeVal));
    });

    document.getElementById('settingVoiceEnabled').addEventListener('change', (e) => {
      state.settings.voiceEnabled = e.target.checked;
      saveState();
    });

    document.getElementById('settingChimeEnabled').addEventListener('change', (e) => {
      state.settings.chimeEnabled = e.target.checked;
      saveState();
    });

    document.getElementById('testVoiceGlobalBtn').addEventListener('click', () => {
      playAlertSoundAndSpeak('تنبيه، ميعاد دواء البرد لحمزة');
    });

    document.getElementById('addChildNameBtn').addEventListener('click', () => {
      const inp = document.getElementById('newChildNameInput');
      const name = inp.value.trim();
      if (!name) return;
      if (!state.children.includes(name)) {
        state.children.push(name);
        saveState();
        renderSettingsChildren();
        renderMedicinesUI();
        showToast(`تمت إضافة ${name}`);
      }
      inp.value = '';
    });

    // Backup (export / import)
    document.getElementById('exportBackupBtn').addEventListener('click', exportBackup);
    const importInput = document.getElementById('importBackupInput');
    document.getElementById('importBackupBtn').addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', () => {
      const file = importInput.files && importInput.files[0];
      if (file) importBackupFile(file);
      importInput.value = '';
    });

    // PWA Install Prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      document.getElementById('installBtn').hidden = false;
    });

    document.getElementById('installBtn').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      document.getElementById('installBtn').hidden = true;
    });

    // Register Service Worker
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // Preload speech voices
    if ('speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
      window.speechSynthesis.onvoiceschanged = () => window.speechSynthesis.getVoices();
    }

    // Initial renders
    renderMedicinesUI();
    renderAzkar();
    renderTasbih();
    renderNotes();

    // Scheduler loop every 10 seconds
    setInterval(() => {
      checkDueAlarms();
      renderMedicinesUI();
    }, 10000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) checkDueAlarms(true);
    });

    // Catch up on anything missed while the app was closed
    checkDueAlarms(true);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
