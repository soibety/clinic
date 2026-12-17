'use strict';
// Shared helpers for register.html and manage.html.
(function () {
  const TZ = 'Asia/Ho_Chi_Minh';
  const REQUEST_TIMEOUT_MS = 20000;

  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const dateTimeFmt = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short', timeZone: TZ });
  const timeFmt = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

  const fmtDateTime = (s) => (s ? dateTimeFmt.format(new Date(s)) : '');
  const fmtTime = (s) => (s ? timeFmt.format(new Date(s)) : '');
  /** 'YYYY-MM-DD' -> 'DD/MM/YYYY' without timezone shifts. */
  const fmtDate = (s) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10).split('-').reverse().join('/') : '');

  function today(offsetDays = 0) {
    return dayFmt.format(new Date(Date.now() + offsetDays * 86400000));
  }

  function age(dob) {
    if (!dob) return '';
    const [y, m, d] = dob.split('-').map(Number);
    const [ty, tm, td] = today().split('-').map(Number);
    let years = ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
    if (years >= 1) return years + ' tuổi';
    const months = (ty - y) * 12 + (tm - m) - (td < d ? 1 : 0);
    return Math.max(months, 0) + ' tháng tuổi';
  }

  function minutesSince(s) {
    return s ? Math.max(0, Math.floor((Date.now() - new Date(s).getTime()) / 60000)) : 0;
  }

  function setMessage(el, text, type = 'error') {
    el.textContent = text;
    el.className = 'message ' + (text ? type : '');
  }

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  async function api(action, data = {}, token = '') {
    const url = window.CLINIC_API_URL;
    if (!url || url.includes('REPLACE_')) throw new ApiError('Chưa cấu hình API trong site/config.js', 0);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ action, ...data }),
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new ApiError(err.name === 'AbortError'
        ? 'Máy chủ phản hồi quá lâu. Vui lòng thử lại.'
        : 'Không thể kết nối máy chủ. Kiểm tra kết nối mạng.', 0);
    } finally {
      clearTimeout(timer);
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(json.error || 'Không thể xử lý yêu cầu', res.status);
    return json;
  }

  function applyClinicName() {
    const name = window.CLINIC_NAME;
    if (!name) return;
    $$('[data-clinic-name]').forEach((el) => { el.textContent = name; });
    document.title = document.title.replace('Phòng khám', name);
  }

  document.addEventListener('DOMContentLoaded', applyClinicName);

  window.Clinic = { $, $$, esc, fmtDateTime, fmtTime, fmtDate, today, age, minutesSince, setMessage, api, ApiError };
})();
