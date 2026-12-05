// Blendr relay: a tiny Cloudflare Worker that lets Claude (on the web) talk to your Blendr Studio tab.
// Claude  --HTTPS-->  /s/<secret>/mcp   -->  this Worker  --WebSocket-->  your open editor tab
// The long random <secret> in the URL is the only key, so keep the URL private.

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
  'access-control-allow-headers': '*',
};

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json' }, CORS),
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const m = url.pathname.match(/^\/s\/([A-Za-z0-9_-]{16,64})\/(mcp|ws)$/);
    if (!m) {
      if (url.pathname === '/' || url.pathname === '/health') {
        return new Response('Blendr relay is running. Open Blendr Studio, go to the MCP tab and paste this address.', { headers: Object.assign({ 'content-type': 'text/plain' }, CORS) });
      }
      return json({ error: 'not found' }, 404); // also answers Claude\'s OAuth probes: no login needed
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
      for (const old of this.state.getWebSockets()) { try { old.close(1000, 'replaced'); } catch (e) {} }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return this.mcp(request);
  }

  async webSocketMessage(ws, message) {
    let m;
    try { m = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); } catch (e) { return; }
    if (m.t === 'hello') { await this.state.storage.put('hello', { tools: m.tools || [], instructions: m.instructions || '', name: m.name || 'blendr-studio', at: Date.now() }); return; }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.t === 'res') p.resolve(m.result); else p.reject(new Error(m.error || 'editor error'));
  }

  async webSocketClose(ws) { try { ws.close(); } catch (e) {} }
  async webSocketError(ws) { try { ws.close(); } catch (e) {} }

  call(method, params) {
    const sockets = this.state.getWebSockets();
    if (!sockets.length) return Promise.reject(new Error('NOT_CONNECTED'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('The editor did not answer in time')); }, 170000);
      this.pending.set(id, { resolve, reject, timer });
      try { sockets[0].send(JSON.stringify({ t: 'call', id, method, params })); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  async handle(msg, hello) {
    const id = msg.id, method = msg.method, params = msg.params || {};
    if (id === undefined || id === null) return null; // notification
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const bad = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (method === 'initialize') {
      return ok({
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: { listChanged: false }, resources: {} },
        serverInfo: { name: 'blendr-studio', version: '2.0.0' },
        instructions: (hello && hello.instructions) || 'Blendr Studio: control a 3D movie editor. Open the editor tab first.',
      });
    }
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: (hello && hello.tools) || [] });
    if (method === 'prompts/list') return ok({ prompts: [] });
    if (method === 'resources/list') return ok({ resources: [{ uri: 'blendr://api', name: 'Blendr API guide', mimeType: 'text/plain' }] });
    if (method === 'resources/templates/list') return ok({ resourceTemplates: [] });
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
    if (request.method === 'GET' || request.method === 'DELETE') return new Response(null, { status: 405, headers: CORS });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: CORS });
    let body;
    try { body = await request.json(); } catch (e) { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const hello = await this.state.storage.get('hello');
    const list = Array.isArray(body) ? body : [body];
    const out = [];
    for (const msg of list) { const r = await this.handle(msg, hello); if (r) out.push(r); }
    if (!out.length) return new Response(null, { status: 202, headers: CORS });
    return json(Array.isArray(body) ? out : out[0]);
  }
}
