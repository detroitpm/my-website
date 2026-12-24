# dochub-boxes-mcp

MCP connector that puts signature, initials, date, text and checkbox boxes into a PDF, so the boxes are already there when the PDF is uploaded to DocHub.

DocHub's own connector can fill, assign and send boxes but can't create them. This one creates them as standard PDF form fields in the file itself. It does not sign in to DocHub or use DocHub's private web calls, because DocHub's terms (section 5.2) don't allow that.

## Tools
- `find_text` — where words sit on the page, to choose spots
- `add_boxes` — place boxes next to words ("right of `Tenant Signature:`") or at exact spots; returns the finished PDF and warns about covered words and overlaps
- `save_template`, `list_templates`, `use_template` — keep a PDF with its boxes and reuse it with names, addresses and amounts printed in

## From PDF to signature
1. `add_boxes` or `use_template` here.
2. Upload the PDF to DocHub.
3. In DocHub's connector: list form fields, create the sign request as a draft, assign each box to its signer, send.

## Limits
- Whether DocHub turns every box type into its own kind of field on upload still has to be confirmed with a test upload.
- Date boxes are text boxes the signer types in, not DocHub's automatic date.
- Initials are a small signature box.
- Templates live in this connector. Turning a document into a DocHub template is still a click in DocHub.
- It can't add boxes to a document in place in DocHub. Get the PDF, add the boxes, upload it as a new document.
- Password-protected PDFs and pages stored sideways are refused. Scanned pages need exact spots, since they have no words to search.

## Run
```
npm install && npm test
node dist/cli.js mcp     # local
node dist/cli.js serve   # hosted on Railway
```
Hosted settings: `MCP_SECRET` (24+ random characters; the connector URL is `https://<host>/mcp/<MCP_SECRET>`), a domain, and `DATA_DIR` pointing at a volume so templates survive a redeploy. Finished PDFs are kept in memory and their links expire after an hour.
