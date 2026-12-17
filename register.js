'use strict';
(function () {
  const { $, $$, api, setMessage, today } = window.Clinic;

  // register.html?kiosk=1 -> shared tablet at reception: auto-reset after success.
  const KIOSK = new URLSearchParams(location.search).get('kiosk') === '1';
  const KIOSK_RESET_SECONDS = 20;

  const form = $('#register-form');
  const formPanel = $('#form-panel');
  const ticket = $('#ticket');
  const msg = $('#register-message');
  let countdownTimer = null;

  form.elements.date_of_birth.max = today();

  const validators = {
    full_name: (v) => (v.trim().replace(/\s+/g, ' ').length >= 2 ? '' : 'Vui lòng nhập họ và tên (ít nhất 2 ký tự).'),
    date_of_birth: (v) => {
      if (!v) return 'Vui lòng chọn ngày sinh.';
      if (v < '1900-01-01' || v > today()) return 'Ngày sinh không hợp lệ.';
      return '';
    },
    phone: (v) => (/^\+?\d{9,15}$/.test(v.replace(/[\s.-]/g, '')) ? '' : 'Số điện thoại cần 9–15 chữ số.'),
    gender: (v) => (v ? '' : 'Vui lòng chọn giới tính.'),
  };

  function showFieldError(name, text) {
    const input = form.elements[name];
    const slot = $(`[data-error-for="${name}"]`, form);
    if (slot) slot.textContent = text;
    if (input) input.setAttribute('aria-invalid', text ? 'true' : 'false');
  }

  function validate() {
    let first = null;
    for (const [name, check] of Object.entries(validators)) {
      const error = check(form.elements[name].value);
      showFieldError(name, error);
      if (error && !first) first = form.elements[name];
    }
    const consentError = form.elements.consent.checked ? '' : 'Vui lòng xác nhận đồng ý để tiếp tục.';
    showFieldError('consent', consentError);
    if (consentError && !first) first = form.elements.consent;
    if (first) first.focus();
    return !first;
  }

  form.addEventListener('input', (e) => {
    const name = e.target.name;
    if (validators[name] && e.target.getAttribute('aria-invalid') === 'true') {
      showFieldError(name, validators[name](e.target.value));
    }
    if (name === 'consent' && e.target.checked) showFieldError('consent', '');
  });

  function showTicket(result) {
    $('#ticket-number').textContent = result.queue_number ?? '--';
    $('#ticket-name').textContent = result.full_name || '';
    $('#ticket-eyebrow').textContent = result.already_waiting ? 'BẠN ĐÃ ĐĂNG KÝ HÔM NAY' : 'ĐĂNG KÝ THÀNH CÔNG';
    $('#ticket-note').textContent = result.already_waiting
      ? 'Bạn đã có lượt khám đang chờ trong hôm nay, không cần đăng ký lại. Vui lòng chờ nhân viên gọi số.'
      : 'Vui lòng chờ nhân viên gọi số. Bạn có thể chụp màn hình để ghi nhớ số thứ tự.';
    formPanel.classList.add('hidden');
    ticket.classList.remove('hidden');
    ticket.focus();
    window.scrollTo({ top: 0 });
    if (KIOSK) startCountdown();
  }

  function startCountdown() {
    let left = KIOSK_RESET_SECONDS;
    const label = $('#ticket-countdown');
    const tick = () => {
      label.textContent = `Màn hình sẽ quay lại trang đăng ký sau ${left} giây.`;
      if (left-- <= 0) resetForm();
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
  }

  function resetForm() {
    clearInterval(countdownTimer);
    countdownTimer = null;
    $('#ticket-countdown').textContent = '';
    form.reset();
    $$('[data-error-for]', form).forEach((el) => { el.textContent = ''; });
    $$('[aria-invalid]', form).forEach((el) => el.removeAttribute('aria-invalid'));
    setMessage(msg, '');
    ticket.classList.add('hidden');
    formPanel.classList.remove('hidden');
    form.elements.full_name.focus();
  }

  $('#register-another').addEventListener('click', resetForm);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setMessage(msg, '');
    if (!validate()) return;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    setMessage(msg, 'Đang gửi thông tin...', 'info');
    try {
      const patient = Object.fromEntries(new FormData(form));
      delete patient.consent;
      const result = await api('register', { patient });
      setMessage(msg, '');
      showTicket(result);
    } catch (err) {
      setMessage(msg, err.message);
    } finally {
      button.disabled = false;
    }
  });
})();
