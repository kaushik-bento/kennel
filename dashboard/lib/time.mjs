// Time helpers pinned to America/New_York (the team's working day).
export const TZ = "America/New_York";

const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function etParts(ms) {
  const out = {};
  for (const p of partsFmt.formatToParts(new Date(ms))) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

/** Milliseconds to add to a UTC instant to get the ET wall clock at that instant. */
function offsetAt(ms) {
  const p = etParts(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return asUtc - (ms - (ms % 1000));
}

/** ET calendar date "YYYY-MM-DD" for an instant. */
export function etDateKey(ms) {
  const p = etParts(ms);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** UTC instant of local midnight (ET) for the ET calendar day containing `ms`, shifted by `dayDelta` days. */
export function etDayStart(ms, dayDelta = 0) {
  const p = etParts(ms);
  const guess = Date.UTC(p.year, p.month - 1, p.day + dayDelta, 0, 0, 0);
  let start = guess - offsetAt(guess);
  // Re-check in case the guess straddled a DST change.
  start = guess - offsetAt(start);
  return start;
}
