// Puts form boxes into a PDF as standard PDF form fields, so any e-sign app that
// reads fillable PDFs (DocHub included) picks them up when the PDF is uploaded.

import { PDFDocument, PDFFont, PDFName, PDFPage, PDFString, PDFHexString, StandardFonts, rgb } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export const BOX_TYPES = ["signature", "initials", "date", "text", "checkbox"] as const;
export type BoxType = (typeof BOX_TYPES)[number];
export type Place = "right" | "above" | "below" | "on";

export interface Box {
  type: BoxType;
  /** Name of the box, e.g. "Tenant signature". Shown in DocHub as the field title. */
  label: string;
  /** Who fills it, e.g. "Tenant". Not stored in the PDF; echoed back so the box can be assigned in DocHub. */
  signer?: string;
  /** Words on the page to place the box against. */
  anchor?: string;
  /** Which match of the anchor to use, counting from 1. Required when the words appear more than once. */
  occurrence?: number;
  place?: Place;
  /** Nudge in points after placing against the anchor: +dx is right, +dy is down. */
  dx?: number;
  dy?: number;
  /** 1-based page. With an anchor, limits the search to that page. */
  page?: number;
  /** Exact spot instead of an anchor: points from the page's top-left corner. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  required?: boolean;
  /** For text and date boxes: print this as fixed text instead of leaving a box to fill. */
  value?: string;
}

export interface TextRun { page: number; text: string; x: number; y: number; width: number; height: number; /** Where each character starts, plus the end of the last one. */ edges?: number[] }
export interface PlacedBox { type: BoxType; label: string; signer?: string; page: number; x: number; y: number; width: number; height: number; printed?: string }
export interface Result { pdf: Uint8Array; placed: PlacedBox[]; warnings: string[] }

const SIZE: Record<BoxType, [number, number]> = {
  signature: [180, 28], initials: [50, 22], date: [90, 18], text: [160, 18], checkbox: [12, 12],
};
const GAP = 6;
const FF_REQUIRED = 2;

// A PDF gives the width of a run of text, not of each letter. Helvetica's proportions split it closely enough.
const ruler = (await PDFDocument.create()).embedStandardFont(StandardFonts.Helvetica);
function edges(text: string, x: number, width: number): number[] {
  const sizes = [...text].map((c) => { try { return ruler.widthOfTextAtSize(c, 1) || 0.3; } catch { return 0.55; } });
  const scale = width / sizes.reduce((a, b) => a + b, 0);
  const out = [x];
  for (const s of sizes) out.push(out.at(-1)! + s * scale);
  return out;
}

interface PageInfo { left: number; top: number; width: number; height: number; rotate: number }
// Rectangles below are in points from the page's top-left corner, y pointing down.
interface Rect { x: number; y: number; width: number; height: number }

/** Every line of text on every page, with its position. */
export async function readLines(pdf: Uint8Array): Promise<{ lines: TextRun[][]; pages: PageInfo[] }> {
  const task = getDocument({ data: pdf.slice(), useSystemFonts: true, verbosity: 0 });
  const doc = await task.promise;
  const lines: TextRun[][] = [];
  const pages: PageInfo[] = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const [x1, y1, x2, y2] = page.view;
      const info = { left: x1, top: y2, width: x2 - x1, height: y2 - y1, rotate: page.rotate };
      pages.push(info);
      const runs: TextRun[] = [];
      for (const it of (await page.getTextContent()).items as any[]) {
        if (!it.str) continue;
        const h = Math.hypot(it.transform[2], it.transform[3]) || it.height || 10;
        const x = it.transform[4] - info.left;
        runs.push({ page: n, text: it.str, x, y: info.top - it.transform[5] - h, width: it.width, height: h, edges: edges(it.str, x, it.width) });
      }
      runs.sort((a, b) => a.y + a.height - (b.y + b.height) || a.x - b.x);
      let line: TextRun[] = [];
      for (const r of runs) {
        if (line.length && Math.abs(r.y + r.height - (line[0].y + line[0].height)) > 2) { lines.push(line); line = []; }
        line.push(r);
      }
      if (line.length) lines.push(line);
    }
  } finally {
    await task.destroy();
  }
  for (const l of lines) l.sort((a, b) => a.x - b.x);
  return { lines, pages };
}

/** Finds words on the page, across the separate runs a PDF splits a line into. */
export function findText(lines: TextRun[][], query: string, page?: number): TextRun[] {
  const want = query.toLowerCase().replace(/\s+/g, " ").trim();
  if (!want) throw new Error("The words to look for are empty.");
  const hits: TextRun[] = [];
  for (const line of lines) {
    if (page && line[0].page !== page) continue;
    // One entry per character, so a match can be traced back to its position.
    const chars: { c: string; x: number; end: number }[] = [];
    let prevEnd = -Infinity;
    for (const r of line) {
      if (chars.length && r.x - prevEnd > r.height * 0.15) chars.push({ c: " ", x: prevEnd, end: r.x });
      [...r.text].forEach((c, i) => {
        const ch = /\s/.test(c) ? " " : c.toLowerCase();
        if (ch === " " && chars.at(-1)?.c === " ") return;
        for (const part of ch) chars.push({ c: part, x: r.edges![i], end: r.edges![i + 1] });
      });
      prevEnd = r.x + r.width;
    }
    const s = chars.map((c) => c.c).join("");
    for (let i = s.indexOf(want); i >= 0; i = s.indexOf(want, i + want.length)) {
      const a = chars[i], b = chars[i + want.length - 1];
      const height = Math.max(...line.map((r) => r.height));
      const bottom = line[0].y + line[0].height;
      hits.push({ page: line[0].page, text: s.trim(), x: a.x, y: bottom - height, width: b.end - a.x, height });
    }
  }
  return hits;
}

/** The words of a run a box sits on, ignoring blanks to fill in such as "____" or "....". */
const covered = (box: Rect, run: TextRun) =>
  [...run.text].some((c, i) => /[^\s_.\-:/]/.test(c) && overlaps(box, { x: run.edges![i], y: run.y, width: run.edges![i + 1] - run.edges![i], height: run.height }));

const overlaps = (a: Rect, b: Rect) =>
  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 2 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 3;

function locate(box: Box, lines: TextRun[][], pages: PageInfo[]): Rect & { page: number } {
  const width = box.width ?? SIZE[box.type][0];
  const height = box.height ?? SIZE[box.type][1];
  if (box.anchor === undefined) {
    if (box.x === undefined || box.y === undefined || !box.page) throw new Error(`"${box.label}": give either an anchor, or page, x and y.`);
    if (!pages[box.page - 1]) throw new Error(`"${box.label}": the PDF has ${pages.length} page(s), so there is no page ${box.page}.`);
    return { page: box.page, x: box.x, y: box.y, width, height };
  }
  const hits = findText(lines, box.anchor, box.page);
  if (!hits.length) throw new Error(`"${box.label}": couldn't find the words "${box.anchor}"${box.page ? ` on page ${box.page}` : ""}. A scanned page has no readable words, so use page, x and y there.`);
  if (hits.length > 1 && !box.occurrence) {
    throw new Error(`"${box.label}": "${box.anchor}" appears ${hits.length} times. Say which with occurrence: ` + hits.map((h, i) => `${i + 1} = page ${h.page}, "${h.text.slice(0, 60)}"`).join("; "));
  }
  const hit = hits[(box.occurrence ?? 1) - 1];
  if (!hit) throw new Error(`"${box.label}": "${box.anchor}" appears only ${hits.length} time(s).`);
  const bottom = hit.y + hit.height;
  const spot = {
    right: { x: hit.x + hit.width + GAP, y: bottom + 2 - height },
    above: { x: hit.x, y: hit.y - 2 - height },
    below: { x: hit.x, y: bottom + 4 },
    on: { x: hit.x, y: bottom + 2 - height },
  }[box.place ?? "right"];
  return { page: hit.page, x: spot.x + (box.dx ?? 0), y: spot.y + (box.dy ?? 0), width: box.place === "on" && !box.width ? hit.width : width, height };
}

/** A blank signature box: the standard PDF signature field, unsigned. */
function addSignature(doc: PDFDocument, page: PDFPage, name: string, label: string, rect: number[], required: boolean) {
  const ref = doc.context.register(doc.context.obj({
    Type: "Annot", Subtype: "Widget", FT: "Sig", T: PDFHexString.fromText(name), TU: PDFHexString.fromText(label),
    Rect: rect, F: 4, Ff: required ? FF_REQUIRED : 0, P: page.ref, MK: {}, DA: PDFString.of("/Helv 0 Tf 0 g"),
  }));
  page.node.addAnnot(ref);
  doc.getForm().acroForm.addField(ref);
}

function print(page: PDFPage, font: PDFFont, value: string, label: string, rect: Rect, pdfX: number, pdfY: number) {
  let size = Math.min(11, rect.height * 0.7);
  let w: number;
  try { w = font.widthOfTextAtSize(value, size); } catch { throw new Error(`"${label}": the text has a character this font can't print.`); }
  if (w > rect.width - 4) size *= (rect.width - 4) / w;
  if (size < 6) throw new Error(`"${label}": "${value}" is too long for a ${Math.round(rect.width)} point wide box. Make the box wider.`);
  page.drawText(value, { x: pdfX + 2, y: pdfY + (rect.height - size * 0.7) / 2, size, font, color: rgb(0, 0, 0) });
}

export async function addBoxes(pdf: Uint8Array, boxes: Box[]): Promise<Result> {
  if (!boxes.length) throw new Error("No boxes were given.");
  const { lines, pages } = await readLines(pdf);
  const doc = await PDFDocument.load(pdf); // throws on password-protected files
  const form = doc.getForm();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const names = new Set(form.getFields().map((f) => f.getName()));
  const placed: PlacedBox[] = [];
  const warnings: string[] = [];

  for (const box of boxes) {
    if (box.value !== undefined && box.type !== "text" && box.type !== "date") throw new Error(`"${box.label}": only text and date boxes can be filled in ahead of time.`);
    const r = locate(box, lines, pages);
    const info = pages[r.page - 1];
    if (info.rotate) throw new Error(`"${box.label}": page ${r.page} is stored sideways, which this connector doesn't handle. Re-save it upright first.`);
    if (r.x < 0 || r.y < 0 || r.x + r.width > info.width || r.y + r.height > info.height) {
      throw new Error(`"${box.label}" would run off page ${r.page} (${Math.round(info.width)} x ${Math.round(info.height)} points). Use another place, a smaller width, or dx and dy.`);
    }
    for (const line of lines) for (const run of line) {
      if (run.page === r.page && covered(r, run)) { warnings.push(`"${box.label}" covers the words "${run.text.trim().slice(0, 50)}" on page ${r.page}.`); break; }
    }
    for (const p of placed) if (p.page === r.page && overlaps(r, p)) warnings.push(`"${box.label}" overlaps "${p.label}" on page ${r.page}.`);

    const page = doc.getPage(r.page - 1);
    const x = info.left + r.x;
    const y = info.top - r.y - r.height;
    const done: PlacedBox = { type: box.type, label: box.label, signer: box.signer, page: r.page, x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    if (box.value !== undefined) {
      print(page, font, box.value, box.label, r, x, y);
      done.printed = box.value;
    } else {
      const base = box.label.replace(/\./g, " ").trim() || box.type;
      let name = base;
      for (let i = 2; names.has(name); i++) name = `${base} ${i}`;
      names.add(name);
      const required = box.required ?? box.type !== "checkbox";
      if (box.type === "signature" || box.type === "initials") {
        addSignature(doc, page, name, box.label, [x, y, x + r.width, y + r.height], required);
      } else {
        const field = box.type === "checkbox" ? form.createCheckBox(name) : form.createTextField(name);
        field.addToPage(page, { x, y, width: r.width, height: r.height, borderWidth: box.type === "checkbox" ? 1 : 0, ...(box.type === "checkbox" ? {} : { font }) });
        if (required) field.enableRequired();
        field.acroField.dict.set(PDFName.of("TU"), PDFHexString.fromText(box.label));
      }
    }
    placed.push(done);
  }
  return { pdf: await doc.save(), placed, warnings };
}
