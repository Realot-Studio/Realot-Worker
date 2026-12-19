# Blendr relay (Cloudflare Worker)

Lets Claude on the web control your open Blendr Studio tab.

    Claude --HTTPS--> /s/<secret>/mcp --> this Worker --WebSocket--> your Blendr Studio tab

## Setup
1. `npm i -g wrangler && wrangler login`
2. In this folder: `wrangler deploy`
3. Copy the `https://blendr-relay.<you>.workers.dev` address it prints.
4. Open Blendr Studio, go to the **MCP** tab, paste the address, press **Connect editor**.
   (The editor detects that it is a relay and creates a private secret for you.)
5. The MCP tab now shows `MCP endpoint: https://…/s/<secret>/mcp`. Add that as a custom connector in Claude.

## Good to know
- The secret is remembered by the editor, so reloading the page keeps the same endpoint. **New relay secret** in the MCP tab replaces it (the old URL stops working).
- Keep only ONE Blendr tab connected per secret. A second tab takes over; the first is told and does not fight back.
- The tool list is available to Claude even before the editor connects (a copy of all 160 tools is bundled in the Worker; the editor sends its own copy when it connects and that one wins).
- Renders/exports (WebM, PNG zip, .blendr) are too big to pass through the relay, so they are saved to the Downloads folder of the computer running the editor and Claude is told so. Single frames and storyboards come back to Claude as images.
- Tool calls run one at a time inside the editor. A call that takes longer than 5 minutes times out.
- The Worker also serves the Poly Haven API proxy and `library.preview_thumbnail`, so the Library tab and thumbnail previews work without the local Node server.
- `/health` returns JSON (`{"relay":true,…}`) and `/` returns a plain-text banner; the editor uses these to tell a relay from the local Node server.

Local testing: `wrangler dev` and paste `http://localhost:8787` into the MCP tab (use the local Node server on a different port).
