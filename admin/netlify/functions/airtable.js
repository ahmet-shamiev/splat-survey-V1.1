// Netlify function: Airtable proxy for the Splat admin console.
// Keeps the PAT server-side. Env vars required:
//   AIRTABLE_TOKEN            personal access token (data.records:read + write)
//   AIRTABLE_BASE_ID          defaults to appJQfkR5k7lLG0hY
//   AIRTABLE_EVENTS_TABLE     defaults to "Events"
//   AIRTABLE_STAFF_TABLE      defaults to "Staff"
//   AIRTABLE_ASSIGN_TABLE     defaults to "Assignments"

const BASE = process.env.AIRTABLE_BASE_ID || 'appJQfkR5k7lLG0hY';
const TOKEN = process.env.AIRTABLE_TOKEN;
const T_EVENTS = process.env.AIRTABLE_EVENTS_TABLE || 'Events';
const T_STAFF = process.env.AIRTABLE_STAFF_TABLE || 'Staff';
const T_ASSIGN = process.env.AIRTABLE_ASSIGN_TABLE || 'Assignments';

const api = (table, qs) =>
  'https://api.airtable.com/v0/' + BASE + '/' + encodeURIComponent(table) + (qs ? '?' + qs : '');

async function at(url, init) {
  const send = () => fetch(url, {
    ...init,
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', ...(init && init.headers) }
  });
  // Airtable sometimes answers 429 or 5xx for a moment: wait and try twice more before giving up.
  let res = await send();
  for (let i = 0; i < 2 && (res.status === 429 || res.status >= 500); i++) {
    await new Promise(r => setTimeout(r, 700 * (i + 1)));
    res = await send();
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error((body.error && (body.error.message || body.error.type)) || res.statusText);
    e.status = res.status;
    e.detail = body;
    throw e;
  }
  return body;
}

async function listAll(table, qs) {
  const out = [];
  let offset;
  do {
    const q = qs + (offset ? '&offset=' + encodeURIComponent(offset) : '');
    const page = await at(api(table, q));
    out.push(...page.records);
    offset = page.offset;
  } while (offset);
  return out;
}

const f = (rec, name) => {
  const v = rec.fields[name];
  return flat(v);
};

// Airtable returns plain strings for most fields, but AI / rich-text fields come
// back as objects ({ state, value, isStale }) and lookups as arrays of either.
function flat(v) {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(flat).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    if (typeof v.value === 'string') return v.value;
    if (typeof v.text === 'string') return v.text;
    if (typeof v.name === 'string') return v.name;
    if (typeof v.url === 'string') return v.url;
    return '';
  }
  return String(v);
}

// "M/DD/YYYY (from Date)" is a lookup — may arrive as an array or a US-format string.
function isoDate(rec) {
  let v = rec.fields['M/DD/YYYY (from Date)'];
  if (Array.isArray(v)) v = v[0];
  if (!v) return '';
  const s = String(v).trim();
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return us[3] + '-' + us[1].padStart(2, '0') + '-' + us[2].padStart(2, '0');
  const iso = s.match(/^\d{4}-\d{2}-\d{2}/);
  return iso ? iso[0] : '';
}

// Events field shown in the event brief box, sent in the invite, and saved back on edit.
// Read and write use the same field. AIRTABLE_BRIEF_FIELD in Netlify overrides it.
const BRIEF_FIELD = process.env.AIRTABLE_BRIEF_FIELD || 'Summarized Text';
// Google Calendar sync (filled by Zapier): the Google event's ID, and the error when a sync step fails.
const GOOGLE_ID_FIELD = process.env.AIRTABLE_GOOGLE_ID_FIELD || 'Google Event ID';
const SYNC_ERROR_FIELD = process.env.AIRTABLE_SYNC_ERROR_FIELD || 'Google Sync Error';
// "Banner" checkbox on Events: an all-day event in Google Calendar, no start or end time needed.
const BANNER_FIELD = process.env.AIRTABLE_BANNER_FIELD || 'Banner';
// Title of a Banner (all-day) event in Google Calendar: "<name>, all day on <date>". Only <name> is typed by the Admin.
const BANNER_TITLE_FIELD = process.env.AIRTABLE_BANNER_TITLE_FIELD || 'Banner Title';
const BANNER_SUFFIX = ', all day on ';
const bannerDate = iso => iso.slice(5, 7) + '-' + iso.slice(8, 10) + '-' + iso.slice(0, 4); // MM-DD-YYYY
// Which calendar each booked service goes to (names of records in the Calendar Types table).
// Residencies -> After School; Pop-Up and Slime Party -> SDW; Slime Kit and anything else -> none.
const CAL_AFTER_SCHOOL = process.env.CALENDAR_AFTER_SCHOOL || 'After School Calendar';
const CAL_SDW = process.env.CALENDAR_SDW || 'SDW Calendar';
const calendarForService = svc => {
  const k = String(svc || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (k.startsWith('residency')) return CAL_AFTER_SCHOOL;
  if (k === 'pop-up' || k === 'slime party') return CAL_SDW;
  return '';
};
// The record id of a calendar in the Calendar Types table (the table Events."Calendar Type" links to).
// Matched by exact name, else by its key word (SDW, After School), so no new record is ever created.
async function calendarTypeId(name) {
  if (!name) return '';
  const meta = await baseMeta();
  const ev = findTable(meta, T_EVENTS);
  const fl = ev && ev.fields.find(x => x.name === 'Calendar Type');
  if (!fl || fl.type !== 'multipleRecordLinks') return '';
  const t = meta.tables.find(x => x.id === fl.options.linkedTableId);
  if (!t) return '';
  const prim = (t.fields.find(x => x.id === t.primaryFieldId) || {}).name;
  if (!calendarTypeId.cache || calendarTypeId.cache.at < Date.now() - 60000)
    calendarTypeId.cache = { at: Date.now(), recs: await listAll(t.id, 'pageSize=100') };
  const recs = calendarTypeId.cache.recs, nm = r => String(r.fields[prim] || '').trim().toLowerCase();
  const want = name.trim().toLowerCase(), word = /after\s*-?\s*school/i.test(name) ? /after\s*-?\s*school/i : /\bsdw\b/i.test(name) ? /\bsdw\b/i : null;
  const hit = recs.find(r => nm(r) === want) || (word && recs.find(r => word.test(nm(r))));
  if (!hit) console.warn('[calendar type] no record in ' + t.name + ' for "' + name + '"');
  return hit ? hit.id : '';
}

// Every Category is shown for now (Task and empty included).
// To limit it again, set SHOW_ALL_CATEGORIES to false: then only ALLOWED_CATEGORIES show.
const SHOW_ALL_CATEGORIES = true;
const ALLOWED_CATEGORIES = ['event', 'residencies', 'one-day events (pop-ups)'];
function categoryAllowed(r) {
  if (SHOW_ALL_CATEGORIES) return true;
  const v = r.fields && r.fields['Category'];
  const list = (Array.isArray(v) ? v : [v]).map(x => String((x && x.name) || x || '').trim().toLowerCase());
  return list.some(c => ALLOWED_CATEGORIES.includes(c));
}

async function getEvents() {
  // Status = Active and date after yesterday. Date filtering happens below so the
  // formula stays valid whatever type the lookup field returns.
  const qs = 'filterByFormula=' + encodeURIComponent('{Status}="Active"') + '&pageSize=100';
  // Second read in string format, only for "Calendar Type", so a linked record or a
  // select both come back as the calendar's name. If the field is missing, types stay ''.
  const [recs, calRecs, timeRecs] = await Promise.all([
    listAll(T_EVENTS, qs),
    listAll(T_EVENTS, qs + '&cellFormat=string&timeZone=America%2FNew_York&userLocale=en-us&fields%5B%5D=' + encodeURIComponent('Calendar Type'))
      .catch(err => { console.error('[events calendar type]', err.message); return []; }),
    // Third read, only for the start / end time, as New York wall time ("1/7/2027 3:00pm" or "3:00pm").
    listAll(T_EVENTS, qs + STR + '&fields%5B%5D=' + encodeURIComponent(EVENT_START) + '&fields%5B%5D=' + encodeURIComponent(EVENT_END))
      .catch(err => { console.error('[events times]', err.message); return []; })
  ]);
  const timeOf = new Map(timeRecs.map(r => [r.id, { start: hhmm(r.fields[EVENT_START]), end: hhmm(r.fields[EVENT_END]) }]));
  const calOf = new Map(calRecs.map(r => [r.id, String(r.fields['Calendar Type'] || '').split(',')[0].trim()]));
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 1);
  cutoff.setHours(0, 0, 0, 0);

  return recs
    .filter(categoryAllowed)
    .map(r => ({
      id: r.id,
      created: r.createdTime,
      title: f(r, 'Junction Record') || '—',
      date: isoDate(r),
      address: f(r, 'School Address (f)') || '',
      subway: f(r, 'Nearest Subway (f)') || '',
      status: f(r, 'Status') || '',
      brief: f(r, BRIEF_FIELD) || '',
      guideUrl: String(f(r, 'Glance') || '').trim(),
      type: '',
      calendarType: calOf.get(r.id) || '',
      googleId: String(f(r, GOOGLE_ID_FIELD) || '').trim(),
      syncError: String(f(r, SYNC_ERROR_FIELD) || '').trim(),
      banner: !!f(r, BANNER_FIELD),
      start: (timeOf.get(r.id) || {}).start || '',
      end: (timeOf.get(r.id) || {}).end || '',
      slots: Number(f(r, 'Available Slots')) || 0,
      limit: Number(f(r, 'Event Users Limit')) || 0,
      signed: Number(f(r, 'SIGNED')) || 0,
      // Signed-up users; the slots pill compares it with "Event Users Limit".
      usersCount: Number(f(r, 'Track Users Count')) || 0,
      // Emails of people who signed up (lookup from the Events Survey table).
      signedEmails: [...new Set([].concat(r.fields['Email (from Events Survey)'] || [])
        .map(v => flat(v).trim()).filter(Boolean))],
      // Events made from a Task get their days on the Tasks page, so Edit event hides "+ Add dates".
      fromTask: [].concat(r.fields[EVENT_TASK_LINK] || []).length > 0,
      // Linked Date records (ids) and their dates, in the same order.
      dateIds: [].concat(r.fields[EVENT_DATE_LINK] || []).filter(x => typeof x === 'string'),
      dates: [].concat(r.fields['M/DD/YYYY (from Date)'] || []).map(toISO)
    }))
    // An event with several dates is listed under its next upcoming one.
    .map(e => {
      const next = e.dates.filter(Boolean).sort().find(d => new Date(d + 'T12:00:00') >= cutoff);
      return next ? { ...e, date: next } : e;
    })
    // Events with no date yet are kept (they show under "No date yet"); dated ones from yesterday on.
    .filter(e => !e.date || new Date(e.date + 'T12:00:00') >= cutoff)
    // Dated events soonest first; events with no date (TBD) after them, newest created first.
    .sort((a, b) => {
      if (a.date && b.date) return a.date.localeCompare(b.date);
      if (a.date || b.date) return a.date ? -1 : 1;
      return String(b.created || '').localeCompare(String(a.created || ''));
    });
}

async function getStaff() {
  const recs = await listAll(T_STAFF, 'pageSize=100');
  return recs
    .map(r => ({
      id: r.id,
      name: [f(r, 'First Name'), f(r, 'Last Name')].filter(Boolean).join(' ').trim(),
      email: (f(r, 'Email') || '').trim(),
      phone: f(r, 'Phone') || '',
      role: f(r, 'Position') || '',
      status: f(r, 'Status') || '',
      rate: Number(f(r, 'Hourly Rate')) || 0
    }))
    .filter(s => s.email)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---- New staff members ----
const T_STAFF_MEMBERS = process.env.AIRTABLE_STAFF_MEMBERS_TABLE || 'tblI6wCqOI5iG9F0K';

// Position choices read live from the field's schema (token needs schema.bases:read).
// Falls back to the values already used on staff records.
async function getStaffPositions() {
  try {
    const meta = await at('https://api.airtable.com/v0/meta/bases/' + BASE + '/tables');
    const t = (meta.tables || []).find(x => x.id === T_STAFF_MEMBERS || x.name === T_STAFF_MEMBERS);
    const fld = t && t.fields.find(x => x.name === 'Position');
    const choices = fld && fld.options && fld.options.choices;
    if (choices && choices.length) return { positions: choices.map(c => c.name), source: 'schema' };
  } catch (e) { /* fall through */ }
  const recs = await listAll(T_STAFF_MEMBERS, 'pageSize=100&fields%5B%5D=Position');
  const set = new Set();
  recs.forEach(r => [].concat(r.fields['Position'] || []).forEach(v => v && set.add(String(v.name || v))));
  return { positions: [...set].sort(), source: 'records' };
}

async function createStaffMember(p) {
  const first = String(p.firstName || '').trim(), last = String(p.lastName || '').trim();
  const email = String(p.email || '').trim().toLowerCase();
  if (!first || !last || !email) throw Object.assign(new Error('First name, last name and email are required'), { status: 400 });
  if (await staffIdByEmail(email)) throw Object.assign(new Error('A staff member with this email already exists'), { status: 409 });
  const fields = { 'First Name': first, 'Last Name': last, 'Email': email };
  if (p.phone) fields['Phone'] = String(p.phone).trim();
  if (p.position) fields['Position'] = p.position;
  const res = await at(api(T_STAFF_MEMBERS), { method: 'POST', body: JSON.stringify({ fields }) });
  return { id: res.id, name: first + ' ' + last, email, phone: fields['Phone'] || '', role: p.position || '' };
}

// ---- Staff Members page (mirror of the Airtable table) ----
const STAFF_HIDDEN = new Set(['Hourly Rate', 'Assignments', 'Payroll', 'Status']);
const EDITABLE_TYPES = new Set(['singleLineText', 'email', 'phoneNumber', 'url', 'multilineText', 'richText',
  'number', 'currency', 'percent', 'singleSelect', 'multipleSelects', 'checkbox', 'date', 'rating']);

async function staffSchema() {
  try {
    const meta = await at('https://api.airtable.com/v0/meta/bases/' + BASE + '/tables');
    const t = (meta.tables || []).find(x => x.id === T_STAFF_MEMBERS || x.name === T_STAFF_MEMBERS);
    if (t) return t.fields.filter(x => !STAFF_HIDDEN.has(x.name)).map(x => ({
      name: x.name, type: x.type, editable: EDITABLE_TYPES.has(x.type),
      options: (x.options && x.options.choices) ? x.options.choices.map(c => c.name) : undefined
    }));
  } catch (e) { /* no schema scope */ }
  return null;
}

async function getStaffTable() {
  const qs = 'pageSize=100';
  const [schema, raw, str] = await Promise.all([
    staffSchema(),
    listAll(T_STAFF_MEMBERS, qs),
    listAll(T_STAFF_MEMBERS, qs + '&cellFormat=string&timeZone=America%2FNew_York&userLocale=en-us')
  ]);
  let fields = schema;
  if (!fields) {
    // Fallback: infer columns from the data; only plain text values are editable.
    const seen = new Map();
    raw.forEach(r => Object.entries(r.fields).forEach(([k, v]) => {
      if (STAFF_HIDDEN.has(k) || seen.has(k)) return;
      seen.set(k, { name: k, type: typeof v === 'string' ? 'singleLineText' : 'unknown', editable: typeof v === 'string' });
    }));
    fields = [...seen.values()];
  }
  const disp = new Map(str.map(r => [r.id, r.fields]));
  const records = raw.map(r => {
    const out = { id: r.id, raw: {}, display: {} };
    fields.forEach(fl => {
      out.raw[fl.name] = r.fields[fl.name] === undefined ? null : r.fields[fl.name];
      out.display[fl.name] = String((disp.get(r.id) || {})[fl.name] ?? '');
    });
    return out;
  });
  return { fields, records, schema: !!schema };
}

async function cleanStaffFields(input) {
  const schema = await staffSchema();
  const allowed = schema ? new Map(schema.filter(x => x.editable).map(x => [x.name, x])) : null;
  const out = {};
  Object.entries(input || {}).forEach(([k, v]) => {
    if (STAFF_HIDDEN.has(k)) return;
    if (allowed && !allowed.has(k)) return;
    out[k] = v === '' ? null : v;
  });
  return out;
}

async function saveStaffRecord(p) {
  const fields = await cleanStaffFields(p.fields);
  const email = fields['Email'] ? String(fields['Email']).trim().toLowerCase() : '';
  if (email) {
    fields['Email'] = email;
    const dupe = await staffIdByEmail(email);
    if (dupe && dupe !== p.id) throw Object.assign(new Error('Another staff member already uses this email'), { status: 409 });
  }
  if (p.id) {
    const res = await at(api(T_STAFF_MEMBERS) + '/' + p.id, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
    return { id: res.id };
  }
  if (!fields['First Name'] || !fields['Last Name'] || !email)
    throw Object.assign(new Error('First Name, Last Name and Email are required'), { status: 400 });
  const res = await at(api(T_STAFF_MEMBERS), { method: 'POST', body: JSON.stringify({ fields, typecast: true }) });
  return { id: res.id };
}

// Resolve a staff record id from an email address (spec: match staff by email).
async function staffIdByEmail(email) {
  const safe = String(email).replace(/'/g, "\\'");
  const qs = 'filterByFormula=' + encodeURIComponent(`LOWER({Email})='${safe.toLowerCase()}'`) + '&maxRecords=1';
  const page = await at(api(T_STAFF_MEMBERS, qs));
  return page.records[0] ? page.records[0].id : null;
}

// Status options for the "Edit event" pop-up, read from the Events "Status" field.
// Needs the token's schema.bases:read scope; otherwise falls back to values used on records.
async function getEventStatuses() {
  try {
    const meta = await at('https://api.airtable.com/v0/meta/bases/' + BASE + '/tables');
    const t = (meta.tables || []).find(x => x.id === T_EVENTS || x.name === T_EVENTS);
    const fld = t && t.fields.find(x => x.name === 'Status');
    const choices = fld && fld.options && fld.options.choices;
    if (choices && choices.length) return { statuses: choices.map(c => c.name), source: 'schema' };
  } catch (e) { /* fall through */ }
  const recs = await listAll(T_EVENTS, 'pageSize=100&fields%5B%5D=Status');
  const set = new Set(['Active', 'Inactive']);
  recs.forEach(r => { const v = flat(r.fields['Status']); if (v) set.add(v); });
  return { statuses: [...set], source: 'records' };
}

// ---- Dates for the "Edit event" pop-up ----
// Events."Date" links to a table of date records. Its table and primary field are found
// from the base schema (token needs schema.bases:read). Without that scope, set
// AIRTABLE_DATES_TABLE (table name or id) and AIRTABLE_DATES_FIELD (its date-like field).
const EVENT_DATE_LINK = process.env.AIRTABLE_EVENT_DATE_FIELD || 'Date';
function toISO(v) {
  const s = String(flat(v) || '').trim();
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) return us[3] + '-' + us[1].padStart(2, '0') + '-' + us[2].padStart(2, '0');
  const iso = s.match(/^\d{4}-\d{2}-\d{2}/);
  return iso ? iso[0] : '';
}
async function datesTable() {
  if (process.env.AIRTABLE_DATES_TABLE)
    return { table: process.env.AIRTABLE_DATES_TABLE, field: process.env.AIRTABLE_DATES_FIELD || 'Name' };
  const meta = await at('https://api.airtable.com/v0/meta/bases/' + BASE + '/tables');
  const ev = (meta.tables || []).find(x => x.id === T_EVENTS || x.name === T_EVENTS);
  const link = ev && ev.fields.find(x => x.name === EVENT_DATE_LINK);
  const linkedId = link && link.options && link.options.linkedTableId;
  const t = linkedId && meta.tables.find(x => x.id === linkedId);
  if (!t) throw Object.assign(new Error('Could not find the table linked by Events "' + EVENT_DATE_LINK + '". Set AIRTABLE_DATES_TABLE in Netlify.'), { status: 500 });
  const primary = t.fields.find(x => x.id === t.primaryFieldId);
  return { table: t.id, field: primary.name };
}
// Date records from today (New York time) on, oldest first: [{ id, iso }].
// The dates table holds several records for the same day; only the first one
// Airtable returns for each day is offered, since any of them means the same date.
async function getDateOptions() {
  const { table, field } = await datesTable();
  const recs = await listAll(table, 'pageSize=100&cellFormat=string&timeZone=America%2FNew_York&userLocale=en-us&fields%5B%5D=' + encodeURIComponent(field));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const byDay = new Map();
  recs.forEach(r => {
    const iso = toISO(r.fields[field]);
    if (iso && iso >= today && !byDay.has(iso)) byDay.set(iso, { id: r.id, iso });
  });
  const dates = [...byDay.values()].sort((a, b) => a.iso.localeCompare(b.iso));
  return { dates };
}

// Save Status, "Event Users Limit" and/or linked Dates from the "Edit event" pop-up.
// limit: a whole number, or null / 0 for no limit.
async function updateEventSettings(payload) {
  const { eventId, status, limit, dateIds, start, end, dateIso, banner } = payload;
  if (!eventId) throw Object.assign(new Error('eventId is required'), { status: 400 });
  const fields = {};
  if (status !== undefined) {
    if (!String(status).trim()) throw Object.assign(new Error('status cannot be empty'), { status: 400 });
    fields['Status'] = String(status);
  }
  if (limit !== undefined) {
    const n = limit === null || limit === '' ? 0 : Number(limit);
    if (!Number.isInteger(n) || n < 0) throw Object.assign(new Error('limit must be a whole number'), { status: 400 });
    fields['Event Users Limit'] = n || null;
  }
  if (dateIds !== undefined) {
    if (!Array.isArray(dateIds) || dateIds.some(id => !/^rec[A-Za-z0-9]{14}$/.test(String(id))))
      throw Object.assign(new Error('dateIds must be a list of record ids'), { status: 400 });
    if (dateIds.length > 1) throw Object.assign(new Error('An event can have one date only'), { status: 400 });
    fields[EVENT_DATE_LINK] = [...new Set(dateIds)];
  }
  // Start / end time ('15:00', or '' to clear). Date-time fields need the event's day, sent as dateIso.
  if (start !== undefined || end !== undefined) {
    const s = hhmm(start), e = hhmm(end);
    if ((s && !e) || (!s && e)) throw Object.assign(new Error('Set both the start and the end time, or neither'), { status: 400 });
    if (s && e <= s) throw Object.assign(new Error('End time must be after the start time'), { status: 400 });
    const shape = await taskShape();
    const needsDay = t => t === 'dateTime' || t === 'date';
    if (s && (needsDay(shape.startType) || needsDay(shape.endType)) && !/^\d{4}-\d{2}-\d{2}$/.test(String(dateIso || '')))
      throw Object.assign(new Error('Choose the date first, then the time'), { status: 400 });
    fields[EVENT_START] = s ? timeValue(shape.startType, dateIso, s) : null;
    fields[EVENT_END] = e ? timeValue(shape.endType, dateIso, e) : null;
  }
  if (banner !== undefined) {
    const evT = findTable(await baseMeta(), T_EVENTS);
    const bf = evT && evT.fields.find(x => x.name === BANNER_FIELD);
    if (!bf) throw Object.assign(new Error('Add a checkbox field "' + BANNER_FIELD + '" to the Events table first.'), { status: 400 });
    fields[BANNER_FIELD] = !!banner;
  }
  if (!Object.keys(fields).length) return { ok: true };
  try {
    const res = await at(api(T_EVENTS) + '/' + eventId, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
    return { ok: true, status: flat(res.fields['Status']), limit: Number(flat(res.fields['Event Users Limit'])) || 0 };
  } catch (e) {
    if (e.status === 422 && EVENT_START in fields)
      throw Object.assign(new Error('Airtable refused the time. Check that "' + EVENT_START + '" and "' + EVENT_END + '" are editable fields, not formulas. (' + e.message + ')'), { status: 422 });
    if (e.status === 422 && 'Event Users Limit' in fields)
      throw Object.assign(new Error('Airtable refused the change. If "Event Users Limit" is a formula or lookup field, it cannot be edited from the portal. (' + e.message + ')'), { status: 422 });
    throw e;
  }
}

// Set an event's "Calendar Type" (from the dashboard's "Not on a calendar yet" list).
// Works whether the field is a link to a Calendar Types table (names + typecast) or a single select.
async function updateEventCalendar(payload) {
  const { eventId, calendarType } = payload;
  if (!eventId || !calendarType) throw Object.assign(new Error('eventId and calendarType are required'), { status: 400 });
  const write = value => at(api(T_EVENTS) + '/' + eventId, {
    method: 'PATCH',
    body: JSON.stringify({ fields: { 'Calendar Type': value }, typecast: true })
  });
  try { await write([calendarType]); }
  catch (e) {
    if (e.status !== 422) throw e;
    await write(calendarType); // single select / text field
  }
  return { ok: true, calendarType };
}

// Write an edited brief back onto the Events record.
async function updateEventBrief(payload) {
  const { eventId, brief } = payload;
  if (!eventId) throw Object.assign(new Error('eventId is required'), { status: 400 });
  const field = BRIEF_FIELD;
  try {
    const res = await at(api(T_EVENTS) + '/' + eventId, {
      method: 'PATCH',
      body: JSON.stringify({ fields: { [field]: String(brief == null ? '' : brief) }, typecast: true })
    });
    return { ok: true, brief: flat(res.fields[field]) };
  } catch (e) {
    if (e.status === 422 || /computed|not writable|invalid.*field/i.test(e.message || ''))
      throw Object.assign(
        new Error(`"${field}" is generated by Airtable AI, so the API cannot write to it. Point AIRTABLE_BRIEF_FIELD at a plain long-text field to save edits.`),
        { status: 422 }
      );
    throw e;
  }
}

// Existing Assignments grouped by event id. Two reads: raw (record ids for Event /
// Staff links) and string-format (so the Calendar Type link comes back as its name).
async function getAssignments(eventIds) {
  const want = new Set(eventIds);
  if (!want.size) return {};
  // No field filter: optional fields (Calendar Event ID) may not exist yet in every base.
  const [raw, str] = await Promise.all([
    listAll(T_ASSIGN, 'pageSize=100'),
    listAll(T_ASSIGN, 'pageSize=100&cellFormat=string&timeZone=America%2FNew_York&userLocale=en-us')
  ]);
  const posName = new Map(str.map(r => [r.id, String(r.fields['Position'] || '').split(',')[0].trim()]));
  const calName = new Map(str.map(r => [r.id, String(r.fields['Calendar Type'] || '').split(',')[0].trim()]));
  const out = {};
  raw.forEach(r => {
    const evId = (r.fields['Event'] || [])[0];
    if (!want.has(evId)) return;
    (out[evId] = out[evId] || []).push({
      id: r.id,
      staffId: (r.fields['Staff Member'] || [])[0] || '',
      calendarType: calName.get(r.id) || '',
      position: posName.get(r.id) || '',
      from: flat(r.fields['Start Time']),
      till: flat(r.fields['End Time']),
      calEventId: flat(r.fields['Calendar Event ID']) || '',
      created: r.createdTime
    });
  });
  Object.values(out).forEach(list => list.sort((a, b) => a.created.localeCompare(b.created)));
  return out;
}

async function updateAssignments(updates) {
  // Only the keys present on each update are written.
  const records = updates.map(u => {
    const f = {};
    if (u.staffRecordId) f['Staff Member'] = [u.staffRecordId];
    if (u.opsType) f['Calendar Type'] = [opsTypeOf(u.opsType)];
    else if (u.calendarType) f['Calendar Type'] = [u.calendarType];
    if (u.position !== undefined) f['Position'] = u.position || null;
    if (u.from !== undefined) f['Start Time'] = u.from;
    if (u.till !== undefined) f['End Time'] = u.till;
    if (u.date) f[OFFICE_DATE] = u.date;
    if (u.description !== undefined) f[DESC_FIELD] = u.description;
    if (u.minutes != null) f['Duration'] = Math.round((u.minutes / 60) * 100) / 100;
    // Raised only when the hours actually change; an Airtable automation reacts and clears it.
    if (u.hoursChanged) f['Hours Changed'] = true;
    if ('calEventId' in u) f['Calendar Event ID'] = u.calEventId || '';
    return { id: u.id, fields: f };
  });
  const updated = [];
  for (let i = 0; i < records.length; i += 10) {
    const res = await at(api(T_ASSIGN), { method: 'PATCH', body: JSON.stringify({ records: records.slice(i, i + 10), typecast: true }) });
    updated.push(...res.records.map(r => r.id));
  }
  return { updated };
}

// Snapshot each assignment (incl. its Payroll link) BEFORE deleting, then send it to Zapier.
// The browser never needs to know the Payroll ID — the server reads it from the record.
const PAYROLL_FIELD = process.env.AIRTABLE_PAYROLL_FIELD || 'Payroll';
const ZAPIER_HOOK_URL = process.env.ZAPIER_HOOK_URL || 'https://hooks.zapier.com/hooks/catch/11843729/4mjtdvj/';

async function snapshotAssignments(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const formula = 'OR(' + chunk.map(id => `RECORD_ID()='${id}'`).join(',') + ')';
    const [raw, str] = await Promise.all([
      listAll(T_ASSIGN, 'pageSize=100&filterByFormula=' + encodeURIComponent(formula)),
      listAll(T_ASSIGN, 'pageSize=100&cellFormat=string&timeZone=America%2FNew_York&userLocale=en-us&filterByFormula=' + encodeURIComponent(formula))
    ]);
    const names = new Map(str.map(r => [r.id, r.fields]));
    raw.forEach(r => {
      const f = r.fields, n = names.get(r.id) || {};
      out.push({
        assignmentId: r.id,
        payrollId: (f[PAYROLL_FIELD] || [])[0] || '',
        payrollIds: f[PAYROLL_FIELD] || [],
        eventId: (f['Event'] || [])[0] || '',
        eventName: n['Event'] || '',
        staffId: (f['Staff Member'] || [])[0] || '',
        staffName: n['Staff Member'] || '',
        calendarType: n['Calendar Type'] || '',
        from: flat(f['Start Time']),
        till: flat(f['End Time']),
        hours: f['Duration'] ?? null,
        calendarEventId: flat(f['Calendar Event ID']) || '',
        assignmentType: (f['Event'] || []).length ? 'event' : 'office',
        officeDate: String(flat(f[OFFICE_DATE]) || '').slice(0, 10)
      });
    });
  }
  return out;
}

async function notifyZapier(records) {
  if (!ZAPIER_HOOK_URL) return { sent: 0, skipped: 'ZAPIER_HOOK_URL not set' };
  const deletedAt = new Date().toISOString();
  let sent = 0; const errors = [];
  // One webhook per assignment so each Zap run handles one Payroll record.
  for (const rec of records) {
    try {
      const r = await fetch(ZAPIER_HOOK_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'deleted', deletedAt, ...rec })
      });
      if (r.ok) sent++; else errors.push(rec.assignmentId + ': ' + r.status);
    } catch (e) { errors.push(rec.assignmentId + ': ' + e.message); }
  }
  return { sent, errors };
}

async function deleteAssignments(ids) {
  let snapshot = [];
  try { snapshot = await snapshotAssignments(ids); } catch (e) { console.error('[snapshot]', e); }
  const deleted = [];
  for (let i = 0; i < ids.length; i += 10) {
    const qs = ids.slice(i, i + 10).map(id => 'records%5B%5D=' + encodeURIComponent(id)).join('&');
    const res = await at(api(T_ASSIGN, qs), { method: 'DELETE' });
    deleted.push(...res.records.map(r => r.id));
  }
  const zapier = await notifyZapier(snapshot.filter(r => deleted.includes(r.assignmentId)));
  if (zapier.errors && zapier.errors.length) console.error('[zapier]', zapier.errors);
  return { deleted, zapier };
}

// ---- Office work: OPS-only assignments with no Event, dated by OFFICE_DATE ----
const OFFICE_DATE = process.env.AIRTABLE_OFFICE_DATE_FIELD || 'Office Date';
const DESC_FIELD = process.env.AIRTABLE_ASSIGN_DESC_FIELD || 'Assignment Description';
// Office work stores its OPS type in the Calendar Type link (invites still go to the OPS Google calendar).
const OPS_TYPES = ['OPS General', 'OPS Training'];
const opsTypeOf = v => OPS_TYPES.includes(v) ? v : 'OPS General';

async function getOfficeAssignments() {
  const formula = `AND({Event}='', {${OFFICE_DATE}}!='', IS_AFTER({${OFFICE_DATE}}, DATEADD(TODAY(), -2, 'days')))`;
  const q = 'pageSize=100&filterByFormula=' + encodeURIComponent(formula);
  const [recs, str] = await Promise.all([
    listAll(T_ASSIGN, q),
    listAll(T_ASSIGN, q + '&cellFormat=string&timeZone=America%2FNew_York&userLocale=en-us')
  ]);
  const calName = new Map(str.map(r => [r.id, String(r.fields['Calendar Type'] || '').split(',')[0].trim()]));
  return recs.map(r => ({
    id: r.id,
    staffId: (r.fields['Staff Member'] || [])[0] || '',
    date: String(flat(r.fields[OFFICE_DATE]) || '').slice(0, 10),
    from: flat(r.fields['Start Time']),
    till: flat(r.fields['End Time']),
    calEventId: flat(r.fields['Calendar Event ID']) || '',
    description: flat(r.fields[DESC_FIELD]) || '',
    opsType: opsTypeOf(calName.get(r.id))
  })).sort((a, b) => (a.date + parseClock(a.from)).localeCompare(b.date + parseClock(b.from)));
}
// '9:30am' → '0930' for sorting
function parseClock(s) {
  const m = String(s || '').match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (!m) return '9999';
  const h = (+m[1] % 12) + (m[3] && m[3].toLowerCase() === 'pm' ? 12 : 0);
  return String(h).padStart(2, '0') + m[2];
}

async function createOfficeAssignments(payload) {
  const { date, assignments } = payload;
  if (!date) throw Object.assign(new Error('date is required'), { status: 400 });
  if (!Array.isArray(assignments) || !assignments.length)
    throw Object.assign(new Error('assignments array is empty'), { status: 400 });
  const records = assignments.map(a => ({
    fields: {
      'Staff Member': [a.staffRecordId],
      [OFFICE_DATE]: date,
      ...(payload.description ? { [DESC_FIELD]: payload.description } : {}),
      'Calendar Type': [opsTypeOf(payload.opsType)],
      'Start Time': a.from,
      'End Time': a.till,
      'Duration': Math.round((a.minutes / 60) * 100) / 100
    }
  }));
  const created = [];
  for (let i = 0; i < records.length; i += 10) {
    const res = await at(api(T_ASSIGN), { method: 'POST', body: JSON.stringify({ records: records.slice(i, i + 10), typecast: true }) });
    created.push(...res.records.map(r => r.id));
  }
  return { created };
}

async function createAssignments(payload) {
  if (payload.office) return createOfficeAssignments(payload);
  const { eventId, assignments } = payload;
  if (!eventId) throw Object.assign(new Error('eventId is required'), { status: 400 });
  if (!Array.isArray(assignments) || !assignments.length)
    throw Object.assign(new Error('assignments array is empty'), { status: 400 });

  const records = [];
  const unmatched = [];
  for (const a of assignments) {
    const staffRecId = a.staffRecordId || (await staffIdByEmail(a.email));
    if (!staffRecId) { unmatched.push(a.email); continue; }
    records.push({
      fields: {
        'Staff Member': [staffRecId],
        'Event': [eventId],
        // Linked-record field: typecast matches these names against the
        // calendar table's primary field (or creates them if absent).
        'Calendar Type': a.calendarType ? [a.calendarType] : undefined,
        'Position': a.position || undefined,
        'Start Time': a.from,
        'End Time': a.till,
        'Duration': Math.round((a.minutes / 60) * 100) / 100
      }
    });
  }
  if (!records.length)
    throw Object.assign(new Error('No staff matched by email: ' + unmatched.join(', ')), { status: 422 });

  const created = [];
  for (let i = 0; i < records.length; i += 10) {
    const res = await at(api(T_ASSIGN), {
      method: 'POST',
      body: JSON.stringify({ records: records.slice(i, i + 10), typecast: true })
    });
    created.push(...res.records.map(r => r.id));
  }
  return { created, unmatched };
}

// ---- Tasks page: a Task's chosen days become Events records linked back to it ----
// Tasks."Date-Task Junction" <-> Events."Task" is one link pair, so writing Events.Task
// also fills the Task side. Field names can be changed with the env vars below.
const T_TASKS = process.env.AIRTABLE_TASKS_TABLE || 'Tasks';
const TASK_EVENTS_LINK = process.env.AIRTABLE_TASK_EVENTS_FIELD || 'Date-Task Junction';
const TASK_DETAILS = process.env.AIRTABLE_TASK_DETAILS_FIELD || 'Task Initial Name';
const EVENT_TASK_LINK = process.env.AIRTABLE_EVENT_TASK_FIELD || 'Task';
const EVENT_BOOKING_LINK = process.env.AIRTABLE_EVENT_BOOKING_FIELD || 'Booking';
const EVENT_START = process.env.AIRTABLE_EVENT_START_FIELD || 'Event Start Time';
const EVENT_END = process.env.AIRTABLE_EVENT_END_FIELD || 'Event End Time';
// Extra Task fields shown and edited on the Tasks page (names as in Airtable; change with env vars).
const TASK_F = {
  notes:    process.env.AIRTABLE_TASK_NOTES_FIELD    || 'Meeting Notes',
  prompt:   process.env.AIRTABLE_TASK_PROMPT_FIELD   || 'Promt Type',
  generate: process.env.AIRTABLE_TASK_GENERATE_FIELD || 'Generate Description',
  desc:     process.env.AIRTABLE_TASK_DESC_FIELD     || 'Task Description',
  glance:   process.env.AIRTABLE_TASK_GLANCE_FIELD   || 'Project Guide Type',
  glanceLink: process.env.AIRTABLE_TASK_GLANCE_LINK_FIELD || 'Project Guide Link',
  dates:    process.env.AIRTABLE_TASK_DATES_FIELD    || 'Dates'
};
// Category written on every event made from a Task (Task => Events flow only).
const TASK_EVENT_CATEGORY = process.env.AIRTABLE_TASK_EVENT_CATEGORY || 'Pop-Up';
const STR = '&cellFormat=string&timeZone=America%2FNew_York&userLocale=en-us';

let metaCache = null;
async function baseMeta() {
  if (!metaCache || Date.now() - metaCache.at > 60000)
    metaCache = { at: Date.now(), data: await at('https://api.airtable.com/v0/meta/bases/' + BASE + '/tables') };
  return metaCache.data;
}
const findTable = (meta, name) => (meta.tables || []).find(x => x.id === name || x.name === name);

// Names of the Tasks primary field and of its link to Bookings (the same table Events."Booking" links to).
async function taskShape() {
  const out = { primary: null, booking: 'Booking', startType: 'singleLineText', endType: 'singleLineText', categoryType: 'singleSelect' };
  try {
    const meta = await baseMeta();
    const t = findTable(meta, T_TASKS), ev = findTable(meta, T_EVENTS);
    if (t) out.primary = (t.fields.find(x => x.id === t.primaryFieldId) || {}).name || null;
    const evBooking = ev && ev.fields.find(x => x.name === EVENT_BOOKING_LINK);
    const bookingTable = evBooking && evBooking.options && evBooking.options.linkedTableId;
    const tb = t && bookingTable && t.fields.find(x => x.type === 'multipleRecordLinks' && x.options && x.options.linkedTableId === bookingTable);
    if (tb) out.booking = tb.name;
    const st = ev && ev.fields.find(x => x.name === EVENT_START), en = ev && ev.fields.find(x => x.name === EVENT_END);
    if (st) out.startType = st.type;
    if (en) out.endType = en.type;
    const cat = ev && ev.fields.find(x => x.name === 'Category');
    if (cat) out.categoryType = cat.type;
  } catch (e) { /* no schema scope: defaults above */ }
  return out;
}

// '3:00pm', '1/5/2027 3:00pm', '15:00' -> '15:00'
function hhmm(s) {
  const m = String(s || '').match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (!m) return '';
  let h = +m[1];
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
  return String(h).padStart(2, '0') + ':' + m[2];
}
// '15:00' -> '3:00pm'
const clock12 = t => { const [h, m] = t.split(':').map(Number); return ((h % 12) || 12) + ':' + String(m).padStart(2, '0') + (h >= 12 ? 'pm' : 'am'); };
// New York wall time -> UTC ISO string, for date-time fields.
function nyToUTC(iso, time) {
  const [y, mo, d] = iso.split('-').map(Number), [h, mi] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).map(x => [x.type, x.value]));
  const offset = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) - guess;
  return new Date(guess - offset).toISOString();
}
const timeValue = (type, iso, time) =>
  type === 'dateTime' ? nyToUTC(iso, time) : type === 'date' ? iso : clock12(time);

// Events by record id, read in string format (dates, times and links as text).
async function eventsByIds(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const formula = 'OR(' + ids.slice(i, i + 50).map(id => `RECORD_ID()='${id}'`).join(',') + ')';
    out.push(...await listAll(T_EVENTS, 'pageSize=100' + STR + '&filterByFormula=' + encodeURIComponent(formula)));
  }
  return out.map(r => ({
    id: r.id,
    date: toISO(String(r.fields['M/DD/YYYY (from Date)'] || '').split(',')[0]),
    status: String(r.fields['Status'] || ''),
    start: hhmm(r.fields[EVENT_START]),
    end: hhmm(r.fields[EVENT_END]),
    limit: Number(r.fields['Event Users Limit']) || 0,
    users: Number(r.fields['Track Users Count']) || 0,
    brief: String(r.fields[BRIEF_FIELD] || ''),
    calendarType: String(r.fields['Calendar Type'] || '').split(',')[0].trim(),
    googleId: String(r.fields[GOOGLE_ID_FIELD] || '').trim(),
    syncError: String(r.fields[SYNC_ERROR_FIELD] || '').trim(),
    banner: !!r.fields[BANNER_FIELD] && String(r.fields[BANNER_FIELD]) !== 'false',
    bannerTitle: String(r.fields[BANNER_TITLE_FIELD] || '')
  }));
}

// '"A, B"' -> 'A, B' (Airtable's text format quotes values that hold commas).
const unquote = v => { const t = String(v || '').trim(); return /^".*"$/s.test(t) ? t.slice(1, -1).replace(/""/g, '"') : t; };
async function getTasks() {
  const shape = await taskShape();
  const info = await taskFieldInfo();
  const [raw, str] = await Promise.all([listAll(T_TASKS, 'pageSize=100'), listAll(T_TASKS, 'pageSize=100' + STR)]);
  const disp = new Map(str.map(r => [r.id, r.fields]));
  const eventIds = [...new Set(raw.flatMap(r => [].concat(r.fields[TASK_EVENTS_LINK] || [])))];
  const events = await eventsByIds(eventIds);
  const staff = await getAssignments(eventIds).catch(() => ({}));
  const evMap = new Map(events.map(e => [e.id, { ...e, staff: (staff[e.id] || []).length }]));
  const tasks = raw.map(r => {
    const d = disp.get(r.id) || {};
    return {
      id: r.id,
      // Raw value first: the text format wraps any value with a comma in "quotes" (CSV style).
      name: unquote(typeof r.fields[shape.primary] === 'string' ? r.fields[shape.primary]
        : String((shape.primary && d[shape.primary]) || d['Name'] || d[TASK_DETAILS] || 'Task')),
      details: String(d[TASK_DETAILS] || d['Booking Details'] || ''),
      booking: unquote(d[shape.booking]),
      calendarType: unquote(String(d['Calendar Type'] || '').split(',')[0]),
      created: r.createdTime,
      ...taskExtras(r, d, info),
      events: [].concat(r.fields[TASK_EVENTS_LINK] || []).map(id => evMap.get(id)).filter(Boolean)
        .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'))
    };
  }).sort((a, b) => b.created.localeCompare(a.created));
  return { tasks, taskFields: info };
}

// The extra fields of one task. r = raw record (ids, objects), d = the same record as text.
// info = taskFieldInfo(): each key's real field name in .name (found by name, or by a fallback).
function taskExtras(r, d, info) {
  const N = k => (info && info[k] && info[k].name) || TASK_F[k];
  const raw = r.fields, link = raw[N('glanceLink')];
  const glanceRaw = raw[N('glance')];
  return {
    notes: String(raw[N('notes')] || ''),
    prompt: unquote(d[N('prompt')]),
    generate: raw[N('generate')] === true,
    desc: String(d[N('desc')] || ''),
    glance: unquote(d[N('glance')]),
    // Airtable's own "Created Date" field, if the table has one (else the page uses the record's created time).
    createdDate: typeof raw['Created Date'] === 'string' ? raw['Created Date'] : '',
    // The days in the Task's own "Dates" link (as text: "12/27/2026, 12/15/2026"), sorted, one per day.
    taskDates: [...new Set(String(d[N('dates')] || '').split(',').map(x => toISO(unquote(x))).filter(Boolean))].sort(),
    glanceIds: Array.isArray(glanceRaw) && typeof glanceRaw[0] === 'string' && /^rec/.test(glanceRaw[0]) ? glanceRaw : [],
    // A button field comes as { label, url }; a URL or formula field as text.
    glanceUrl: (link && typeof link === 'object' && link.url) || (typeof link === 'string' && /^https?:\/\//.test(link) ? link : '')
  };
}

// Field types and dropdown options for Promt Type and Project Glance, from the base schema.
async function taskFieldInfo() {
  const info = {};
  try {
    const meta = await baseMeta();
    const t = findTable(meta, T_TASKS);
    if (!t) return info;
    for (const [key, name] of Object.entries(TASK_F)) {
      let fl = t.fields.find(x => x.name === name);
      // Guide type: if the named field isn't there, use a select whose name has "Guide" or "Glance".
      if (!fl && key === 'glance') fl = t.fields.find(x => /guide|glance/i.test(x.name) && ['singleSelect', 'multipleSelects', 'multipleRecordLinks'].includes(x.type));
      if (!fl && key === 'glanceLink') fl = t.fields.find(x => /guide|glance/i.test(x.name) && /link|url/i.test(x.name) && ['button', 'url', 'formula', 'singleLineText'].includes(x.type));
      if (!fl) { info[key] = { missing: true, name }; continue; }
      const out = { type: fl.type, name: fl.name };
      if (['singleSelect', 'multipleSelects'].includes(fl.type)) out.options = (fl.options.choices || []).map(c => ({ value: c.name, label: c.name }));
      if (fl.type === 'multipleRecordLinks' && fl.options) {
        const lt = findTable(meta, fl.options.linkedTableId);
        const pf = lt && (lt.fields.find(x => x.id === lt.primaryFieldId) || {}).name;
        if (lt && pf) {
          const recs = await listAll(lt.id, 'pageSize=100' + STR + '&fields%5B%5D=' + encodeURIComponent(pf)).catch(() => []);
          out.options = recs.map(x => ({ value: x.id, label: String(x.fields[pf] || x.id) })).sort((a, b) => a.label.localeCompare(b.label));
        }
      }
      info[key] = out;
    }
  } catch (e) { console.error('[task fields]', e.message); }
  return info;
}

async function getTask(id) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(String(id || ''))) throw Object.assign(new Error('id is required'), { status: 400 });
  const [raw, str] = await Promise.all([at(api(T_TASKS) + '/' + id), at(api(T_TASKS) + '/' + id + '?' + STR.slice(1))]);
  return { id, ...taskExtras(raw, str.fields || {}, await taskFieldInfo()) };
}

// Save the editable task fields. payload: { taskId, notes?, prompt?, desc?, glance?, generate? }
// glance is an option name (select) or a record id (linked field), or '' to clear.
async function updateTask(p) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(String(p.taskId || ''))) throw Object.assign(new Error('taskId is required'), { status: 400 });
  const info = await taskFieldInfo();
  const fields = {};
  const set = (key, value) => {
    if (info[key] && info[key].missing) throw Object.assign(new Error('The Tasks table has no field "' + TASK_F[key] + '"'), { status: 422 });
    fields[(info[key] && info[key].name) || TASK_F[key]] = value;
  };
  if (p.notes !== undefined) set('notes', String(p.notes));
  if (p.desc !== undefined) set('desc', String(p.desc));
  if (p.prompt !== undefined) set('prompt', p.prompt ? (info.prompt && info.prompt.type === 'multipleSelects' ? [String(p.prompt)] : String(p.prompt)) : null);
  if (p.glance !== undefined) {
    const t = info.glance && info.glance.type;
    set('glance', !p.glance ? (t === 'multipleRecordLinks' || t === 'multipleSelects' ? [] : null)
      : t === 'multipleRecordLinks' || t === 'multipleSelects' ? [String(p.glance)] : String(p.glance));
  }
  if (p.generate !== undefined) set('generate', !!p.generate);
  if (!Object.keys(fields).length) throw Object.assign(new Error('Nothing to save'), { status: 400 });
  try {
    await at(api(T_TASKS) + '/' + p.taskId, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
  } catch (e) {
    if (e.status === 422) throw Object.assign(new Error('Airtable refused the change: ' + e.message + '. Check that the field is editable, not a formula or AI field.'), { status: 422 });
    throw e;
  }
  return getTask(p.taskId);
}

// The first Date record for each day, all days: Map iso -> id. Plus the table, to add missing days.
async function dateRecordMap() {
  const { table, field } = await datesTable();
  const recs = await listAll(table, 'pageSize=100' + STR + '&fields%5B%5D=' + encodeURIComponent(field));
  const map = new Map();
  recs.forEach(r => { const iso = toISO(r.fields[field]); if (iso && !map.has(iso)) map.set(iso, r.id); });
  return { map, table, field };
}
async function addDateRecord(table, field, iso) {
  let type = 'singleLineText';
  try { const t = findTable(await baseMeta(), table); const fl = t && t.fields.find(x => x.name === field); if (fl) type = fl.type; } catch (e) {}
  if (!['date', 'singleLineText'].includes(type))
    throw Object.assign(new Error('There is no Date record for ' + iso + ', and the Date table cannot be filled from the portal. Add that day in the Date table first.'), { status: 422 });
  const [y, m, d] = iso.split('-');
  const value = type === 'date' ? iso : (+m) + '/' + d + '/' + y;
  const res = await at(api(table), { method: 'POST', body: JSON.stringify({ fields: { [field]: value }, typecast: true }) });
  return res.id;
}

// Writes records in groups of 10. If "Calendar Type" is a select instead of a link, retries with text.
async function writeEvents(method, records) {
  const ids = [];
  for (let i = 0; i < records.length; i += 10) {
    const chunk = records.slice(i, i + 10);
    const send = list => at(api(T_EVENTS), { method, body: JSON.stringify({ records: list, typecast: true }) });
    let res;
    try { res = await send(chunk); }
    catch (e) {
      if (e.status !== 422 || !chunk.some(r => Array.isArray(r.fields['Calendar Type']))) throw e;
      res = await send(chunk.map(r => ({ ...r, fields: { ...r.fields, 'Calendar Type': r.fields['Calendar Type'] && r.fields['Calendar Type'][0] } })));
    }
    ids.push(...res.records.map(r => r.id));
  }
  return ids;
}

// The Task's own link to the Date table ("Dates") gets the same Date records as its events,
// in day order. Removed days drop out of it. Returns how many were linked, or a note if it couldn't.
const TASK_DATES = process.env.AIRTABLE_TASK_DATES_FIELD || 'Dates';
async function linkTaskDates(taskId, dateIds, dmap) {
  let name = TASK_DATES;
  try {
    const meta = await baseMeta();
    const t = findTable(meta, T_TASKS);
    const dt = dmap && findTable(meta, dmap.table);
    let fl = t && t.fields.find(x => x.name === TASK_DATES);
    if (!fl && t && dt) fl = t.fields.find(x => x.type === 'multipleRecordLinks' && x.options && x.options.linkedTableId === dt.id);
    if (t && !fl) return 'no Dates link field on Tasks';
    if (fl) name = fl.name;
  } catch (e) { /* no schema access: try the default name */ }
  try {
    await at(api(T_TASKS) + '/' + taskId, { method: 'PATCH', body: JSON.stringify({ fields: { [name]: dateIds }, typecast: true }) });
    return dateIds.length;
  } catch (e) {
    console.error('[task dates]', e.message);
    return 'could not update the Task "' + name + '" field: ' + e.message;
  }
}

// Schedule a task: one Events record per chosen day, linked to the Task, its Booking and the Date record.
// Days that already have an event for this task are updated; days removed are set to Inactive.
// payload: { taskId, dates: ['2027-01-05', ...], start: '15:00', end: '17:00', limit, brief, calendarType }
async function scheduleTask(p) {
  const isId = s => /^rec[A-Za-z0-9]{14}$/.test(String(s || ''));
  if (!isId(p.taskId)) throw Object.assign(new Error('taskId is required'), { status: 400 });
  const dates = [...new Set((p.dates || []).map(String))].sort();
  if (dates.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d))) throw Object.assign(new Error('dates must look like 2027-01-05'), { status: 400 });
  // Banner: an all-day day in Google Calendar. Only the date is needed, the times are cleared.
  const banner = !!p.banner;
  const start = banner ? '' : hhmm(p.start), end = banner ? '' : hhmm(p.end);
  if (!banner && (!start || !end)) throw Object.assign(new Error('Start and end time are required'), { status: 400 });
  if (!banner && end <= start) throw Object.assign(new Error('End time must be after the start time'), { status: 400 });
  const limit = p.limit === null || p.limit === '' || p.limit === undefined ? 0 : Number(p.limit);
  if (!Number.isInteger(limit) || limit < 0) throw Object.assign(new Error('User limit must be a whole number'), { status: 400 });

  const shape = await taskShape();
  const evT = findTable(await baseMeta(), T_EVENTS);
  const hasBanner = !!(evT && evT.fields.find(x => x.name === BANNER_FIELD));
  if (banner && !hasBanner) throw Object.assign(new Error('Add a checkbox field "' + BANNER_FIELD + '" to the Events table first.'), { status: 400 });
  const hasBannerTitle = !!(evT && evT.fields.find(x => x.name === BANNER_TITLE_FIELD));
  if (banner && !hasBannerTitle) throw Object.assign(new Error('Add a text field "' + BANNER_TITLE_FIELD + '" to the Events table first.'), { status: 400 });
  const bannerName = String(p.bannerName || '').trim().replace(/,?\s*all day on .*$/i, '');
  if (banner && !bannerName) throw Object.assign(new Error('Type the event name for the Banner'), { status: 400 });
  const task = await at(api(T_TASKS) + '/' + p.taskId);
  const bookingIds = [].concat(task.fields[shape.booking] || []);
  const existing = await eventsByIds([].concat(task.fields[TASK_EVENTS_LINK] || []));
  const byDate = new Map();
  existing.forEach(e => { if (e.date && !byDate.has(e.date)) byDate.set(e.date, e); });

  const common = {
    [EVENT_START]: null, [EVENT_END]: null,
    'Event Users Limit': limit || null,
    'Status': 'Active',
    [EVENT_TASK_LINK]: [p.taskId],
    // A multi-select or linked Category needs a list; a single select or text needs the plain name.
    'Category': ['multipleSelects', 'multipleRecordLinks'].includes(shape.categoryType) ? [TASK_EVENT_CATEGORY] : TASK_EVENT_CATEGORY
  };
  if (bookingIds.length) common[EVENT_BOOKING_LINK] = bookingIds;
  if (hasBanner) common[BANNER_FIELD] = banner;
  if (String(p.brief || '').trim()) common[BRIEF_FIELD] = String(p.brief);
  if (p.calendarType) common['Calendar Type'] = [String(p.calendarType)];
  // No calendar chosen: the days get the Task's own Calendar Type (the same linked record).
  else if ([].concat(task.fields['Calendar Type'] || []).length) common['Calendar Type'] = [].concat(task.fields['Calendar Type']);
  const fieldsFor = iso => ({ ...common,
    [EVENT_START]: banner ? null : timeValue(shape.startType, iso, start),
    [EVENT_END]: banner ? null : timeValue(shape.endType, iso, end),
    // The date part is fixed: each day gets its own date. Timed days clear the title.
    ...(hasBannerTitle ? { [BANNER_TITLE_FIELD]: banner ? bannerName + BANNER_SUFFIX + bannerDate(iso) : '' } : {}) });

  const toUpdate = [], toCreate = [];
  // One Date record per chosen day: the first record in the Date table with that exact date
  // (the table can hold the same date more than once). A missing day is added.
  const dmap = dates.length ? await dateRecordMap() : null;
  const dateIds = [];
  for (const iso of dates) {
    let dateId = dmap.map.get(iso);
    if (!dateId) { dateId = await addDateRecord(dmap.table, dmap.field, iso); dmap.map.set(iso, dateId); }
    dateIds.push(dateId);
    const ev = byDate.get(iso);
    // Existing events get the same Date link too, so every event points at the first record of its day.
    if (ev) toUpdate.push({ id: ev.id, fields: { ...fieldsFor(iso), [EVENT_DATE_LINK]: [dateId] } });
    else toCreate.push({ fields: { ...fieldsFor(iso), [EVENT_DATE_LINK]: [dateId] } });
  }
  // Days taken out: the event leaves the task. With no sign-ups, no staff and not in Google it is deleted.
  // Otherwise it is kept (people signed up or staff have an invite), set to Inactive and unlinked
  // from the task, so the Task's events and its Dates stay the same list.
  const removed = existing.filter(e => !dates.includes(e.date));
  const staffOf = removed.length ? await getAssignments(removed.map(e => e.id)).catch(() => ({})) : {};
  // An event that is already in Google Calendar (has a Google Event ID) is never deleted: Inactive cancels it there.
  const toDelete = removed.filter(e => !e.users && !(staffOf[e.id] || []).length && !e.googleId).map(e => e.id);
  const toDeactivate = removed.filter(e => !toDelete.includes(e.id))
    .map(e => ({ id: e.id, fields: { 'Status': 'Inactive', [EVENT_TASK_LINK]: [] } }));

  try {
    const created = await writeEvents('POST', toCreate);
    const updated = await writeEvents('PATCH', toUpdate);
    const deactivated = await writeEvents('PATCH', toDeactivate);
    for (let i = 0; i < toDelete.length; i += 10)
      await at(api(T_EVENTS) + '?' + toDelete.slice(i, i + 10).map(id => 'records%5B%5D=' + id).join('&'), { method: 'DELETE' });
    const taskDates = await linkTaskDates(p.taskId, dateIds, dmap);
    return { ok: true, created: created.length, updated: updated.length, deactivated: deactivated.length, deleted: toDelete.length, taskDates };
  } catch (e) {
    if (e.status === 422)
      throw Object.assign(new Error('Airtable refused the change: ' + e.message + '. Check that "' + EVENT_START + '", "' + EVENT_END + '", "Category", "Event Users Limit" and "' + BRIEF_FIELD + '" are editable fields, not formulas.'), { status: 422 });
    throw e;
  }
}

// ---- Bookings page: read and edit a booking, field by field, from the table's own schema ----
// The Bookings table is the one Events."Booking" links to (or AIRTABLE_BOOKINGS_TABLE).
// Fields Airtable computes (formulas, lookups, buttons, attachments…) are shown but never written.
const READ_ONLY_TYPES = new Set(['formula', 'rollup', 'multipleLookupValues', 'count', 'createdTime', 'lastModifiedTime',
  'autoNumber', 'button', 'createdBy', 'lastModifiedBy', 'aiText', 'externalSyncSource', 'multipleAttachments',
  'multipleCollaborators', 'singleCollaborator', 'barcode', 'duration', 'rating', 'dateTime']);
async function bookingsTable() {
  const meta = await baseMeta();
  let t = process.env.AIRTABLE_BOOKINGS_TABLE && findTable(meta, process.env.AIRTABLE_BOOKINGS_TABLE);
  if (!t) {
    const ev = findTable(meta, T_EVENTS);
    const link = ev && ev.fields.find(x => x.name === EVENT_BOOKING_LINK);
    t = link && link.options && findTable(meta, link.options.linkedTableId);
  }
  if (!t) t = findTable(meta, 'Bookings');
  if (!t) throw Object.assign(new Error('Bookings table not found. Set AIRTABLE_BOOKINGS_TABLE in Netlify.'), { status: 500 });
  return { meta, t };
}
async function getBookingSchema() {
  const { meta, t } = await bookingsTable();
  const tasksT = findTable(meta, T_TASKS), eventsT = findTable(meta, T_EVENTS);
  return {
    table: t.name,
    primary: (t.fields.find(x => x.id === t.primaryFieldId) || {}).name,
    fields: t.fields.map(fl => {
      const linked = fl.type === 'multipleRecordLinks' && fl.options ? findTable(meta, fl.options.linkedTableId) : null;
      return {
        name: fl.name, type: fl.type, description: fl.description || '',
        readOnly: READ_ONLY_TYPES.has(fl.type) || fl.id === t.primaryFieldId && fl.type === 'formula',
        choices: fl.options && fl.options.choices ? fl.options.choices.map(c => c.name) : undefined,
        linkedTable: linked ? linked.name : undefined,
        // Links to Tasks / Events are shown in the "Related" part, not edited as fields.
        related: linked && tasksT && linked.id === tasksT.id ? 'tasks' : linked && eventsT && linked.id === eventsT.id ? 'events' : undefined
      };
    })
  };
}
async function listBookings() {
  const { t } = await bookingsTable();
  const primary = (t.fields.find(x => x.id === t.primaryFieldId) || {}).name;
  const recs = await listAll(t.id, 'pageSize=100' + STR + (primary ? '&fields%5B%5D=' + encodeURIComponent(primary) : ''));
  return { bookings: recs.map(r => ({ id: r.id, name: unquote(r.fields[primary]) || '(no name)', created: r.createdTime }))
    .sort((a, b) => b.created.localeCompare(a.created)) };
}
// Names of linked records, grouped by table: { recId: name }.
async function linkNames(meta, pairs) {
  const byTable = {};
  pairs.forEach(([tableId, id]) => { (byTable[tableId] = byTable[tableId] || new Set()).add(id); });
  const out = {};
  for (const [tableId, ids] of Object.entries(byTable)) {
    const lt = findTable(meta, tableId);
    const pf = lt && (lt.fields.find(x => x.id === lt.primaryFieldId) || {}).name;
    const list = [...ids];
    for (let i = 0; i < list.length; i += 50) {
      const formula = 'OR(' + list.slice(i, i + 50).map(id => `RECORD_ID()='${id}'`).join(',') + ')';
      const recs = await listAll(tableId, 'pageSize=100' + STR + (pf ? '&fields%5B%5D=' + encodeURIComponent(pf) : '') + '&filterByFormula=' + encodeURIComponent(formula)).catch(() => []);
      recs.forEach(r => { out[r.id] = unquote(pf ? r.fields[pf] : r.id) || r.id; });
    }
  }
  return out;
}
// Airtable answers 404 (or 403 "model was not found") for a record that was deleted.
// 410 is used here, because the page reads a plain 404 as "the function is not deployed".
function goneOr(e) {
  if (e.status === 404 || e.status === 403) return Object.assign(new Error('This booking no longer exists. It was probably deleted in Airtable.'), { status: 410, code: 'gone' });
  return e;
}
async function getBooking(id) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(String(id || ''))) throw Object.assign(new Error('id is required'), { status: 400 });
  const { meta, t } = await bookingsTable();
  let raw, str;
  try { [raw, str] = await Promise.all([at(api(t.id) + '/' + id), at(api(t.id) + '/' + id + '?' + STR.slice(1))]); }
  catch (e) { throw goneOr(e); }
  const tasksT = findTable(meta, T_TASKS), eventsT = findTable(meta, T_EVENTS);
  const values = {}, pairs = [];
  let taskIds = [], eventIds = [];
  for (const fl of t.fields) {
    const v = raw.fields[fl.name];
    if (fl.type === 'multipleRecordLinks') {
      const ids = Array.isArray(v) ? v : [];
      if (tasksT && fl.options.linkedTableId === tasksT.id) taskIds = taskIds.concat(ids);
      if (eventsT && fl.options.linkedTableId === eventsT.id) eventIds = eventIds.concat(ids);
      ids.forEach(x => pairs.push([fl.options.linkedTableId, x]));
      values[fl.name] = ids;
    } else if (fl.type === 'multipleAttachments') {
      values[fl.name] = (v || []).map(a => ({ name: a.filename, url: a.url, type: a.type, size: a.size }));
    } else if (fl.type === 'button') {
      values[fl.name] = v && v.url ? { label: v.label, url: v.url } : null;
    } else if (READ_ONLY_TYPES.has(fl.type)) {
      values[fl.name] = str.fields[fl.name] === undefined ? '' : unquote(str.fields[fl.name]);
    } else {
      values[fl.name] = v === undefined ? null : v;
    }
  }
  const names = await linkNames(meta, pairs);
  // Related tasks and events (also found through their own link to this booking).
  const shape = await taskShape();
  if (tasksT && !taskIds.length) {
    const all = await listAll(T_TASKS, 'pageSize=100&fields%5B%5D=' + encodeURIComponent(shape.booking)).catch(() => []);
    taskIds = all.filter(r => [].concat(r.fields[shape.booking] || []).includes(id)).map(r => r.id);
  }
  const tasks = taskIds.length ? (await linkNames(meta, taskIds.map(x => [tasksT.id, x]))) : {};
  if (eventsT && !eventIds.length) {
    const all = await listAll(T_EVENTS, 'pageSize=100&fields%5B%5D=' + encodeURIComponent(EVENT_BOOKING_LINK)).catch(() => []);
    eventIds = all.filter(r => [].concat(r.fields[EVENT_BOOKING_LINK] || []).includes(id)).map(r => r.id);
  }
  const events = (await eventsByIds([...new Set(eventIds)])).map(e => ({ ...e, name: '' }));
  const evNames = eventIds.length && eventsT ? await linkNames(meta, eventIds.map(x => [eventsT.id, x])) : {};
  events.forEach(e => { e.name = evNames[e.id] || ''; });
  events.sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'));
  return { id, created: raw.createdTime, values, names,
    tasks: await bookingTaskInfo(Object.entries(tasks).map(([tid, name]) => ({ id: tid, name })), events), events };
}
// Options for one link field (for the "+ Add" picker): [{ id, name }], A to Z.
async function getLinkOptions(fieldName, q) {
  const { meta, t } = await bookingsTable();
  const fl = t.fields.find(x => x.name === fieldName);
  if (!fl || fl.type !== 'multipleRecordLinks') throw Object.assign(new Error('Not a link field'), { status: 400 });
  const lt = findTable(meta, fl.options.linkedTableId);
  const pf = (lt.fields.find(x => x.id === lt.primaryFieldId) || {}).name;
  let qs = 'pageSize=100' + STR + '&fields%5B%5D=' + encodeURIComponent(pf);
  if (q) qs += '&filterByFormula=' + encodeURIComponent(`FIND(LOWER("${String(q).replace(/["\\]/g, '')}"), LOWER({${pf}}&""))`);
  const recs = await listAll(lt.id, qs);
  return { options: recs.map(r => ({ id: r.id, name: unquote(r.fields[pf]) || r.id })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 300) };
}
// Save changed fields. payload: { id, fields: { "Field name": value } }. Only editable fields of this table.
async function updateBooking(p) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(String(p.id || ''))) throw Object.assign(new Error('id is required'), { status: 400 });
  const { t } = await bookingsTable();
  const fields = {};
  for (const [name, value] of Object.entries(p.fields || {})) {
    const fl = t.fields.find(x => x.name === name);
    if (!fl) throw Object.assign(new Error('Unknown field "' + name + '"'), { status: 400 });
    if (READ_ONLY_TYPES.has(fl.type)) throw Object.assign(new Error('"' + name + '" is calculated by Airtable and can’t be edited'), { status: 400 });
    fields[name] = value === '' && !['singleLineText', 'multilineText', 'richText', 'email', 'url', 'phoneNumber'].includes(fl.type) ? null : value;
  }
  if (!Object.keys(fields).length) throw Object.assign(new Error('Nothing to save'), { status: 400 });
  // A service change: tick "Services Synced" in this same save, so the "new booking" Zaps (their views filter
  // on "Services Synced is not checked") never see this booking enter a view, not even for a few seconds.
  const servicesChanged = Object.keys(fields).some(isTypeField);
  const syncedF = t.fields.find(x => x.name === SYNCED_FIELD);
  if (servicesChanged && syncedF && syncedF.type === 'checkbox') fields[SYNCED_FIELD] = true;
  // "pulse": checkboxes that start an Airtable automation (Confirm Service Change, Regenerate…).
  // They are unticked first, so ticking them always counts as a new change, even if they were stuck on.
  const pulse = [].concat(p.pulse || []).filter(n => fields[n] === true && (t.fields.find(x => x.name === n) || {}).type === 'checkbox');
  try {
    if (pulse.length) await at(api(t.id) + '/' + p.id, { method: 'PATCH', body: JSON.stringify({ fields: Object.fromEntries(pulse.map(n => [n, false])) }) });
    await at(api(t.id) + '/' + p.id, { method: 'PATCH', body: JSON.stringify({ fields, typecast: true }) });
  } catch (e) {
    if (e.status === 422) throw Object.assign(new Error('Airtable refused the change: ' + e.message), { status: 422 });
    throw e;
  }
  // A change to the booked services: create / remove the matching Tasks and Events.
  let sync = null;
  if (servicesChanged) {
    try { sync = await syncServices(p.id); }
    catch (e) { sync = { error: e.message }; }
  }
  if (p.quick) return { ok: true, sync };
  return { ...(await getBooking(p.id)), sync };
}

// ---- Booked services -> Tasks and Events (runs when the Admin saves a change to "Type of Service 1…6") ----
// It compares what SHOULD exist (one Task or Event per filled slot) with what DOES exist (the Tasks and
// Events linked to the booking) and fixes the difference. Saving twice never makes duplicates.
// New items are filled the same way the Zaps fill them for new bookings.
const svcList = (env, def) => (process.env[env] || def).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const TASK_SERVICES = svcList('TASK_SERVICES', 'Pop-Up,Slime Party,Slime Kit');
const EVENT_SERVICES = svcList('EVENT_SERVICES', 'Residency School Day,Residency After School');
const SLOT_FIELD = process.env.AIRTABLE_SERVICE_SLOT_FIELD || 'Service Slot';
const SYNCED_FIELD = process.env.AIRTABLE_SERVICES_SYNCED_FIELD || 'Services Synced';
const EVENT_NAME_FIELD = process.env.AIRTABLE_EVENT_NAME_FIELD || 'Event Name (Manual)';
const RESIDENCY_CATEGORY = process.env.AIRTABLE_RESIDENCY_CATEGORY || 'Residency';
const ORD = ['', '1st', '2nd', '3rd', '4th', '5th', '6th'];
const nrm = s => String(s || '').toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, ' ').trim();
const kindOf = svc => TASK_SERVICES.includes(nrm(svc)) ? 'task' : EVENT_SERVICES.includes(nrm(svc)) ? 'event' : '';
// "PS 172K - Residency School Day" -> "residency school day"
const svcFromName = name => { const t = String(name || ''); const i = t.lastIndexOf(' - '); return nrm(i >= 0 ? t.slice(i + 3) : ''); };
// Booking fields per slot: "Type of Service 2" and "Service 2 Description No Cost".
function slotFields(t) {
  const by = new Map(t.fields.map(f => [nrm(f.name), f]));
  const out = [];
  for (let n = 1; n <= 6; n++) {
    const type = by.get(nrm('Type of Service ' + n)) || (n === 1 ? by.get('type of service') : by.get(nrm(ORD[n] + ' Service')));
    if (!type) continue;
    // Any field with "description" and "no cost" in its name, for this slot: "Service 2 Description No Cost",
    // "Description No Cost (2)", "Service Description No Cost (2nd Service)"… A name with no number is slot 1.
    const descs = t.fields.filter(f => /description/i.test(f.name) && /no\s*-?\s*cost/i.test(f.name));
    const slotOf = name => { const m = name.match(/\b([1-6])(st|nd|rd|th)?\b/); return m ? Number(m[1]) : 1; };
    const desc = descs.find(f => slotOf(f.name) === n) || null;
    out.push({ n, type, desc });
  }
  return out;
}
const isTypeField = name => /^\s*type of service\s*\(?\d?\)?\s*$/i.test(name) || /^\s*(2nd|3rd|4th|5th|6th) service\s*$/i.test(name) || /^\s*add (2nd|3rd|4th|5th|6th) service\s*$/i.test(name);
async function recordsByIds(table, ids, extra = '') {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const formula = 'OR(' + ids.slice(i, i + 50).map(id => `RECORD_ID()='${id}'`).join(',') + ')';
    out.push(...await listAll(table, 'pageSize=100' + extra + '&filterByFormula=' + encodeURIComponent(formula)));
  }
  return out;
}
async function writeRecords(table, method, records) {
  const ids = [];
  for (let i = 0; i < records.length; i += 10) {
    const res = await at(api(table), { method, body: JSON.stringify({ records: records.slice(i, i + 10), typecast: true }) });
    ids.push(...res.records.map(r => r.id));
  }
  return ids;
}
async function deleteRecords(table, ids) {
  for (let i = 0; i < ids.length; i += 10)
    await at(api(table) + '?' + ids.slice(i, i + 10).map(id => 'records%5B%5D=' + id).join('&'), { method: 'DELETE' });
}
async function syncServices(bookingId, opts = {}) {
  const { meta, t } = await bookingsTable();
  const tasksT = findTable(meta, T_TASKS), eventsT = findTable(meta, T_EVENTS);
  const shape = await taskShape();
  const b = await getBooking(bookingId);
  const v = b.values, warnings = [];
  const textOf = re => { const f = t.fields.find(x => re.test(x.name)); return f ? String(v[f.name] ?? '').trim() : ''; };
  const linkName = f => (v[f.name] || []).map(id => b.names[id] || '').filter(Boolean)[0] || '';
  // What should exist
  const want = [];
  for (const s of slotFields(t)) {
    const svc = s.type.type === 'multipleRecordLinks' ? linkName(s.type) : String(Array.isArray(v[s.type.name]) ? v[s.type.name][0] || '' : v[s.type.name] || '');
    const kind = kindOf(svc);
    if (kind) want.push({ n: s.n, kind, svc, key: nrm(svc), desc: s.desc ? String(v[s.desc.name] || '').trim() : '' });
    if (kind && !s.desc) console.warn('services sync: no "Description No Cost" field found for slot ' + s.n);
  }
  // What exists (only items that came from a slot: they have a Service Slot, or a name that ends with a known service)
  const hasF = (tb, name) => !!(tb && tb.fields.find(f => f.name === name));
  const taskName = shape.primary && hasF(tasksT, TASK_DETAILS) ? TASK_DETAILS : TASK_DETAILS;
  const taskRecs = b.tasks.length ? await recordsByIds(T_TASKS, b.tasks.map(x => x.id)) : [];
  const evRecs = b.events.length ? await recordsByIds(T_EVENTS, b.events.map(x => x.id)) : [];
  const have = [];
  taskRecs.forEach(r => have.push({ id: r.id, kind: 'task', slot: Number(r.fields[SLOT_FIELD]) || null, key: svcFromName(r.fields[taskName]),
    name: String(r.fields[taskName] || ''), active: nrm(flat(r.fields['Status'])) !== 'not actual', events: [].concat(r.fields[TASK_EVENTS_LINK] || []) }));
  // Events made by a Task (Pop-Up days) belong to that Task, not to a slot.
  evRecs.filter(r => ![].concat(r.fields[EVENT_TASK_LINK] || []).length).forEach(r => have.push({ id: r.id, kind: 'event', slot: Number(r.fields[SLOT_FIELD]) || null,
    key: svcFromName(r.fields[EVENT_NAME_FIELD]), name: String(r.fields[EVENT_NAME_FIELD] || ''), active: nrm(flat(r.fields['Status'])) !== 'inactive',
    users: Number(r.fields['Track Users Count']) || 0, google: !!String(r.fields[GOOGLE_ID_FIELD] || '').trim() }));
  const pool = have.filter(h => h.active), matched = new Map(), used = new Set();
  const take = (d, h) => { matched.set(d, h); used.add(h.id); };
  want.forEach(d => { const h = pool.find(x => !used.has(x.id) && x.kind === d.kind && x.slot === d.n && x.key === d.key); if (h) take(d, h); });
  want.forEach(d => { if (matched.has(d)) return; const h = pool.find(x => !used.has(x.id) && x.kind === d.kind && !x.slot && x.key === d.key); if (h) take(d, h); });
  const known = k => (k === 'task' ? TASK_SERVICES : EVENT_SERVICES);
  const stale = pool.filter(h => !used.has(h.id) && (h.slot || known(h.kind).includes(h.key)));
  // New items, filled like the Zaps do
  const org = textOf(/^organization name/i) || linkName(t.fields.find(f => /school name/i.test(f.name) && f.type === 'multipleRecordLinks') || { name: '' });
  const school = String(v['School Name'] ?? '').trim() || org;
  const addr = textOf(/^\s*school address\s*$/i), subway = textOf(/^\s*nearest subway\s*$/i);
  const schoolPhone = textOf(/^\s*school phone\s*$/i);
  const only = (tb, fields) => { const out = {}; for (const [k, x] of Object.entries(fields)) { if (x === '' || x === null || x === undefined) continue; if (hasF(tb, k)) out[k] = x; } return out; };
  const catValue = ['multipleSelects', 'multipleRecordLinks'].includes(shape.categoryType) ? [RESIDENCY_CATEGORY] : RESIDENCY_CATEGORY;
  const createTasks = [], createEvents = [], plan = { created: [], kept: [], removed: [], deactivated: [], warnings };
  const calIds = {};
  for (const d of want) { const c = calendarForService(d.svc); if (c && !(c in calIds)) calIds[c] = await calendarTypeId(c); }
  const calOfSvc = svc => { const id = calIds[calendarForService(svc)]; return id ? [id] : ''; };
  want.forEach(d => {
    const h = matched.get(d);
    if (h) { plan.kept.push({ kind: d.kind, slot: d.n, name: h.name }); return; }
    const name = (org ? org + ' - ' : '') + d.svc;
    plan.created.push({ kind: d.kind, slot: d.n, name });
    if (d.kind === 'task') createTasks.push({ fields: only(tasksT, { [TASK_DETAILS]: name, 'Booking Details': d.desc, [shape.booking]: [bookingId], 'Status': 'Actual',
      'School Name (Manual)': school, 'School Address (Manual)': addr, 'School Phone (Manual)': schoolPhone, 'Nearest Subway (Manual)': subway, [SLOT_FIELD]: d.n, 'Calendar Type': calOfSvc(d.svc) }) });
    else createEvents.push({ fields: only(eventsT, { 'Summarized Text': d.desc ? 'Booking Details: ' + d.desc : '', 'Booking Details': d.desc, 'Category': catValue,
      [EVENT_NAME_FIELD]: name, 'School Name (Manual)': school, 'School Phone (Manual)': schoolPhone, 'School Address (Manual)': addr, 'Nearest Subway (Manual)': subway,
      [EVENT_BOOKING_LINK]: [bookingId], [SLOT_FIELD]: d.n, 'Calendar Type': calOfSvc(d.svc) }) });
  });
  // Old items: delete if nobody signed up and no staff; otherwise Not Actual (Task) / Inactive (Event).
  const staleEvents = stale.filter(h => h.kind === 'event'), staleTasks = stale.filter(h => h.kind === 'task');
  const taskEvents = staleTasks.length ? await eventsByIds([...new Set(staleTasks.flatMap(h => h.events))]) : [];
  const staffOf = stale.length ? await getAssignments([...staleEvents.map(h => h.id), ...taskEvents.map(e => e.id)]).catch(() => ({})) : {};
  const busy = (id, users) => users > 0 || (staffOf[id] || []).length > 0;
  // Kept (set Inactive, never deleted): sign-ups, staff, or already in Google Calendar (Inactive cancels it there).
  const why = (id, users, google) => users > 0 ? 'people signed up' : (staffOf[id] || []).length ? 'staff are assigned' : google ? 'it is already in Google Calendar' : '';
  const delEvents = [], delTasks = [], offEvents = [], offTasks = [];
  staleEvents.forEach(h => { const w = why(h.id, h.users, h.google); if (w) { offEvents.push(h); plan.deactivated.push({ kind: 'event', name: h.name, why: w }); } else { delEvents.push(h.id); plan.removed.push({ kind: 'event', name: h.name }); } });
  staleTasks.forEach(h => {
    const evs = taskEvents.filter(e => h.events.includes(e.id));
    const keep = evs.filter(e => why(e.id, e.users, e.googleId));
    if (keep.length) {
      offTasks.push(h); offEvents.push(...keep.filter(e => nrm(e.status) !== 'inactive').map(e => ({ id: e.id })));
      delEvents.push(...evs.filter(e => !keep.includes(e)).map(e => e.id));
      plan.deactivated.push({ kind: 'task', name: h.name, why: why(keep[0].id, keep[0].users, keep[0].googleId) + ' on ' + keep.length + (keep.length === 1 ? ' day' : ' days') });
    }
    else { delTasks.push(h.id); delEvents.push(...evs.map(e => e.id)); plan.removed.push({ kind: 'task', name: h.name, days: evs.length }); }
  });
  // Service Slot for matched items that don't have it yet (made by the Zaps before this field existed)
  const backfill = [...matched.entries()].filter(([d, h]) => !h.slot).map(([d, h]) => ({ d, h }));
  if (opts.dryRun) return plan;
  if (!hasF(tasksT, SLOT_FIELD) || !hasF(eventsT, SLOT_FIELD)) console.warn('services sync: add a number field "' + SLOT_FIELD + '" to Tasks and Events');
  try {
    await writeRecords(T_TASKS, 'POST', createTasks.filter(r => Object.keys(r.fields).length));
    await writeRecords(T_EVENTS, 'POST', createEvents.filter(r => Object.keys(r.fields).length));
    await writeRecords(T_TASKS, 'PATCH', offTasks.map(h => ({ id: h.id, fields: { 'Status': 'Not Actual' } })));
    await writeRecords(T_EVENTS, 'PATCH', offEvents.map(h => ({ id: h.id, fields: { 'Status': 'Inactive' } })));
    await deleteRecords(T_EVENTS, [...new Set(delEvents)]);
    await deleteRecords(T_TASKS, delTasks);
    if (hasF(tasksT, SLOT_FIELD)) await writeRecords(T_TASKS, 'PATCH', backfill.filter(x => x.h.kind === 'task').map(x => ({ id: x.h.id, fields: { [SLOT_FIELD]: x.d.n } })));
    if (hasF(eventsT, SLOT_FIELD)) await writeRecords(T_EVENTS, 'PATCH', backfill.filter(x => x.h.kind === 'event').map(x => ({ id: x.h.id, fields: { [SLOT_FIELD]: x.d.n } })));
    // "Services Synced" is ticked by the save itself (updateBooking). A manual run (booking-sync) ticks it here.
    if (opts.markSynced && hasF(t, SYNCED_FIELD) && (t.fields.find(f => f.name === SYNCED_FIELD) || {}).type === 'checkbox' && v[SYNCED_FIELD] !== true)
      await at(api(t.id) + '/' + bookingId, { method: 'PATCH', body: JSON.stringify({ fields: { [SYNCED_FIELD]: true } }) });
  } catch (e) {
    if (e.status === 422) throw Object.assign(new Error('Services were saved, but Airtable refused a Task/Event change: ' + e.message), { status: 422 });
    throw e;
  }
  return plan;
}

// Related tasks on the Bookings page: each Task's Calendar Type and how many of its days are in Google.
async function bookingTaskInfo(tasks, events) {
  if (!tasks.length) return tasks;
  try {
    const ids = tasks.map(x => x.id);
    const [raw, str] = await Promise.all([recordsByIds(T_TASKS, ids), recordsByIds(T_TASKS, ids, STR)]);
    const evById = new Map(events.map(e => [e.id, e]));
    return tasks.map(x => {
      const r = raw.find(y => y.id === x.id), d = str.find(y => y.id === x.id);
      const days = [].concat((r && r.fields[TASK_EVENTS_LINK]) || []).map(id => evById.get(id)).filter(e => e && nrm(e.status) !== 'inactive');
      return { ...x, calendarType: d ? unquote(String(d.fields['Calendar Type'] || '').split(',')[0]) : '', days: days.length, inGoogle: days.filter(e => e.googleId).length };
    });
  } catch (e) { console.error('[booking tasks]', e.message); return tasks; }
}

// ---- Sign-in check: answers 401 unless the request has a valid session cookie (set by auth.js) ----
const requireSession = (() => {
  const crypto = require('crypto');
  const DEFAULT_ALLOWED = ['operations@splatlab.com', 'taylor@splatlab.com', 'ahmet@splatlab.com'];
  const allowed = e => (process.env.ALLOWED_EMAILS ? process.env.ALLOWED_EMAILS.split(',') : DEFAULT_ALLOWED).map(x => x.trim().toLowerCase()).includes(String(e || '').toLowerCase());
  const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const valid = event => {
    const secret = process.env.AUTH_SECRET || '';
    if (secret.length < 32) return false;
    const raw = (event.headers && (event.headers.cookie || event.headers.Cookie)) || '';
    const hit = raw.split(';').map(s => s.trim()).find(s => s.startsWith('sl_session='));
    const token = hit ? decodeURIComponent(hit.slice(11)) : '';
    if (token.indexOf('.') < 0) return false;
    const [body, mac] = token.split('.');
    const want = crypto.createHmac('sha256', secret).update(body).digest(), got = unb64u(mac);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return false;
    try { const p = JSON.parse(unb64u(body).toString('utf8')); return p.p === 'session' && p.exp > Date.now() / 1000 && allowed(p.e); }
    catch (_) { return false; }
  };
  return event => valid(event) ? null : { statusCode: 401, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify({ error: 'Not signed in', signIn: '/login.html' }) };
})();

exports.handler = async (event) => {
  const denied = requireSession(event);
  if (denied) return denied;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (!TOKEN)
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'AIRTABLE_TOKEN is not set on this site' }) };

  try {
    const resource = (event.queryStringParameters || {}).resource;
    if (event.httpMethod === 'GET' && resource === 'events') {
      const events = await getEvents();
      const byEvent = await getAssignments(events.map(e => e.id));
      events.forEach(e => { e.assignments = byEvent[e.id] || []; });
      // zapSync: the Zapier Google sync is live (GOOGLE_SYNC_LIVE=true in Netlify). Then staff are added as guests
      // to the event's one Google event instead of getting events of their own.
      return { statusCode: 200, headers, body: JSON.stringify({ events, zapSync: String(process.env.GOOGLE_SYNC_LIVE || '').toLowerCase() === 'true' }) };
    }
    if (event.httpMethod === 'DELETE') {
      const ids = String((event.queryStringParameters || {}).ids || '').split(',').filter(Boolean);
      if (!ids.length) return { statusCode: 400, headers, body: JSON.stringify({ error: 'ids is required' }) };
      return { statusCode: 200, headers, body: JSON.stringify(await deleteAssignments(ids)) };
    }
    if (event.httpMethod === 'PATCH' && resource === 'assignments')
      return { statusCode: 200, headers, body: JSON.stringify(await updateAssignments(JSON.parse(event.body || '{}').updates || [])) };
    if (event.httpMethod === 'GET' && resource === 'office')
      return { statusCode: 200, headers, body: JSON.stringify({ office: await getOfficeAssignments() }) };
    if (event.httpMethod === 'GET' && resource === 'staff')
      return { statusCode: 200, headers, body: JSON.stringify({ staff: await getStaff() }) };
    if (event.httpMethod === 'GET' && resource === 'staff-table')
      return { statusCode: 200, headers, body: JSON.stringify(await getStaffTable()) };
    if ((event.httpMethod === 'POST' || event.httpMethod === 'PATCH') && resource === 'staff-record')
      return { statusCode: 200, headers, body: JSON.stringify(await saveStaffRecord(JSON.parse(event.body || '{}'))) };
    if (event.httpMethod === 'GET' && resource === 'positions')
      return { statusCode: 200, headers, body: JSON.stringify(await getStaffPositions()) };
    if (event.httpMethod === 'POST' && resource === 'staff')
      return { statusCode: 200, headers, body: JSON.stringify({ staff: await createStaffMember(JSON.parse(event.body || '{}')) }) };
    if (event.httpMethod === 'GET' && resource === 'tasks')
      return { statusCode: 200, headers, body: JSON.stringify(await getTasks()) };
    if (event.httpMethod === 'GET' && resource === 'booking-schema')
      return { statusCode: 200, headers, body: JSON.stringify(await getBookingSchema()) };
    if (event.httpMethod === 'GET' && resource === 'bookings')
      return { statusCode: 200, headers, body: JSON.stringify(await listBookings()) };
    if (event.httpMethod === 'GET' && resource === 'booking')
      return { statusCode: 200, headers, body: JSON.stringify(await getBooking((event.queryStringParameters || {}).id)) };
    if (event.httpMethod === 'GET' && resource === 'link-options') {
      const qp = event.queryStringParameters || {};
      return { statusCode: 200, headers, body: JSON.stringify(await getLinkOptions(qp.field, qp.q)) };
    }
    // Run the services sync by hand (dryRun: true only shows what it would do).
    if (event.httpMethod === 'POST' && resource === 'booking-sync') {
      const b = JSON.parse(event.body || '{}');
      return { statusCode: 200, headers, body: JSON.stringify(await syncServices(b.id, { dryRun: !!b.dryRun, markSynced: true })) };
    }
    if (event.httpMethod === 'PATCH' && resource === 'booking')
      return { statusCode: 200, headers, body: JSON.stringify(await updateBooking(JSON.parse(event.body || '{}'))) };
    if (event.httpMethod === 'GET' && resource === 'task')
      return { statusCode: 200, headers, body: JSON.stringify(await getTask((event.queryStringParameters || {}).id)) };
    if (event.httpMethod === 'PATCH' && resource === 'task')
      return { statusCode: 200, headers, body: JSON.stringify(await updateTask(JSON.parse(event.body || '{}'))) };
    if (event.httpMethod === 'POST' && resource === 'task-schedule')
      return { statusCode: 200, headers, body: JSON.stringify(await scheduleTask(JSON.parse(event.body || '{}'))) };
    if (event.httpMethod === 'GET' && resource === 'date-options')
      return { statusCode: 200, headers, body: JSON.stringify(await getDateOptions()) };
    if (event.httpMethod === 'GET' && resource === 'event-statuses')
      return { statusCode: 200, headers, body: JSON.stringify(await getEventStatuses()) };
    if (event.httpMethod === 'PATCH' && resource === 'event-settings')
      return { statusCode: 200, headers, body: JSON.stringify(await updateEventSettings(JSON.parse(event.body || '{}'))) };
    if (event.httpMethod === 'PATCH' && resource === 'event-calendar')
      return { statusCode: 200, headers, body: JSON.stringify(await updateEventCalendar(JSON.parse(event.body || '{}'))) };
    if (event.httpMethod === 'PATCH')
      return { statusCode: 200, headers, body: JSON.stringify(await updateEventBrief(JSON.parse(event.body || '{}'))) };
    if (event.httpMethod === 'POST')
      return { statusCode: 200, headers, body: JSON.stringify(await createAssignments(JSON.parse(event.body || '{}'))) };
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Unknown request' }) };
  } catch (err) {
    return {
      statusCode: err.status || 500,
      headers,
      body: JSON.stringify({ error: err.message, detail: err.detail })
    };
  }
};
