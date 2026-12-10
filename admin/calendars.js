// The 4 calendar groups of the admin portal, used by index.html: the dashboard
// cards, and one page per calendar opened as index.html?cal=<key>.
// An event belongs to a group when its Airtable "Calendar Type" matches `match`.
// `value` is what the dashboard writes into an event's Calendar Type when you pick it.
window.SPLAT_CALENDARS = [
  {
    key: 'special-events', name: 'Special Events', calendar: 'Special Events Calendar', value: 'Special Events Calendar',
    match: /special/i, color: '#2563EB', tint: '#EFF6FF',
    desc: 'Pop-ups, one-day events and celebrations'
  },
  {
    key: 'after-school', name: 'After School', calendar: 'After School Calendar', value: 'After School Calendar',
    match: /after\s*-?\s*school/i, color: '#C2410C', tint: '#FFF7ED',
    desc: 'After school programs and residencies'
  },
  {
    key: 'sdw', name: 'SDW', calendar: 'SDW Calendar', value: 'SDW Calendar',
    match: /\bsdw\b/i, color: '#15803D', tint: '#F0FDF4',
    desc: 'Events on the SDW calendar'
  },
  {
    key: 'ops', name: 'OPS', calendar: 'OPS Calendar', value: 'OPS General',
    match: /\bops\b/i, color: '#475569', tint: '#F1F5F9',
    desc: 'Office work, training and operations'
  }
];

// "Special Events Calendar" -> the Special Events group, "" -> null
window.calendarOf = function (type) {
  const t = String(type || '');
  return window.SPLAT_CALENDARS.find(c => c.match.test(t)) || null;
};
