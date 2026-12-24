import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { addBoxes, BOX_TYPES, findText, readLines, type Box, type Result } from "./boxes.js";
import { deliver, getPdf, listTemplates, loadTemplate, saveTemplate } from "./files.js";

const INSTRUCTIONS = `Puts signature, initials, date, text and checkbox boxes into a PDF before it goes to DocHub. It never signs in to DocHub and never contacts signers.
Order of work: find_text to see where the words are, add_boxes (or use_template), look at the finished PDF, then upload it to DocHub.
After the upload, use DocHub's own connector: list the form fields (each box's label is its field title), create the sign request as a draft with the signers, assign each box to its signer, and send only on the user's yes.
Fix every warning about covered words or overlapping boxes before uploading.`;

const text = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(o, null, 2) }] });
const run = async (fn: () => Promise<unknown>) => {
  try { return text(await fn()); } catch (e: any) { return { isError: true, ...text({ error: String(e?.message ?? e) }) }; }
};

const boxSchema = z.object({
  type: z.enum(BOX_TYPES).describe("initials uses a small signature box"),
  label: z.string().min(1).max(100).describe('Name of the box, e.g. "Tenant signature". Give each box its own.'),
  signer: z.string().optional().describe('Who fills it, e.g. "Tenant"'),
  anchor: z.string().optional().describe('Words on the page to place the box against, e.g. "Tenant Signature:"'),
  occurrence: z.number().int().positive().optional().describe("Which match to use when the words appear more than once"),
  place: z.enum(["right", "above", "below", "on"]).optional().describe('Side of the words; default right. "on" covers them, for a line of underscores'),
  dx: z.number().optional().describe("Nudge right, in points (72 = 1 inch)"),
  dy: z.number().optional().describe("Nudge down, in points"),
  page: z.number().int().positive().optional(),
  x: z.number().optional().describe("Without an anchor: points from the left edge"),
  y: z.number().optional().describe("Without an anchor: points from the top edge"),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  required: z.boolean().optional().describe("Default true, except checkboxes"),
  value: z.string().optional().describe("Text and date boxes: print this on the page instead of leaving a box"),
});

export function buildServer(opts: { publicUrl?: string } = {}) {
  const hosted = Boolean(opts.publicUrl);
  const source = {
    pdf_url: z.url().optional().describe("https link to the PDF"),
    pdf_base64: z.string().optional().describe("The PDF itself, base64"),
    // Reading by path would expose the server's own files when hosted.
    ...(hosted ? {} : { pdf_path: z.string().optional().describe("Path of the PDF on this computer") }),
  };
  const finish = async (r: Result, title: string) => ({ ...(await deliver(r.pdf, title, opts.publicUrl)), boxes: r.placed, warnings: r.warnings });

  const server = new McpServer({ name: "dochub-boxes", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool("find_text", {
    description: "Find words in a PDF and get their page and position, to choose where boxes go. Leave query out to list every line.",
    inputSchema: { ...source, query: z.string().optional(), page: z.number().int().positive().optional() },
    annotations: { readOnlyHint: true },
  }, (a) => run(async () => {
    const { lines, pages } = await readLines(await getPdf(a));
    const size = pages.map((p, i) => ({ page: i + 1, width: Math.round(p.width), height: Math.round(p.height) }));
    const found = a.query
      ? findText(lines, a.query, a.page).map((h, i) => ({ occurrence: i + 1, page: h.page, line: h.text, x: Math.round(h.x), y: Math.round(h.y) }))
      : lines.filter((l) => !a.page || l[0].page === a.page).map((l) => ({ page: l[0].page, line: l.map((r) => r.text).join(" ").replace(/\s+/g, " ").trim(), x: Math.round(l[0].x), y: Math.round(l[0].y) })).filter((l) => l.line);
    return { pages: size, found };
  }));

  server.registerTool("add_boxes", {
    description: "Put boxes on a PDF and get the finished PDF back, ready to upload to DocHub. Changes nothing in DocHub.",
    inputSchema: { ...source, title: z.string().describe("File name for the finished PDF"), boxes: z.array(boxSchema).min(1).max(200) },
  }, (a) => run(async () => finish(await addBoxes(await getPdf(a), a.boxes as Box[]), a.title)));

  server.registerTool("save_template", {
    description: "Save a PDF and its boxes under a name, to reuse with use_template. This template is kept by this connector, not in DocHub.",
    inputSchema: { ...source, name: z.string(), boxes: z.array(boxSchema).min(1).max(200), replace: z.boolean().optional() },
  }, (a) => run(async () => {
    const pdf = await getPdf(a);
    const r = await addBoxes(pdf, a.boxes as Box[]); // refuses to save boxes that don't fit
    await saveTemplate(a.name, pdf, a.boxes as Box[], a.replace ?? false);
    return { saved: a.name, boxes: r.placed, warnings: r.warnings };
  }));

  server.registerTool("list_templates", { description: "List saved templates and their boxes.", inputSchema: {}, annotations: { readOnlyHint: true } }, () => run(listTemplates));

  server.registerTool("use_template", {
    description: "Make a new PDF from a saved template, printing the given values on it and leaving the other boxes for the signers.",
    inputSchema: { name: z.string(), title: z.string().describe("File name for the new PDF"), values: z.record(z.string(), z.string()).optional().describe('Text to print, by box label, e.g. {"Tenant name": "Jane Doe"}') },
  }, (a) => run(async () => {
    const t = await loadTemplate(a.name);
    const values = a.values ?? {};
    const unknown = Object.keys(values).filter((k) => !t.boxes.some((b) => b.label === k));
    if (unknown.length) throw new Error(`"${t.name}" has no box labeled ${unknown.map((u) => `"${u}"`).join(", ")}. Its boxes: ${t.boxes.map((b) => b.label).join(", ")}`);
    return finish(await addBoxes(t.pdf, t.boxes.map((b) => (b.label in values ? { ...b, value: values[b.label] } : b))), a.title);
  }));

  return server;
}
