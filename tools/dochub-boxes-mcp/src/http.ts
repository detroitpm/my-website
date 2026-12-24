// Hosted mode (Railway): serves the connector over HTTPS so claude.ai can use it.
// The connector URL contains a secret key (MCP_SECRET); only people with the full URL can use it.

import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { takeLink } from "./files.js";
import { buildServer } from "./server.js";

const MAX_BODY = 36 * 1024 * 1024; // a 25 MB PDF as base64

export async function serve() {
  const secret = process.env.MCP_SECRET;
  if (!secret || secret.length < 24) throw new Error("Set MCP_SECRET (24+ random characters)");
  const port = Number(process.env.PORT ?? 3000);
  const publicUrl = (process.env.PUBLIC_URL ?? (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "")).replace(/\/$/, "");
  if (!publicUrl) throw new Error("Set PUBLIC_URL (Railway sets RAILWAY_PUBLIC_DOMAIN once the service has a domain)");

  createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/healthz") { res.writeHead(200).end("ok"); return; }
    const file = /^\/files\/([\w-]+)\//.exec(path);
    if (file && req.method === "GET") {
      const f = takeLink(file[1]);
      if (!f) { res.writeHead(404).end("This link has expired."); return; }
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${f.name}"`, "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }).end(f.pdf);
      return;
    }
    if (path !== `/mcp/${secret}`) { res.writeHead(404).end("not found"); return; }
    if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }).end(); return; }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) { res.writeHead(413, { Connection: "close" }).end("too large"); return; }
        chunks.push(c as Buffer);
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      const server = buildServer({ publicUrl }); // stateless: a fresh MCP server per request
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e: any) {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: String(e?.message ?? e) }, id: null }));
    }
  }).listen(port, () => console.log(`dochub-boxes-mcp listening on :${port}`));
}
