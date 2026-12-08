import { EMPTY_ADDRESS, stateCode, type DeliveryAddress } from "../flow";

/**
 * A pasted or uploaded list of addresses → recipients. Pure text work, in
 * the browser; nothing is sent anywhere until the shopper adds them, and
 * every address then goes through the same checks as a typed one.
 *
 * Two shapes are read:
 *   - a spreadsheet export (CSV or tab-separated) whose FIRST row names its
 *     columns: name, address (or street / address1), apt (address2), city,
 *     state, zip;
 *   - plain lines, one person each:
 *       Name, Street, City, ST 12345
 *       Name, Street, Apt 4, City, ST, 12345
 */

export type ParsedRow = {
  /** 1-based line in what was pasted. */
  line: number;
  address: DeliveryAddress;
  /** Why this row couldn't be read at all ("" = it could). */
  problem: string;
};

export const ADDRESS_LIST_MAX = 20;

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
  province: /^(state|province|st)$/i,
  zip: /^(zip(\s*code)?|postal(\s*code)?|postcode)$/i,
};

const STATE_ZIP = /^(.*?)[\s,]+(\d{5}(?:-?\d{4})?)$/;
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
  if (p.length < 4) return null;
  let zip = "";
  let state = "";
  let end = p.length;
  const last = p[end - 1];
  const both = STATE_ZIP.exec(last);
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

export function parseAddressList(text: string): { rows: ParsedRow[]; tooMany: boolean } {
  const lines = text
    .replace(/^﻿/, "")
    .split(/\r\n|\r|\n/)
    .map((l, i) => ({ text: l, line: i + 1 }))
    .filter((l) => l.text.trim() !== "");
  if (!lines.length) return { rows: [], tooMany: false };
  const sep: "," | "\t" = lines[0].text.includes("\t") ? "\t" : ",";

  // A header row? Then columns are found by name.
  const head = cells(lines[0].text, sep);
  const col: Partial<Record<keyof typeof HEADERS, number>> = {};
  for (const key of Object.keys(HEADERS) as (keyof typeof HEADERS)[]) {
    const i = head.findIndex((h) => HEADERS[key].test(h.trim()));
    if (i >= 0) col[key] = i;
  }
  const hasHeader = col.name !== undefined && col.address1 !== undefined;
  const body = hasHeader ? lines.slice(1) : lines;

  const rows: ParsedRow[] = body.slice(0, ADDRESS_LIST_MAX).map(({ text: t, line }) => {
    const parts = cells(t, sep);
    const raw = hasHeader
      ? Object.fromEntries(
          (Object.keys(col) as (keyof typeof HEADERS)[]).map((k) => [k, parts[col[k]!] ?? ""]),
        )
      : freeLine(parts);
    if (!raw) {
      return {
        line,
        address: clean({ name: parts[0] }),
        problem: "Couldn't read this line — use: Name, Street, City, State ZIP",
      };
    }
    return { line, address: clean(raw), problem: "" };
  });
  return { rows, tooMany: body.length > ADDRESS_LIST_MAX };
}
