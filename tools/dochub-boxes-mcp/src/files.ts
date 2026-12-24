// Gets PDFs in, and hands finished ones back.

import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Box } from "./boxes.js";

const MAX_BYTES = 25 * 1024 * 1024;
const LINK_MINUTES = 60;
export const DATA_DIR = process.env.DATA_DIR ?? join(homedir(), ".config", "dochub-boxes-mcp");

const blocked = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) blocked.addSubnet(net, bits, "ipv6");
const isPrivate = (a: string) => {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a)?.[1] ?? a;
  return blocked.check(v4, isIP(v4) === 4 ? "ipv4" : "ipv6");
};

function checkPdf(b: Buffer): Uint8Array {
  if (b.length > MAX_BYTES) throw new Error("That file is over 25 MB.");
  if (!b.subarray(0, 1024).includes("%PDF-")) throw new Error("That file isn't a PDF.");
  return new Uint8Array(b);
}

/** Downloads a PDF. Only public https addresses, so a link can't reach the server's own network. */
async function download(link: string): Promise<Uint8Array> {
  let url = new URL(link);
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:") throw new Error("The PDF link must start with https://");
    for (const { address } of await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true })) if (isPrivate(address)) throw new Error("That link points to a private network address.");
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(60_000) });
    const next = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && next) { url = new URL(next, url); continue; }
    if (!res.ok) throw new Error(`The PDF link answered ${res.status}. It may have expired.`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of res.body as any) { size += c.length; if (size > MAX_BYTES) throw new Error("That file is over 25 MB."); chunks.push(c); }
    return checkPdf(Buffer.concat(chunks));
  }
  throw new Error("The PDF link redirects too many times.");
}

export async function getPdf(src: { pdf_url?: string; pdf_base64?: string; pdf_path?: string }): Promise<Uint8Array> {
  if (src.pdf_url) return download(src.pdf_url);
  if (src.pdf_base64) return checkPdf(Buffer.from(src.pdf_base64, "base64"));
  if (src.pdf_path) return checkPdf(await readFile(src.pdf_path));
  throw new Error("Give the PDF as a link or as base64.");
}

// Finished PDFs, held in memory and handed out through a private link that expires.
const links = new Map<string, { pdf: Uint8Array; name: string; until: number }>();

export function takeLink(token: string) {
  const f = links.get(token);
  return f && f.until > Date.now() ? f : undefined;
}

const safeName = (n: string) => n.replace(/\.pdf$/i, "").replace(/[^\w .()-]+/g, " ").trim().slice(0, 100) || "document";

/** Hosted: a one-hour link. Local: a file in the data folder. */
export async function deliver(pdf: Uint8Array, title: string, publicUrl?: string): Promise<Record<string, string>> {
  const name = `${safeName(title)}.pdf`;
  if (!publicUrl) {
    const dir = join(DATA_DIR, "out");
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, pdf);
    return { file: path };
  }
  for (const [k, f] of links) if (f.until <= Date.now()) links.delete(k);
  const token = randomBytes(24).toString("base64url");
  links.set(token, { pdf, name, until: Date.now() + LINK_MINUTES * 60_000 });
  return { download_url: `${publicUrl}/files/${token}/${encodeURIComponent(name)}`, expires: `in ${LINK_MINUTES} minutes` };
}

// Templates: the clean PDF plus where its boxes go.
const DIR = join(DATA_DIR, "templates");
const key = (name: string) => {
  const k = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
  if (!k) throw new Error("The template needs a name with letters or numbers.");
  return k;
};

export async function saveTemplate(name: string, pdf: Uint8Array, boxes: Box[], replace: boolean) {
  await mkdir(DIR, { recursive: true });
  try {
    await writeFile(join(DIR, `${key(name)}.json`), JSON.stringify({ name, boxes, pdf: Buffer.from(pdf).toString("base64") }), { flag: replace ? "w" : "wx", mode: 0o600 });
  } catch (e: any) {
    if (e.code === "EEXIST") throw new Error(`A template named "${name}" is already saved. Set replace to true to overwrite it.`);
    throw e;
  }
}

export async function loadTemplate(name: string): Promise<{ name: string; boxes: Box[]; pdf: Uint8Array }> {
  try {
    const t = JSON.parse(await readFile(join(DIR, `${key(name)}.json`), "utf8"));
    return { ...t, pdf: new Uint8Array(Buffer.from(t.pdf, "base64")) };
  } catch (e: any) {
    if (e.code === "ENOENT") throw new Error(`No template named "${name}".`);
    throw e;
  }
}

export async function listTemplates() {
  const files = await readdir(DIR).catch(() => [] as string[]);
  return Promise.all(files.filter((f) => f.endsWith(".json")).map(async (f) => {
    const t = JSON.parse(await readFile(join(DIR, f), "utf8"));
    return { name: t.name as string, boxes: (t.boxes as Box[]).map((b) => ({ label: b.label, type: b.type, signer: b.signer })) };
  }));
}
