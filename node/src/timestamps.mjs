// RFC 3339 timestamp handling for OKF lifecycle fields.
// Instants are represented as BigInt microseconds since the Unix epoch
// (Python datetimes carry microsecond precision).
import { PyValueError, pyStrip } from "./py.mjs";

const DAY_MICROS = 86400n * 1000000n;

function isLeap(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  return [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** Days since 1970-01-01 for a valid Gregorian date (Howard Hinnant's
 * days_from_civil). Throws PyValueError for invalid dates, matching
 * datetime.date.fromisoformat. */
export function dateToDays(year, month, day) {
  if (
    !Number.isInteger(year) || year < 1 || year > 9999 ||
    month < 1 || month > 12 ||
    day < 1 || day > daysInMonth(year, month)
  ) {
    throw new PyValueError("day is out of range for month");
  }
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = (month + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

export function parseIsoDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) throw new PyValueError(`Invalid isoformat string: '${text}'`);
  return dateToDays(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** parse_instant: returns BigInt microseconds since epoch (UTC).
 * Throws PyValueError when Python's version would raise ValueError. */
export function parseInstant(value) {
  const text = pyStrip(pyStrip(String(value)), "'\"");
  if (text.length === 10) {
    return BigInt(parseIsoDate(text)) * DAY_MICROS;
  }
  const replaced = text.replaceAll("Z", "+00:00");
  // datetime.fromisoformat subset: YYYY-MM-DD[T| ]HH:MM[:SS[.fraction]]
  // with a mandatory UTC offset (+HH:MM[:SS[.fraction]], +HHMM, +HH).
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([+-]\d{2}(?::?\d{2}(?::\d{2}(?:\.\d+)?)?)?)?$/
      .exec(replaced);
  if (!match) {
    // Basic format YYYYMMDDTHHMMSS[.fraction]offset is also accepted by
    // datetime.fromisoformat in Python 3.11+.
    const basic =
      /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(?:\.(\d+))?([+-]\d{2}(?::?\d{2}(?::\d{2}(?:\.\d+)?)?)?)?$/
        .exec(replaced);
    if (!basic) throw new PyValueError(`Invalid isoformat string: '${text}'`);
    return finishInstant(basic, text);
  }
  return finishInstant(match, text);
}

function finishInstant(match, originalText) {
  const [, y, mo, d, h, mi, s, fraction, offset] = match;
  const hour = Number(h);
  const minute = Number(mi);
  const second = s === undefined ? 0 : Number(s);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new PyValueError(`Invalid isoformat string: '${originalText}'`);
  }
  if (offset === undefined) {
    throw new PyValueError("timestamp must include an offset");
  }
  const offsetMicros = parseOffset(offset, originalText);
  const days = dateToDays(Number(y), Number(mo), Number(d));
  let micros =
    BigInt(days) * DAY_MICROS +
    BigInt(hour * 3600 + minute * 60 + second) * 1000000n;
  if (fraction) {
    // Python truncates fractions beyond microseconds.
    micros += BigInt((fraction + "000000").slice(0, 6));
  }
  return micros - offsetMicros;
}

function parseOffset(offset, originalText) {
  const sign = offset[0] === "-" ? -1n : 1n;
  const body = offset.slice(1);
  let hours;
  let minutes = 0;
  let seconds = 0;
  let fractionMicros = 0n;
  if (body.includes(":")) {
    const parts = body.split(":");
    hours = Number(parts[0]);
    minutes = Number(parts[1] ?? 0);
    if (parts[2] !== undefined) {
      const [sec, frac] = parts[2].split(".");
      seconds = Number(sec);
      if (frac) fractionMicros = BigInt((frac + "000000").slice(0, 6));
    }
  } else if (body.length === 4) {
    hours = Number(body.slice(0, 2));
    minutes = Number(body.slice(2));
  } else {
    hours = Number(body);
  }
  if (hours > 23 || minutes > 59 || seconds > 59) {
    throw new PyValueError(`Invalid isoformat string: '${originalText}'`);
  }
  const total =
    BigInt(hours * 3600 + minutes * 60 + seconds) * 1000000n + fractionMicros;
  // Python timezone offsets must be strictly between -24h and +24h.
  if (total >= DAY_MICROS) {
    throw new PyValueError("UTC offset must be strictly between -timedelta(hours=24) and timedelta(hours=24)");
  }
  return sign * total;
}

export function nowMicros() {
  return BigInt(Date.now()) * 1000n;
}
