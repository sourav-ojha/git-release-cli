const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const pad = (n, width = 2) => String(n).padStart(width, '0');

/** Supported tokens: YYYY MM DD HH mm ss. Local time unless `utc`. */
export const TIMESTAMP_TOKEN_PATTERN = /YYYY|MM|DD|HH|mm|ss/g;

/** Date parts in local time, or UTC when `utc` is true. */
function parts(date, utc) {
  return utc
    ? { y: date.getUTCFullYear(), mo: date.getUTCMonth(), d: date.getUTCDate(), h: date.getUTCHours(), mi: date.getUTCMinutes(), s: date.getUTCSeconds() }
    : { y: date.getFullYear(), mo: date.getMonth(), d: date.getDate(), h: date.getHours(), mi: date.getMinutes(), s: date.getSeconds() };
}

export function formatTimestamp(date, format, { utc = false } = {}) {
  const p = parts(date, utc);
  return format.replace(TIMESTAMP_TOKEN_PATTERN, (token) => {
    switch (token) {
      case 'YYYY': return pad(p.y, 4);
      case 'MM': return pad(p.mo + 1);
      case 'DD': return pad(p.d);
      case 'HH': return pad(p.h);
      case 'mm': return pad(p.mi);
      default: return pad(p.s);
    }
  });
}

/** e.g. "19 November 2026" */
export function formatLongDate(date, { utc = false } = {}) {
  const p = parts(date, utc);
  return `${p.d} ${MONTHS[p.mo]} ${p.y}`;
}
