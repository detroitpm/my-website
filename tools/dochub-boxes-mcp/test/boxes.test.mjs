import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "dhb-"));
process.env.MCP_SECRET = "test-secret-test-secret-test";
process.env.PORT = "38917";
process.env.PUBLIC_URL = "http://127.0.0.1:38917";
const { addBoxes, findText, readLines } = await import("../dist/boxes.js");
const { getPdf } = await import("../dist/files.js");

async function sample(crop) {
  const d = await PDFDocument.create();
  const p = d.addPage([612, 792]);
  const f = await d.embedFont(StandardFonts.Helvetica);
  if (crop) p.setCropBox(20, 30, 560, 720);
  p.drawText("Tenant Name: ____________________", { x: 72, y: 600, size: 11, font: f });
  p.drawText("Tenant Signature:", { x: 72, y: 300, size: 11, font: f });
  p.drawText("Date:", { x: 380, y: 300, size: 11, font: f });
  p.drawText("Landlord Signature:", { x: 72, y: 200, size: 11, font: f });
  p.drawText("Date:", { x: 380, y: 200, size: 11, font: f });
  return d.save();
}
const boxes = [
  { type: "text", label: "Tenant name", anchor: "____________________", place: "on" },
  { type: "signature", label: "Tenant signature", signer: "Tenant", anchor: "tenant signature:" },
  { type: "date", label: "Tenant date", signer: "Tenant", anchor: "Date:", occurrence: 1 },
  { type: "initials", label: "Tenant initials", page: 1, x: 500, y: 700 },
  { type: "checkbox", label: "Has pets", page: 1, x: 72, y: 400 },
];
const widget = (d, i) => d.getForm().acroForm.getAllFields()[i][0];

test("writes real form fields of the right kind, next to their words", async () => {
  const r = await addBoxes(await sample(), boxes);
  assert.deepEqual(r.warnings, []);
  const d = await PDFDocument.load(r.pdf);
  assert.deepEqual(d.getForm().acroForm.getAllFields().map(([f]) => f.dict.get(PDFName.of("FT")).toString()), ["/Tx", "/Sig", "/Tx", "/Sig", "/Btn"]);
  const line = widget(d, 0).getWidgets()[0].getRectangle(); // starts where the underscores do, not on "Tenant Name:"
  assert.ok(Math.abs(line.x - 144.8) < 1.5, JSON.stringify(line));
  const sig = widget(d, 1).getWidgets()[0].getRectangle();
  assert.ok(sig.x > 160 && sig.x < 175 && Math.abs(sig.y - 298) < 1, JSON.stringify(sig));
  assert.equal(widget(d, 1).dict.get(PDFName.of("TU")).decodeText(), "Tenant signature");
  assert.equal(widget(d, 1).dict.get(PDFName.of("Ff")).asNumber(), 2);
});

test("positions hold on a cropped page", async () => {
  const d = await PDFDocument.load((await addBoxes(await sample(true), [boxes[1]])).pdf);
  assert.ok(Math.abs(widget(d, 0).getWidgets()[0].getRectangle().y - 298) < 1);
});

test("printed values become page text, not boxes", async () => {
  const r = await addBoxes(await sample(), [{ ...boxes[0], value: "Jane Doe" }]);
  assert.equal((await PDFDocument.load(r.pdf)).getForm().getFields().length, 0);
  assert.equal(findText((await readLines(r.pdf)).lines, "Jane Doe").length, 1);
});

test("refuses what it can't place, and warns about covered words", async () => {
  const pdf = await sample();
  await assert.rejects(addBoxes(pdf, [{ type: "date", label: "D", anchor: "Date:" }]), /appears 2 times/);
  await assert.rejects(addBoxes(pdf, [{ type: "signature", label: "S", anchor: "Buyer" }]), /couldn't find/);
  await assert.rejects(addBoxes(pdf, [{ type: "signature", label: "S", page: 1, x: 500, y: 10 }]), /run off page/);
  await assert.rejects(addBoxes(pdf, [{ type: "signature", label: "S", page: 9, x: 5, y: 10 }]), /no page 9/);
  await assert.rejects(addBoxes(pdf, [{ ...boxes[0], value: "漢字" }]), /can't print/);
  const covered = await addBoxes(pdf, [{ type: "signature", label: "S", anchor: "Tenant Signature:", place: "on", width: 100 }]);
  assert.match(covered.warnings[0], /covers the words/);
  const twice = await addBoxes(pdf, [boxes[1], { ...boxes[1], label: "Again" }]);
  assert.match(twice.warnings[0], /overlaps/);
});

test("won't fetch private addresses or non-PDFs", async () => {
  await assert.rejects(getPdf({ pdf_url: "http://example.com/a.pdf" }), /https/);
  for (const h of ["127.0.0.1", "169.254.169.254", "[::1]", "[::ffff:10.0.0.1]"]) await assert.rejects(getPdf({ pdf_url: `https://${h}/a.pdf` }), /private network/, h);
  await assert.rejects(getPdf({ pdf_base64: Buffer.from("hello").toString("base64") }), /isn't a PDF/);
});

test("the hosted connector works end to end", async (t) => {
  const { serve } = await import("../dist/http.js");
  await serve();
  t.after(() => setImmediate(() => process.exit()));
  const call = async (name, args, secret = process.env.MCP_SECRET) => {
    const res = await fetch(`${process.env.PUBLIC_URL}/mcp/${secret}`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    if (!res.ok) return res.status;
    const { result } = await res.json();
    return JSON.parse(result.content[0].text);
  };
  for (let i = 0; i < 20 && !(await fetch(`${process.env.PUBLIC_URL}/healthz`).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(await call("list_templates", {}, "wrong"), 404);
  const pdf_base64 = Buffer.from(await sample()).toString("base64");
  assert.equal((await call("find_text", { pdf_base64, query: "date:" })).found.length, 2);
  assert.equal((await call("save_template", { pdf_base64, name: "Lease", boxes })).saved, "Lease");
  assert.match((await call("save_template", { pdf_base64, name: "Lease", boxes })).error, /already saved/);
  assert.match((await call("use_template", { name: "Lease", title: "x", values: { Nope: "1" } })).error, /no box labeled/);
  const made = await call("use_template", { name: "Lease", title: "Jane's lease", values: { "Tenant name": "Jane Doe" } });
  const res = await fetch(made.download_url);
  const out = await PDFDocument.load(await res.arrayBuffer());
  assert.equal(out.getForm().acroForm.getAllFields().length, 4);
  assert.equal((await fetch(`${process.env.PUBLIC_URL}/files/bad/x.pdf`)).status, 404);
  assert.match((await call("add_boxes", { pdf_path: "/etc/passwd", title: "x", boxes })).error, /Give the PDF/);
});
