'use strict';
(function () {
  const { $, $$, esc, fmtDateTime, fmtTime, fmtDate, today, age, minutesSince, setMessage, api } = window.Clinic;

  const SESSION_KEY = 'clinic.session';
  const LAST_NAME_KEY = 'clinic.staffName';
  const REFRESH_MS = 30000;
  const RECORD_FIELDS = ['symptoms', 'diagnosis', 'treatment', 'medication', 'notes', 'followup_date'];
  const STATUS = {
    waiting: { label: 'Chờ khám', cls: 'waiting', rank: 1 },
    in_progress: { label: 'Đang khám', cls: 'progress', rank: 0 },
    done: { label: 'Hoàn thành', cls: 'done', rank: 2 },
    no_show: { label: 'Bỏ về', cls: 'muted', rank: 3 },
    cancelled: { label: 'Đã hủy', cls: 'muted', rank: 3 },
  };
  const STATUS_ACTIONS = {
    waiting: ['in_progress', 'no_show', 'cancelled'],
    in_progress: ['waiting', 'no_show', 'cancelled'],
    done: [],
    no_show: ['waiting'],
    cancelled: ['waiting'],
  };

  const state = {
    token: '',
    staff: '',
    expiresAt: 0,
    visits: [],
    listMode: 'day',
    patient: null,
    patientVisits: [],
    labResults: [],
    currentVisitId: '',
    dirty: false,
    listRequest: 0,
    lockTimer: null,
  };

  const drawer = $('#patient-panel');
  const recordForm = $('#record-form');
  const patientForm = $('#patient-form');

  // ---------- utilities ----------
  let toastTimer;
  function toast(text, type = 'success') {
    const el = $('#toast');
    el.textContent = text;
    el.className = 'toast show ' + type;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast'; }, 3500);
  }

  function badge(status) {
    const s = STATUS[status] || STATUS.waiting;
    return `<span class="badge ${s.cls}">${s.label}</span>`;
  }

  function recordOf(visit) {
    const r = visit && visit.medical_records;
    return (Array.isArray(r) ? r[0] : r) || {};
  }

  function confirmDiscard() {
    return !state.dirty || confirm('Kết quả khám chưa được lưu. Bỏ qua thay đổi?');
  }

  function setDirty(value) {
    state.dirty = value;
    recordForm.classList.toggle('is-dirty', value);
  }

  async function authApi(action, data) {
    try {
      return await api(action, data, state.token);
    } catch (err) {
      if (err.status === 401) lock('Phiên làm việc đã hết hạn. Vui lòng nhập lại PIN.');
      throw err;
    }
  }

  // ---------- session ----------
  function startSession({ token, name, expires_at }) {
    state.token = token;
    state.staff = name;
    state.expiresAt = expires_at;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token, name, expires_at }));
    $('#staff-name').textContent = name;
    $('#unlock').classList.add('hidden');
    $('#workspace').classList.remove('hidden');
    $('#session-bar').classList.remove('hidden');
    clearTimeout(state.lockTimer);
    state.lockTimer = setTimeout(() => lock('Phiên làm việc đã hết hạn. Vui lòng nhập lại PIN.'), Math.max(0, expires_at - Date.now()));
    loadVisits();
  }

  function lock(reason = '') {
    state.token = '';
    state.patient = null;
    clearTimeout(state.lockTimer);
    sessionStorage.removeItem(SESSION_KEY);
    setDirty(false);
    if (drawer.open) drawer.close();
    $('#workspace').classList.add('hidden');
    $('#session-bar').classList.add('hidden');
    $('#unlock').classList.remove('hidden');
    $('#visits').innerHTML = '';
    setMessage($('#pin-message'), reason);
  }

  function restoreSession() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      if (saved && saved.token && saved.expires_at > Date.now() + 60000) {
        startSession(saved);
        return;
      }
    } catch { /* ignore corrupted storage */ }
    sessionStorage.removeItem(SESSION_KEY);
  }

  $('#pin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const button = form.querySelector('button');
    const data = Object.fromEntries(new FormData(form));
    button.disabled = true;
    setMessage($('#pin-message'), '');
    try {
      const session = await api('unlock', { name: data.name, pin: data.pin });
      form.elements.pin.value = '';
      localStorage.setItem(LAST_NAME_KEY, data.name.trim());
      startSession(session);
    } catch (err) {
      setMessage($('#pin-message'), err.message);
      form.elements.pin.select();
    } finally {
      button.disabled = false;
    }
  });

  $('#pin-form').elements.name.value = localStorage.getItem(LAST_NAME_KEY) || '';

  $('#lock').addEventListener('click', () => {
    if (confirmDiscard()) lock();
  });

  // ---------- visit list ----------
  $('#date-filter').value = today();

  function updateTitle() {
    const day = $('#date-filter').value;
    $('#dash-title').textContent = state.listMode === 'search'
      ? 'Kết quả tìm kiếm'
      : day === today() ? 'Lượt khám hôm nay' : 'Lượt khám ngày ' + fmtDate(day);
  }

  async function loadVisits() {
    if (!state.token) return;
    const requestId = ++state.listRequest;
    const list = $('#visits');
    list.setAttribute('aria-busy', 'true');
    try {
      const search = $('#search').value.trim();
      const result = await authApi('list', { search, day: $('#date-filter').value || today() });
      if (requestId !== state.listRequest) return;
      state.visits = result.visits || [];
      state.listMode = result.mode;
      let hint = state.listMode === 'search' ? 'Đang tìm trên mọi ngày (bỏ qua bộ lọc ngày), mới nhất trước.' : '';
      if (result.truncated) hint += ' Chỉ hiển thị một phần kết quả, hãy thu hẹp tìm kiếm.';
      $('#list-hint').textContent = hint.trim();
      updateTitle();
      renderVisits();
    } catch (err) {
      if (requestId === state.listRequest) list.innerHTML = `<p class="message error">${esc(err.message)}</p>`;
    } finally {
      list.setAttribute('aria-busy', 'false');
    }
  }

  function renderVisits() {
    const visits = state.visits;
    const count = (s) => visits.filter((v) => v.status === s).length;
    $('#stat-all').textContent = visits.length;
    $('#stat-waiting').textContent = count('waiting');
    $('#stat-progress').textContent = count('in_progress');
    $('#stat-done').textContent = count('done');

    const filter = $('#status-filter').value;
    let rows = visits.filter((v) => !filter
      || (filter === 'active' ? ['waiting', 'in_progress'].includes(v.status) : v.status === filter));
    if (state.listMode === 'day') {
      rows = rows.slice().sort((a, b) => (STATUS[a.status]?.rank ?? 9) - (STATUS[b.status]?.rank ?? 9)
        || a.queue_number - b.queue_number);
    }

    $('#visits').innerHTML = rows.length
      ? rows.map(visitRow).join('')
      : '<p class="empty">Không có lượt khám phù hợp.</p>';
  }

  function visitRow(v) {
    const p = v.patients || {};
    const meta = [age(p.date_of_birth), p.phone && esc(p.phone)];
    if (state.listMode === 'search') meta.push('Đến ' + fmtDateTime(v.checkin_time));
    else meta.push('Đến ' + fmtTime(v.checkin_time));
    if (v.status === 'waiting' && v.visit_day === today()) {
      const mins = minutesSince(v.checkin_time);
      meta.push(`<span class="${mins >= 30 ? 'late' : ''}">chờ ${mins} phút</span>`);
    }
    if (v.status === 'in_progress' && v.started_at) meta.push('khám từ ' + fmtTime(v.started_at));
    return `<div class="visit s-${esc(v.status)}" role="listitem">
      <div class="queue" aria-label="Số thứ tự">${esc(v.queue_number ?? '')}</div>
      <div class="visit-main">
        <strong>${esc(p.full_name)}</strong>
        <small>${meta.filter(Boolean).join(' · ')}</small>
        ${v.reason ? `<small class="reason-line">${esc(v.reason)}</small>` : ''}
      </div>
      <div class="visit-actions">
        ${badge(v.status)}
        ${v.status === 'waiting' ? `<button class="secondary small" type="button" data-call="${esc(v.id)}" data-patient="${esc(v.patient_id)}">Gọi khám</button>` : ''}
        <button class="outline small" type="button" data-open="${esc(v.patient_id)}" data-visit="${esc(v.id)}">Chi tiết</button>
      </div>
    </div>`;
  }

  $('#visits').addEventListener('click', async (e) => {
    const call = e.target.closest('[data-call]');
    if (call) {
      call.disabled = true;
      try {
        await authApi('set_status', { visit_id: call.dataset.call, status: 'in_progress' });
        loadVisits();
        openPatient(call.dataset.patient, call.dataset.call);
      } catch (err) {
        toast(err.message, 'error');
        call.disabled = false;
      }
      return;
    }
    const open = e.target.closest('[data-open]');
    if (open) openPatient(open.dataset.open, open.dataset.visit);
  });

  let searchTimer;
  $('#search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadVisits, 350);
  });
  $('#date-filter').addEventListener('change', () => {
    if (!$('#date-filter').value) $('#date-filter').value = today();
    loadVisits();
  });
  $('#status-filter').addEventListener('change', renderVisits);
  $('#refresh').addEventListener('click', loadVisits);

  // ---------- tabs & follow-ups ----------
  function showTab(name) {
    const isVisits = name === 'visits';
    $('#tab-visits').setAttribute('aria-selected', String(isVisits));
    $('#tab-followups').setAttribute('aria-selected', String(!isVisits));
    $('#view-visits').classList.toggle('hidden', !isVisits);
    $('#view-followups').classList.toggle('hidden', isVisits);
    if (isVisits) updateTitle();
    else {
      $('#dash-title').textContent = 'Lịch hẹn tái khám';
      loadFollowups();
    }
  }
  $('#tab-visits').addEventListener('click', () => showTab('visits'));
  $('#tab-followups').addEventListener('click', () => showTab('followups'));

  async function loadFollowups() {
    const list = $('#followups');
    const days = Number($('#followup-range').value);
    try {
      const { followups } = await authApi('followups', { from: today(), to: today(days) });
      list.innerHTML = followups.length ? followups.map((f) => {
        const v = f.visits || {};
        const p = v.patients || {};
        const isToday = f.followup_date === today();
        return `<div class="visit" role="listitem">
          <div class="queue date ${isToday ? 'today' : ''}">${esc(fmtDate(f.followup_date).slice(0, 5))}</div>
          <div class="visit-main">
            <strong>${esc(p.full_name)}</strong>
            <small>${esc(p.phone)} · Khám lần trước ${fmtDateTime(v.checkin_time)}</small>
            ${f.diagnosis ? `<small class="reason-line">Chẩn đoán: ${esc(f.diagnosis)}</small>` : ''}
          </div>
          <div class="visit-actions">
            ${isToday ? '<span class="badge progress">Hôm nay</span>' : ''}
            ${p.phone ? `<a class="outline small btn-link" href="tel:${esc(p.phone)}">Gọi điện</a>` : ''}
            <button class="outline small" type="button" data-open="${esc(v.patient_id)}" data-visit="${esc(f.visit_id)}">Chi tiết</button>
          </div>
        </div>`;
      }).join('') : '<p class="empty">Không có lịch hẹn tái khám trong khoảng này.</p>';
    } catch (err) {
      list.innerHTML = `<p class="message error">${esc(err.message)}</p>`;
    }
  }
  $('#followup-range').addEventListener('change', loadFollowups);
  $('#followup-refresh').addEventListener('click', loadFollowups);
  $('#followups').addEventListener('click', (e) => {
    const open = e.target.closest('[data-open]');
    if (open) openPatient(open.dataset.open, open.dataset.visit);
  });

  // ---------- patient drawer ----------
  async function openPatient(patientId, visitId) {
    if (drawer.open && !confirmDiscard()) return;
    try {
      const data = await authApi('patient', { patient_id: patientId });
      state.patient = data.patient;
      state.patientVisits = data.visits || [];
      state.labResults = data.lab_results || [];
      state.currentVisitId = '';
      setDirty(false);
      renderPatient();
      patientForm.classList.add('hidden');
      const target = state.patientVisits.find((v) => v.id === visitId) || state.patientVisits[0];
      if (target) selectVisit(target.id, true);
      else recordForm.classList.add('hidden');
      if (!drawer.open) drawer.showModal();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function reloadPatient() {
    const visitId = state.currentVisitId;
    const data = await authApi('patient', { patient_id: state.patient.id });
    state.patient = data.patient;
    state.patientVisits = data.visits || [];
    state.labResults = data.lab_results || [];
    renderPatient();
    if (visitId) selectVisit(visitId, true);
  }

  function renderLabResults() {
    const area = $('#lab-results');
    area.replaceChildren();
    if (!state.labResults.length) {
      const empty = document.createElement('p');
      empty.className = 'muted'; empty.textContent = 'Chưa có ảnh kết quả cận lâm sàng.';
      area.append(empty); return;
    }
    for (const item of state.labResults) {
      const card = document.createElement('article'); card.className = 'lab-card';
      const img = document.createElement('img'); img.src = item.url; img.alt = item.title; img.loading = 'lazy';
      const title = document.createElement('strong'); title.textContent = item.title;
      const link = document.createElement('a'); link.href = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Xem ảnh lớn';
      const del = document.createElement('button'); del.type = 'button'; del.className = 'outline small warn'; del.textContent = 'Xóa ảnh';
      del.addEventListener('click', async () => {
        if (!confirm('Xóa kết quả "' + item.title + '" khỏi hồ sơ?')) return;
        try { await authApi('delete_lab_result', { patient_id: state.patient.id, result_id: item.id }); await reloadPatient(); toast('Đã xóa ảnh'); }
        catch (err) { toast(err.message, 'error'); }
      });
      card.append(img, title, link, del); area.append(card);
    }
  }

  $('#lab-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const file = form.elements.image.files[0];
    const title = form.elements.title.value.trim();
    const msg = $('#lab-message');
    if (!state.patient || !file || !title) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 3 * 1024 * 1024 || file.size === 0) {
      setMessage(msg, 'Chỉ chọn ảnh JPG, PNG hoặc WebP, dung lượng tối đa 3 MB.', 'error'); return;
    }
    const button = form.querySelector('button[type="submit"]'); button.disabled = true;
    setMessage(msg, 'Đang tải ảnh lên...');
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(file);
      });
      await authApi('upload_lab_result', { patient_id: state.patient.id, title, image_data: dataUrl });
      form.reset(); await reloadPatient(); setMessage(msg, 'Đã lưu ảnh kết quả thành công.', 'success');
    } catch (err) { setMessage(msg, err.message, 'error'); }
    finally { button.disabled = false; }
  });

  function renderPatient() {
    renderLabResults();
    const p = state.patient;
    $('#patient-title').textContent = p.full_name;
    $('#patient-info').textContent = [
      `${fmtDate(p.date_of_birth)} (${age(p.date_of_birth)})`,
      p.gender,
      p.phone,
      p.address || 'Chưa có địa chỉ',
    ].join(' · ');
    $('#history').innerHTML = state.patientVisits.length ? state.patientVisits.map((v) => {
      const r = recordOf(v);
      return `<button type="button" class="history-item" data-visit="${esc(v.id)}">
        <span><strong>${fmtDateTime(v.checkin_time)}</strong> <span class="muted">· Số ${esc(v.queue_number)}</span>
        <small>${esc(r.diagnosis || v.reason || 'Chưa có kết quả')}</small></span>
        ${badge(v.status)}
      </button>`;
    }).join('') : '<p class="empty">Chưa có lượt khám.</p>';
  }

  function selectVisit(id, force = false) {
    if (!force && id !== state.currentVisitId && !confirmDiscard()) return;
    const v = state.patientVisits.find((x) => x.id === id);
    if (!v) return;
    const switched = id !== state.currentVisitId;
    state.currentVisitId = id;
    $$('#history [data-visit]').forEach((el) => el.classList.toggle('selected', el.dataset.visit === id));
    $('#record-visit-label').textContent = `Đến lúc ${fmtDateTime(v.checkin_time)} · Số thứ tự ${v.queue_number}`;
    $('#record-status').outerHTML = `<span id="record-status">${badge(v.status)}</span>`;
    const reason = $('#record-reason');
    reason.textContent = v.reason ? 'Lý do khám: ' + v.reason : '';
    reason.classList.toggle('hidden', !v.reason);
    $$('#status-actions [data-status]').forEach((b) => {
      b.classList.toggle('hidden', !(STATUS_ACTIONS[v.status] || []).includes(b.dataset.status));
    });
    const r = recordOf(v);
    RECORD_FIELDS.forEach((name) => { recordForm.elements[name].value = r[name] || ''; });
    recordForm.classList.remove('hidden');
    if (switched) setMessage($('#record-message'), '');
    setDirty(false);
  }

  $('#history').addEventListener('click', (e) => {
    const item = e.target.closest('[data-visit]');
    if (item) selectVisit(item.dataset.visit);
  });

  function closeDrawer() {
    if (!confirmDiscard()) return;
    setDirty(false);
    drawer.close();
  }
  $('#close-patient').addEventListener('click', closeDrawer);
  drawer.addEventListener('cancel', (e) => {
    e.preventDefault();
    closeDrawer();
  });
  drawer.addEventListener('click', (e) => {
    if (e.target === drawer) closeDrawer();
  });

  $('#new-visit').addEventListener('click', async () => {
    if (!confirmDiscard()) return;
    if (!confirm(`Tạo lượt khám mới hôm nay cho ${state.patient.full_name}?`)) return;
    try {
      const result = await authApi('new_visit', { patient_id: state.patient.id });
      toast(result.already_waiting
        ? `Bệnh nhân đã có lượt khám đang mở hôm nay (số ${result.queue_number}).`
        : `Đã tạo lượt khám, số thứ tự ${result.queue_number}.`);
      state.currentVisitId = result.visit_id;
      setDirty(false);
      await reloadPatient();
      loadVisits();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // ---------- edit patient ----------
  $('#edit-patient').addEventListener('click', () => {
    const p = state.patient;
    ['full_name', 'date_of_birth', 'phone', 'gender', 'address'].forEach((k) => { patientForm.elements[k].value = p[k] || ''; });
    patientForm.elements.date_of_birth.max = today();
    setMessage($('#patient-message'), '');
    patientForm.classList.remove('hidden');
    patientForm.elements.full_name.focus();
  });
  $('#cancel-edit').addEventListener('click', () => patientForm.classList.add('hidden'));

  patientForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = patientForm.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await authApi('update_patient', { patient_id: state.patient.id, patient: Object.fromEntries(new FormData(patientForm)) });
      patientForm.classList.add('hidden');
      toast('Đã cập nhật thông tin bệnh nhân.');
      await reloadPatient();
      loadVisits();
    } catch (err) {
      setMessage($('#patient-message'), err.message);
    } finally {
      button.disabled = false;
    }
  });

  // ---------- visit status ----------
  $('#status-actions').addEventListener('click', async (e) => {
    const button = e.target.closest('[data-status]');
    if (!button) return;
    const status = button.dataset.status;
    if ((status === 'no_show' || status === 'cancelled') && !confirm(`Chuyển lượt khám sang "${STATUS[status].label}"?`)) return;
    button.disabled = true;
    try {
      await authApi('set_status', { visit_id: state.currentVisitId, status });
      const keepDirty = state.dirty;
      const values = Object.fromEntries(new FormData(recordForm));
      await reloadPatient();
      if (keepDirty) {
        RECORD_FIELDS.forEach((k) => { recordForm.elements[k].value = values[k] || ''; });
        setDirty(true);
      }
      loadVisits();
      toast('Đã cập nhật trạng thái: ' + STATUS[status].label);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      button.disabled = false;
    }
  });

  // ---------- medical record ----------
  recordForm.addEventListener('input', () => setDirty(true));

  $$('[data-followup]', recordForm).forEach((chip) => chip.addEventListener('click', () => {
    recordForm.elements.followup_date.value = chip.dataset.followup ? today(Number(chip.dataset.followup)) : '';
    setDirty(true);
  }));

  recordForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.currentVisitId) return;
    const complete = e.submitter?.dataset.complete === 'true';
    const buttons = $$('button[type="submit"]', recordForm);
    buttons.forEach((b) => { b.disabled = true; });
    setMessage($('#record-message'), 'Đang lưu...', 'info');
    try {
      const record = Object.fromEntries(new FormData(recordForm));
      await authApi('save_record', { visit_id: state.currentVisitId, record, complete });
      setDirty(false);
      setMessage($('#record-message'), complete ? 'Đã lưu và hoàn thành lượt khám.' : 'Đã lưu nháp.', 'success');
      toast(complete ? 'Đã hoàn thành lượt khám.' : 'Đã lưu nháp.');
      await reloadPatient();
      loadVisits();
    } catch (err) {
      setMessage($('#record-message'), err.message);
    } finally {
      buttons.forEach((b) => { b.disabled = false; });
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && drawer.open && !recordForm.classList.contains('hidden')) {
      e.preventDefault();
      recordForm.requestSubmit(recordForm.querySelector('[data-complete="false"]'));
    }
  });

  // ---------- print ----------
  $('#print-record').addEventListener('click', () => {
    const p = state.patient;
    const v = state.patientVisits.find((x) => x.id === state.currentVisitId);
    if (!p || !v) return;
    const r = Object.fromEntries(new FormData(recordForm));
    const row = (label, value) => (value ? `<h4>${label}</h4><p>${esc(value).replace(/\n/g, '<br>')}</p>` : '');
    $('#print-area').innerHTML = `
      <header><h2>${esc(window.CLINIC_NAME || 'Phòng khám')}</h2><p>PHIẾU KẾT QUẢ KHÁM BỆNH</p></header>
      <table>
        <tr><th>Họ và tên</th><td>${esc(p.full_name)}</td><th>Giới tính</th><td>${esc(p.gender)}</td></tr>
        <tr><th>Ngày sinh</th><td>${fmtDate(p.date_of_birth)} (${age(p.date_of_birth)})</td><th>Điện thoại</th><td>${esc(p.phone)}</td></tr>
        <tr><th>Địa chỉ</th><td colspan="3">${esc(p.address)}</td></tr>
        <tr><th>Ngày khám</th><td>${fmtDateTime(v.checkin_time)}</td><th>Số thứ tự</th><td>${esc(v.queue_number)}</td></tr>
      </table>
      ${row('Lý do khám', v.reason)}
      ${row('Triệu chứng', r.symptoms)}
      ${row('Chẩn đoán', r.diagnosis)}
      ${row('Hướng điều trị', r.treatment)}
      ${row('Thuốc / đơn thuốc', r.medication)}
      ${row('Lưu ý', r.notes)}
      ${r.followup_date ? `<h4>Hẹn tái khám</h4><p>${fmtDate(r.followup_date)}</p>` : ''}
      <div class="sign"><p>Ngày ${fmtDate(today())}</p><p><strong>Người khám</strong></p><p class="sign-space"></p><p>${esc(state.staff)}</p></div>`;
    window.print();
  });

  // ---------- lifecycle ----------
  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  setInterval(() => {
    if (state.token && !document.hidden && !$('#view-visits').classList.contains('hidden')) loadVisits();
  }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.token) loadVisits();
  });

  restoreSession();
})();
