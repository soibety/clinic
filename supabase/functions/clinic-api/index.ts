import { createClient } from 'npm:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const PIN = Deno.env.get('CLINIC_PIN') || '';
const SECRET = Deno.env.get('SESSION_SECRET') || '';
// Comma-separated list, e.g. "https://user.github.io,http://localhost:8000"
const ALLOWED_ORIGINS = (Deno.env.get('ALLOWED_ORIGIN') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const TZ = 'Asia/Ho_Chi_Minh';
const SESSION_MS = 4 * 3600_000;
const PIN_MAX_FAILURES = 5;
const PIN_WINDOW_MIN = 15;
const REGISTER_MAX = 30;
const REGISTER_WINDOW_MIN = 10;
const DAY_LIST_LIMIT = 500;
const SEARCH_LIMIT = 100;
const GENDERS = ['Nam', 'Nữ', 'Khác'];
const RECORD_FIELDS = ['symptoms', 'diagnosis', 'treatment', 'medication', 'notes'];
const MANUAL_STATUSES = ['waiting', 'in_progress', 'cancelled', 'no_show'];

const enc = new TextEncoder();
const dec = new TextDecoder();

type Body = Record<string, unknown>;
type Ctx = { body: Body; ip: string; staff: string };

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ---------- helpers ----------
function cors(origin: string) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization,content-type',
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Vary': 'Origin',
  };
}

function respond(body: unknown, status: number, origin: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function b64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function fromB64(s: string) {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

async function sign(payload: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload))));
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function issueToken(name: string) {
  const exp = Date.now() + SESSION_MS;
  const payload = b64(enc.encode(JSON.stringify({ exp, name })));
  return { token: `${payload}.${await sign(payload)}`, expires_at: exp };
}

async function readToken(token: string): Promise<{ name: string } | null> {
  const [payload, sig, ...rest] = token.split('.');
  if (rest.length || !payload || !sig) return null;
  if (!safeEqual(await sign(payload), sig)) return null;
  try {
    const data = JSON.parse(dec.decode(fromB64(payload)));
    return data.exp > Date.now() ? { name: String(data.name || '') } : null;
  } catch {
    return null;
  }
}

function clean(s: unknown, max = 250) {
  return typeof s === 'string' ? s.normalize('NFC').trim().slice(0, max) : '';
}

function foldAccents(s: string) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
}

function isUuid(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

function isDate(s: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function localDay(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function checked<T>(result: { data: T; error: unknown }): T {
  if (result.error) {
    console.error('db error', result.error);
    throw new HttpError(500, 'Lỗi lưu trữ dữ liệu');
  }
  return result.data;
}

function clientIp(req: Request) {
  return (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
}

async function recentEvents(bucket: string, minutes: number) {
  const since = new Date(Date.now() - minutes * 60_000).toISOString();
  const { count, error } = await db.from('rate_events').select('id', { count: 'exact', head: true })
    .eq('bucket', bucket).gte('created_at', since);
  if (error) throw new HttpError(500, 'Lỗi lưu trữ dữ liệu');
  return count ?? 0;
}

async function addEvent(bucket: string) {
  checked(await db.from('rate_events').insert({ bucket }));
  if (Math.random() < 0.05) {
    await db.from('rate_events').delete().lt('created_at', new Date(Date.now() - 86_400_000).toISOString());
  }
}

function validatePatient(p: Body) {
  const full_name = clean(p.full_name, 120).replace(/\s+/g, ' ');
  const phone = clean(p.phone, 20).replace(/[\s.-]/g, '');
  const date_of_birth = clean(p.date_of_birth, 10);
  const gender = clean(p.gender, 10);
  const address = clean(p.address, 250);
  if (full_name.length < 2) throw new HttpError(400, 'Họ và tên cần ít nhất 2 ký tự');
  if (!/^\+?\d{9,15}$/.test(phone)) throw new HttpError(400, 'Số điện thoại không hợp lệ (9–15 chữ số)');
  if (!isDate(date_of_birth) || date_of_birth < '1900-01-01' || date_of_birth > localDay()) {
    throw new HttpError(400, 'Ngày sinh không hợp lệ');
  }
  if (!GENDERS.includes(gender)) throw new HttpError(400, 'Vui lòng chọn giới tính');
  return { full_name, phone, date_of_birth, gender, address };
}

// ---------- public actions ----------
async function unlock({ body, ip }: Ctx) {
  const bucket = 'pin:' + ip;
  if ((await recentEvents(bucket, PIN_WINDOW_MIN)) >= PIN_MAX_FAILURES) {
    throw new HttpError(429, `Nhập sai PIN quá nhiều lần. Vui lòng thử lại sau ${PIN_WINDOW_MIN} phút.`);
  }
  const name = clean(body.name, 60).replace(/\s+/g, ' ');
  if (name.length < 2) throw new HttpError(400, 'Vui lòng nhập tên người sử dụng');
  // Compare HMACs so the comparison is constant-length regardless of input.
  const given = await sign('pin:' + clean(body.pin, 128));
  if (!safeEqual(given, await sign('pin:' + PIN))) {
    await addEvent(bucket);
    throw new HttpError(401, 'Mã PIN không đúng');
  }
  await db.from('rate_events').delete().eq('bucket', bucket);
  return { ...(await issueToken(name)), name };
}

async function register({ body, ip }: Ctx) {
  const bucket = 'register:' + ip;
  if ((await recentEvents(bucket, REGISTER_WINDOW_MIN)) >= REGISTER_MAX) {
    throw new HttpError(429, 'Có quá nhiều lượt đăng ký từ thiết bị này. Vui lòng liên hệ lễ tân.');
  }
  const raw = (body.patient || {}) as Body;
  const p = validatePatient(raw);
  const reason = clean(raw.reason, 1000);
  await addEvent(bucket);
  const result = checked(await db.rpc('register_patient', {
    p_full_name: p.full_name, p_phone: p.phone, p_dob: p.date_of_birth,
    p_gender: p.gender, p_address: p.address, p_reason: reason,
  })) as { conflict?: boolean; queue_number?: number; already_waiting?: boolean };
  if (result.conflict) {
    throw new HttpError(409, 'Thông tin có thể trùng với hồ sơ khác. Vui lòng đến quầy lễ tân để được xác minh.');
  }
  return { ok: true, queue_number: result.queue_number, already_waiting: !!result.already_waiting, full_name: p.full_name };
}

// ---------- staff actions ----------
const VISIT_FIELDS = 'id,patient_id,checkin_time,visit_day,queue_number,status,reason,started_at,completed_at';

async function list({ body }: Ctx) {
  const search = foldAccents(clean(body.search, 120)).replace(/[%_,()"'\\*:.]/g, '').replace(/\s+/g, ' ').trim();
  let q = db.from('visits').select(`${VISIT_FIELDS},patients!inner(full_name,phone,date_of_birth,gender)`);
  if (search) {
    const digits = search.replace(/\D/g, '');
    const filters = [`search_name.ilike."%${search}%"`];
    if (digits.length >= 3) filters.push(`phone.ilike."%${digits}%"`);
    q = q.or(filters.join(','), { referencedTable: 'patients' })
      .order('checkin_time', { ascending: false }).limit(SEARCH_LIMIT + 1);
  } else {
    const day = clean(body.day, 10);
    q = q.eq('visit_day', isDate(day) ? day : localDay()).order('queue_number').limit(DAY_LIST_LIMIT + 1);
  }
  const rows = checked(await q) as unknown[];
  const limit = search ? SEARCH_LIMIT : DAY_LIST_LIMIT;
  return { visits: rows.slice(0, limit), truncated: rows.length > limit, mode: search ? 'search' : 'day' };
}

async function patient({ body }: Ctx) {
  if (!isUuid(body.patient_id)) throw new HttpError(400, 'ID không hợp lệ');
  const p = checked(await db.from('patients').select('id,full_name,phone,date_of_birth,gender,address,created_at')
    .eq('id', body.patient_id).maybeSingle());
  if (!p) throw new HttpError(404, 'Không tìm thấy bệnh nhân');
  const visits = checked(await db.from('visits').select(`${VISIT_FIELDS},medical_records(*)`)
    .eq('patient_id', body.patient_id).order('checkin_time', { ascending: false }).limit(100));
  return { patient: p, visits };
}

async function updatePatient({ body }: Ctx) {
  if (!isUuid(body.patient_id)) throw new HttpError(400, 'ID không hợp lệ');
  const p = validatePatient((body.patient || {}) as Body);
  const row = checked(await db.from('patients').update(p).eq('id', body.patient_id).select('id').maybeSingle());
  if (!row) throw new HttpError(404, 'Không tìm thấy bệnh nhân');
  return { ok: true };
}

async function newVisit({ body }: Ctx) {
  if (!isUuid(body.patient_id)) throw new HttpError(400, 'ID không hợp lệ');
  const exists = checked(await db.from('patients').select('id').eq('id', body.patient_id).maybeSingle());
  if (!exists) throw new HttpError(404, 'Không tìm thấy bệnh nhân');
  const result = checked(await db.rpc('create_visit', { p_patient_id: body.patient_id, p_reason: clean(body.reason, 1000) }));
  return { ok: true, ...(result as object) };
}

async function setStatus({ body }: Ctx) {
  if (!isUuid(body.visit_id)) throw new HttpError(400, 'ID không hợp lệ');
  const status = clean(body.status, 20);
  if (!MANUAL_STATUSES.includes(status)) throw new HttpError(400, 'Trạng thái không hợp lệ');
  const patch: Body = { status, completed_at: null };
  if (status === 'in_progress') patch.started_at = new Date().toISOString();
  if (status === 'waiting') patch.started_at = null;
  const row = checked(await db.from('visits').update(patch).eq('id', body.visit_id).select('id').maybeSingle());
  if (!row) throw new HttpError(404, 'Không tìm thấy lượt khám');
  return { ok: true, status };
}

async function saveRecord({ body, staff }: Ctx) {
  if (!isUuid(body.visit_id)) throw new HttpError(400, 'ID không hợp lệ');
  const r = (body.record || {}) as Body;
  const record: Record<string, string> = Object.fromEntries(RECORD_FIELDS.map((k) => [k, clean(r[k], 4000)]));
  const followup = clean(r.followup_date, 10);
  if (followup && !isDate(followup)) throw new HttpError(400, 'Ngày tái khám không hợp lệ');
  record.followup_date = followup;
  const { data, error } = await db.rpc('save_medical_record', {
    p_visit_id: body.visit_id, p_record: record, p_complete: body.complete === true, p_changed_by: staff,
  });
  if (error) {
    if (String(error.message).includes('visit_not_found')) throw new HttpError(404, 'Không tìm thấy lượt khám');
    console.error('save_medical_record', error);
    throw new HttpError(500, 'Lỗi lưu trữ dữ liệu');
  }
  return { ok: true, ...(data as object) };
}

async function followups({ body }: Ctx) {
  const from = isDate(clean(body.from, 10)) ? clean(body.from, 10) : localDay();
  const to = isDate(clean(body.to, 10)) ? clean(body.to, 10) : localDay(7);
  const rows = checked(await db.from('medical_records')
    .select('visit_id,followup_date,diagnosis,visits!inner(patient_id,checkin_time,patients!inner(full_name,phone))')
    .gte('followup_date', from).lte('followup_date', to).order('followup_date').limit(300));
  return { followups: rows, from, to };
}

const PUBLIC_ACTIONS: Record<string, (ctx: Ctx) => Promise<unknown>> = { unlock, register };
const STAFF_ACTIONS: Record<string, (ctx: Ctx) => Promise<unknown>> = {
  list, patient, update_patient: updatePatient, new_visit: newVisit,
  set_status: setStatus, save_record: saveRecord, followups,
};

Deno.serve(async (req) => {
  const origin = req.headers.get('origin') || '';
  if (!ALLOWED_ORIGINS.includes(origin)) {
    return respond({ error: 'Nguồn truy cập không được phép' }, 403, ALLOWED_ORIGINS[0] || 'null');
  }
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== 'POST') return respond({ error: 'Method not allowed' }, 405, origin);
  if (PIN.length < 6 || SECRET.length < 32) return respond({ error: 'Server chưa cấu hình an toàn' }, 503, origin);

  try {
    const body = (await req.json().catch(() => ({}))) as Body;
    const action = clean(body.action, 30);
    const ctx: Ctx = { body, ip: clientIp(req), staff: '' };

    if (Object.hasOwn(PUBLIC_ACTIONS, action)) return respond(await PUBLIC_ACTIONS[action](ctx), 200, origin);

    if (!Object.hasOwn(STAFF_ACTIONS, action)) return respond({ error: 'Thao tác không hỗ trợ' }, 400, origin);
    const bearer = req.headers.get('authorization') || '';
    const session = bearer.startsWith('Bearer ') ? await readToken(bearer.slice(7)) : null;
    if (!session) return respond({ error: 'Phiên hết hạn. Vui lòng nhập lại PIN.' }, 401, origin);
    ctx.staff = session.name;
    return respond(await STAFF_ACTIONS[action](ctx), 200, origin);
  } catch (e) {
    if (e instanceof HttpError) return respond({ error: e.message }, e.status, origin);
    console.error('clinic-api error', e instanceof Error ? e.message : 'unknown');
    return respond({ error: 'Không thể xử lý yêu cầu' }, 500, origin);
  }
});
