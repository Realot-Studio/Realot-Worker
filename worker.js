// Blendr relay: a tiny Cloudflare Worker that lets Claude (on the web) talk to your Blendr Studio tab.
// Claude  --HTTPS-->  /s/<secret>/mcp   -->  this Worker  --WebSocket-->  your open editor tab
// The long random <secret> in the URL is the only key, so keep the URL private.
//
// Editor <-> Worker WebSocket protocol (JSON text frames, see src/mcp/relay-client.js in the editor):
//   editor -> worker  {t:'hello', name, tools, instructions}      sent on every (re)connect
//   worker -> editor  {t:'call', id, method:'tools/call', params:{name, arguments}}
//   editor -> worker  {t:'res', id, result}  |  {t:'err', id, error}
//   editor -> worker  'ping' (text)  ->  worker auto-replies 'pong' without waking the Durable Object

import CATALOGUE from './Blendr-Studio-MCP-160-Tool-Schemas.json';

const INSTRUCTIONS = "These tools control the live Blendr Studio editor connected to this server. To discover every mounted control\u2014including hidden workspace tabs, inspector fields, toolbar buttons, menu actions, timeline and graph controls\u2014call studio.get_ui_inventory and ui.list_controls. Use returned stable control IDs with ui.inspect_control, ui.set_control and ui.click_control; re-run the inventory after changing the selected object because inspector controls depend on object type. The graph has dedicated graph.list_curves, graph.evaluate_curve, graph.add_keyframe, graph.update_keyframe, graph.set_interpolation, graph.delete_keyframe and graph.delete_curve tools. Domain tools expose persistent engine operations even where no widget is mounted. For asset discovery, search Poly Haven HDRIs/models/PBR textures or Sketchfab downloadable models, then call library.preview_thumbnail with thumbnailUrl to return an actual image block for visual inspection before import. Use library.get_polyhaven_files / library.get_polyhaven_asset to compare formats and resolutions. Poly Haven models/HDRIs/textures are CC0; Sketchfab model-page imports require a user OAuth2 download token and creator-enabled downloadable access. Build scenes with modeling, rigging, animation, lighting, film looks, sequencer, audio and render tools. Use render.storyboard / render.capture_frame to inspect visuals and render.export_video to export the movie.";
const CALL_TIMEOUT_MS = 300000;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-expose-headers': 'Mcp-Session-Id, Mcp-Protocol-Version',
};
const UA = 'BlendrStudio/1.3 (3D movie-making editor; Poly Haven and Sketchfab asset browser)';

function json(body, status, extra) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json' }, CORS, extra || {}),
  });
}

// ---- Poly Haven API proxy (browsers cannot set the User-Agent Poly Haven asks for) ----
async function polyHaven(url) {
  let upstream;
  if (url.pathname === '/proxy/polyhaven/assets') {
    const type = url.searchParams.get('t') || 'all';
    if (!['all', 'models', 'hdris', 'textures'].includes(type)) return json({ error: 'Asset type must be all, models, hdris or textures.' }, 400);
    upstream = `https://api.polyhaven.com/assets?t=${encodeURIComponent(type)}`;
  } else {
    const id = decodeURIComponent(url.pathname.slice('/proxy/polyhaven/files/'.length));
    if (!/^[a-z0-9_-]{1,100}$/i.test(id)) return json({ error: 'Invalid Poly Haven asset ID.' }, 400);
    upstream = `https://api.polyhaven.com/files/${encodeURIComponent(id)}`;
  }
  try {
    const r = await fetch(upstream, { headers: { Accept: 'application/json', 'User-Agent': UA }, cf: { cacheTtl: 600, cacheEverything: true } });
    if (!r.ok) return json({ error: `Poly Haven API returned ${r.status}.` }, r.status);
    return json(await r.json());
  } catch (e) { return json({ error: `Poly Haven API proxy failed: ${String((e && e.message) || e)}` }, 502); }
}

// ---- library.preview_thumbnail runs here (the editor tab would hit CORS on these CDNs) ----
function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
async function previewThumbnail(args) {
  let u;
  try { u = new URL(String(args.thumbnailUrl || '')); } catch (e) { throw new Error('Provide a valid thumbnail URL returned by a library search.'); }
  const allowed = new Set(['cdn.polyhaven.com', 'media.sketchfab.com', 'media-cdn.sketchfab.com', 'static.sketchfab.com', 'sketchfab.com', 'www.sketchfab.com', 'sketchfab-prod-media.s3.amazonaws.com']);
  const okHost = t => t.protocol === 'https:' && allowed.has(t.hostname.toLowerCase());
  if (!okHost(u)) throw new Error('Thumbnail preview only accepts HTTPS images hosted by the Poly Haven or Sketchfab asset CDNs.');
  let r;
  for (let hops = 0; hops <= 4; hops++) {
    r = await fetch(u.href, { redirect: 'manual', headers: { 'User-Agent': UA } });
    if (![301, 302, 303, 307, 308].includes(r.status)) break;
    const loc = r.headers.get('location');
    if (!loc || hops === 4) throw new Error('Thumbnail redirect chain was invalid or too long.');
    u = new URL(loc, u);
    if (!okHost(u)) throw new Error('Thumbnail redirected outside the approved Poly Haven / Sketchfab image hosts.');
  }
  if (!r || !r.ok) throw new Error(`Thumbnail download failed (${r ? r.status : 'network error'}).`);
  const mime = (r.headers.get('content-type') || '').split(';')[0].toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(mime)) throw new Error(`The supplied thumbnail did not return a supported image (received ${mime || 'unknown type'}).`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (!bytes.length) throw new Error('Thumbnail image was empty.');
  if (bytes.length > 12 * 1024 * 1024) throw new Error('Thumbnail exceeds the 12 MB image limit.');
  return { content: [{ type: 'image', data: toBase64(bytes), mimeType: mime }, { type: 'text', text: args.name || 'Library asset thumbnail' }] };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method === 'GET' && (url.pathname === '/proxy/polyhaven/assets' || url.pathname.startsWith('/proxy/polyhaven/files/'))) return polyHaven(url);
    const m = url.pathname.match(/^\/s\/([A-Za-z0-9_-]{16,64})\/(mcp|ws)$/);
    if (!m) {
      if (url.pathname === '/health') return json({ ok: true, relay: true, name: 'Blendr relay', version: '2.1.0', tools: CATALOGUE.length, polyhavenProxy: true });
      if (url.pathname === '/') {
        return new Response('Blendr relay is running. Open Blendr Studio, go to the MCP tab and paste this address.', { headers: Object.assign({ 'content-type': 'text/plain' }, CORS) });
      }
      return json({ error: 'not found' }, 404); // also answers Claude's OAuth probes: no login needed
    }
    if (!env.RELAY) return json({ error: 'Durable Object binding RELAY is missing. See setup steps.' }, 500);
    const stub = env.RELAY.get(env.RELAY.idFromName(m[1]));
    return stub.fetch(request);
  },
};

export class Relay {
  constructor(state) {
    this.state = state;
    this.pending = new Map();
    try { state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch (e) {}
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/ws')) {
      if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
      for (const old of this.state.getWebSockets()) {
        this.failPending(old, new Error('Another Blendr Studio tab took over this connection. Try again.'));
        try { old.close(1000, 'replaced'); } catch (e) {}
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return this.mcp(request);
  }

  async webSocketMessage(ws, message) {
    let m;
    try { m = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') {
      await this.state.storage.put('hello', { tools: Array.isArray(m.tools) ? m.tools : [], instructions: typeof m.instructions === 'string' ? m.instructions : '', name: m.name || 'blendr-studio', at: Date.now() });
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.t === 'res') p.resolve(m.result); else p.reject(new Error(m.error || 'editor error'));
  }

  failPending(ws, err) {
    for (const [id, p] of this.pending) {
      if (p.ws !== ws) continue;
      this.pending.delete(id); clearTimeout(p.timer); p.reject(err);
    }
  }

  async webSocketClose(ws) {
    this.failPending(ws, new Error('The Blendr Studio tab disconnected before this call finished.'));
    try { ws.close(); } catch (e) {}
  }
  async webSocketError(ws) { await this.webSocketClose(ws); }

  liveSocket() {
    const open = this.state.getWebSockets().filter(s => s.readyState === undefined || s.readyState === 1);
    return open[open.length - 1] || null; // newest connection wins
  }

  call(method, params) {
    const ws = this.liveSocket();
    if (!ws) return Promise.reject(new Error('NOT_CONNECTED'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('The editor did not answer in time')); }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, ws });
      try { ws.send(JSON.stringify({ t: 'call', id, method, params })); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  async handle(msg, hello) {
    if (!msg || typeof msg !== 'object') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    if (typeof msg.method !== 'string') {
      if ('result' in msg || 'error' in msg || msg.id === undefined || msg.id === null) return null; // a client response / junk: nothing to answer
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } };
    }
    const id = msg.id, method = msg.method, params = msg.params || {};
    if (id === undefined || id === null) return null; // notification
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const bad = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    const tools = hello && hello.tools && hello.tools.length ? hello.tools : CATALOGUE;
    const instructions = (hello && hello.instructions) || INSTRUCTIONS;
    if (method === 'initialize') {
      return ok({
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: { listChanged: false }, resources: {} },
        serverInfo: { name: 'blendr-studio', version: '2.1.0' },
        instructions,
      });
    }
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools });
    if (method === 'prompts/list') return ok({ prompts: [] });
    if (method === 'resources/list') return ok({ resources: [{ uri: 'blendr://api', name: 'Blendr API guide', mimeType: 'text/plain' }] });
    if (method === 'resources/templates/list') return ok({ resourceTemplates: [] });
    if (method === 'resources/read') {
      if (params.uri !== 'blendr://api') return bad(-32602, `Unknown resource: ${params.uri}`);
      return ok({ contents: [{ uri: 'blendr://api', mimeType: 'text/plain', text: instructions }] });
    }
    if (method === 'tools/call') {
      const name = params.name;
      if (!tools.some(t => t.name === name)) return ok({ isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] });
      if (name === 'library.preview_thumbnail') {
        try { return ok(await previewThumbnail(params.arguments || {})); }
        catch (e) { return ok({ isError: true, content: [{ type: 'text', text: String((e && e.message) || e) }] }); }
      }
    }
    try {
      return ok(await this.call(method, params));
    } catch (e) {
      if (String(e.message) === 'NOT_CONNECTED') {
        if (method === 'tools/call') return ok({ isError: true, content: [{ type: 'text', text: 'The Blendr Studio tab is not connected. Ask the user to open Blendr Studio, go to the MCP tab and press Connect, then try again.' }] });
        return bad(-32000, 'Blendr Studio tab is not connected');
      }
      return method === 'tools/call' ? ok({ isError: true, content: [{ type: 'text', text: String(e.message || e) }] }) : bad(-32603, String(e.message || e));
    }
  }

  async mcp(request) {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: CORS });
    let body;
    try { body = await request.json(); } catch (e) { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const hello = await this.state.storage.get('hello');
    const list = Array.isArray(body) ? body : [body];
    const out = (await Promise.all(list.map(msg => this.handle(msg, hello)))).filter(Boolean);
    if (!out.length) return new Response(null, { status: 202, headers: CORS });
    return json(Array.isArray(body) ? out : out[0]);
  }
}
