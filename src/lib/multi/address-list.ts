import { EMPTY_ADDRESS, stateCode, type DeliveryAddress } from "../flow";

/**
 * A pasted or uploaded list of addresses → recipients. Pure text work, in
 * the browser; nothing is sent anywhere until the shopper adds them, and
 * every address then goes through the same checks as a typed one.
 *
 * Two shapes are read:
 *   - a spreadsheet export (CSV or tab-separated) whose FIRST row names its
 *     columns: name, address (or street / address1), apt (address2), city,
 *     state, zip (or separate first name / last name columns);
 *   - plain lines, one person each:
 *       Name, Street, City, ST 12345
 *       Name, Street, Apt 4, City, ST, 12345
 *       Name, Street, City ST 12345
 *     (a trailing ", USA" is dropped). A plain line whose street has no
 *     number is flagged, not guessed: a comma in the name ("Rivera, Sam",
 *     "Sam Rivera, Jr.") shifts every part along.
 *
 * Every row is read (up to ADDRESS_LIST_READ); the page decides how many
 * fit in the order, so unreadable rows never use up a place.
 */

export type ParsedRow = {
  /** 1-based line in what was pasted. */
  line: number;
  address: DeliveryAddress;
  /** Why this row couldn't be read at all ("" = it could). */
  problem: string;
};

export const ADDRESS_LIST_MAX = 20;
/** Lines read from one paste or file (the rest are counted, not read). */
export const ADDRESS_LIST_READ = 200;

/** Split one line of CSV / TSV, honouring "quoted, fields". */
function cells(line: string, sep: "," | "\t"): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"' && cur.trim() === "") quoted = true;
    else if (c === sep) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const HEADERS: Record<keyof Omit<DeliveryAddress, "phone">, RegExp> = {
  name: /^(full\s*)?name$|^recipient(\s*name)?$|^to$/i,
  address1: /^(street(\s*address)?|address(\s*(line\s*)?1)?|address1)$/i,
  address2: /^(apt|apartment|suite|unit|address\s*(line\s*)?2|address2)\.?$/i,
  city: /^(city|town)$/i,
  province: /^(state|province|st|state\s*\/\s*province|province\s*\/\s*state)$/i,
  zip: /^(zip(\s*code)?|postal(\s*code)?|postcode)$/i,
};

const FIRST_NAME = /^first(\s*name)?$/i;
const LAST_NAME = /^(last(\s*name)?|surname)$/i;

const STATE_ZIP = /^(.*?)[\s,]+(\d{5}(?:-?\d{4})?)$/;
/** "Austin TX 78701" — city, two-letter state and ZIP with no commas. */
const CITY_ST_ZIP = /^(.+?)\s+([A-Za-z]{2})\.?\s+(\d{5}(?:-?\d{4})?)$/;
const COUNTRY = /^(usa|us|u\.s\.(a\.)?|united states(\s+of\s+america)?)$/i;
const ZIP = /^\d{5}(?:-?\d{4})?$/;

function clean(a: Partial<DeliveryAddress>): DeliveryAddress {
  const s = (v: string | undefined, max: number) => (v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const st = s(a.province, 40);
  return {
    ...EMPTY_ADDRESS,
    name: s(a.name, 80),
    address1: s(a.address1, 120),
    address2: s(a.address2, 120),
    city: s(a.city, 60),
    // "Texas" / "tx" → "TX"; anything else is kept so the form can flag it
    province: stateCode(st) || st,
    zip: s(a.zip, 16),
  };
}

/** One free-form line: Name, Street, [Apt…], City, ST ZIP. */
function freeLine(parts: string[]): Partial<DeliveryAddress> | null {
  const p = parts.filter((x) => x !== "");
  if (p.length > 3 && COUNTRY.test(p[p.length - 1])) p.pop();
  if (p.length < 3) return null;
  let zip = "";
  let state = "";
  let end = p.length;
  const last = p[end - 1];
  const both = STATE_ZIP.exec(last);
  const cityToo = CITY_ST_ZIP.exec(last);
  if (cityToo && stateCode(cityToo[2]) && !ZIP.test(last)) {
    return {
      name: p[0],
      address1: p[1],
      address2: p.slice(2, end - 1).join(", "),
      city: cityToo[1],
      province: cityToo[2],
      zip: cityToo[3],
    };
  }
  if (p.length < 4) return null;
  if (ZIP.test(last) && end >= 5) {
    zip = last;
    state = p[end - 2];
    end -= 2;
  } else if (both && both[1].trim()) {
    state = both[1].trim();
    zip = both[2];
    end -= 1;
  } else return null;
  if (end < 3) return null;
  return {
    name: p[0],
    address1: p[1],
    address2: p.slice(2, end - 1).join(", "),
    city: p[end - 1],
    province: state,
    zip,
  };
}

/** `tooMany`: there were more than ADDRESS_LIST_READ lines; `unread` says
 *  how many were left unread. */
export function parseAddressList(text: string): { rows: ParsedRow[]; tooMany: boolean; unread: number } {
  const lines = text
    .replace(/^﻿/, "")
    .split(/\r\n|\r|\n/)
    .map((l, i) => ({ text: l, line: i + 1 }))
    .filter((l) => l.text.trim() !== "");
  if (!lines.length) return { rows: [], tooMany: false, unread: 0 };
  const sep: "," | "\t" = lines[0].text.includes("\t") ? "\t" : ",";

  // A header row? Then columns are found by name.
  const head = cells(lines[0].text, sep);
  const col: Partial<Record<keyof typeof HEADERS, number>> = {};
  for (const key of Object.keys(HEADERS) as (keyof typeof HEADERS)[]) {
    const i = head.findIndex((h) => HEADERS[key].test(h.trim()));
    if (i >= 0) col[key] = i;
  }
  // "First Name" + "Last Name" columns make the name when there's no name column.
  const first = col.name === undefined ? head.findIndex((h) => FIRST_NAME.test(h.trim())) : -1;
  const lastCol = first >= 0 ? head.findIndex((h) => LAST_NAME.test(h.trim())) : -1;
  const hasHeader = (col.name !== undefined || first >= 0) && col.address1 !== undefined;
  const body = hasHeader ? lines.slice(1) : lines;

  const rows: ParsedRow[] = body.slice(0, ADDRESS_LIST_READ).map(({ text: t, line }) => {
    const parts = cells(t, sep);
    const raw: Partial<DeliveryAddress> | null = hasHeader
      ? {
          ...Object.fromEntries(
            (Object.keys(col) as (keyof typeof HEADERS)[]).map((k) => [k, parts[col[k]!] ?? ""]),
          ),
          ...(first >= 0
            ? { name: [parts[first] ?? "", lastCol >= 0 ? (parts[lastCol] ?? "") : ""].join(" ") }
            : {}),
        }
      : freeLine(parts);
    if (!raw) {
      return {
        line,
        address: clean({ name: parts[0] }),
        problem: "Couldn't read this line — use: Name, Street, City, State ZIP",
      };
    }
    // A plain line whose "street" has no number in it is most likely a name
    // with a comma ("Rivera, Sam, …" / "Sam Rivera, Jr., …") that pushed
    // everything one place along — never guess.
    if (!hasHeader && !/\d/.test(raw.address1 ?? "")) {
      return {
        line,
        address: clean({ name: raw.name }),
        problem: "Couldn't tell the name from the street — check this line",
      };
    }
    return { line, address: clean(raw), problem: "" };
  });
  const unread = Math.max(0, body.length - ADDRESS_LIST_READ);
  return { rows, tooMany: unread > 0, unread };
}
