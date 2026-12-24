import { Controller, Get, Header, Redirect } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Public } from '../common/decorators/public.decorator';

const DEMO_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Live — Real-Time Dispatch & Tracking Console</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #0f172a; color: #e2e8f0; padding: 24px; }
    .wrap { max-width: 920px; margin: 0 auto; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 1.5rem; color: #f8fafc; }
    .links a { color: #38bdf8; text-decoration: none; margin-left: 14px; font-weight: 600; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 18px; margin-bottom: 16px; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
    input { flex: 1; min-width: 220px; padding: 10px 12px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
    button { padding: 10px 16px; border: 0; border-radius: 6px; font-weight: 600; cursor: pointer; background: #ef4444; color: #fff; }
    button.secondary { background: #334155; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 0.85rem; font-weight: 600; background: #334155; }
    .ok { background: #14532d; color: #86efac; }
    .err { background: #7f1d1d; color: #fca5a5; }
    pre { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 14px; overflow: auto; max-height: 360px; font-size: 0.85rem; line-height: 1.45; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Tomato Live — Dispatch & Tracking Console</h1>
      <div class="links">
        <a href="/health" target="_blank">/health</a>
        <a href="/docs" target="_blank">/docs (Swagger)</a>
      </div>
    </header>

    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <strong>System Health</strong>
        <span id="healthBadge" class="badge">Checking...</span>
      </div>
      <pre id="healthOut">Loading /health...</pre>
    </div>

    <div class="card">
      <strong style="display:block; margin-bottom:10px;">Live Order SSE Tracker (GET /api/orders/:id/track)</strong>
      <div class="row">
        <input id="orderId" placeholder="Order ID (e.g. ord_...)" />
        <input id="jwt" placeholder="Customer or Admin Bearer JWT" />
        <button id="connectBtn" onclick="startTracking()">Connect SSE</button>
        <button class="secondary" onclick="stopTracking()">Stop</button>
      </div>
      <pre id="streamOut">Enter an Order ID and JWT, then click Connect SSE to stream live status, rider coordinates, and ETA.</pre>
    </div>
  </div>

  <script>
    let controller = null;

    async function loadHealth() {
      const badge = document.getElementById('healthBadge');
      const out = document.getElementById('healthOut');
      try {
        const res = await fetch('/health');
        const data = await res.json();
        out.textContent = JSON.stringify(data, null, 2);
        badge.textContent = res.ok ? 'ONLINE' : 'DEGRADED';
        badge.className = 'badge ' + (res.ok ? 'ok' : 'err');
      } catch (e) {
        out.textContent = 'Health check failed: ' + e.message;
        badge.textContent = 'OFFLINE';
        badge.className = 'badge err';
      }
    }

    function stopTracking() {
      if (controller) {
        controller.abort();
        controller = null;
      }
    }

    async function startTracking() {
      stopTracking();
      const orderId = document.getElementById('orderId').value.trim();
      const token = document.getElementById('jwt').value.trim();
      const out = document.getElementById('streamOut');

      if (!orderId || !token) {
        out.textContent = 'Please provide both Order ID and Bearer JWT.';
        return;
      }

      controller = new AbortController();
      out.textContent = 'Connecting to /api/orders/' + orderId + '/track...\\n';

      try {
        const res = await fetch('/api/orders/' + encodeURIComponent(orderId) + '/track', {
          headers: { Authorization: 'Bearer ' + token, Accept: 'text/event-stream' },
          signal: controller.signal
        });

        if (!res.ok || !res.body) {
          out.textContent += 'HTTP ' + res.status + ': ' + (await res.text());
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          out.textContent += decoder.decode(chunk.value, { stream: true });
          out.scrollTop = out.scrollHeight;
        }
      } catch (e) {
        if (e.name !== 'AbortError') {
          out.textContent += '\\nStream error: ' + e.message;
        }
      }
    }

    loadHealth();
  </script>
</body>
</html>`;

@Public()
@Controller()
export class DemoController {
  @Get('/')
  @Redirect('/docs', 302)
  getRoot() {}

  @Get(['demo', 'demo/'])
  @Header('Content-Type', 'text/html; charset=utf-8')
  getDemo(): string {
    const candidates = [
      join(process.cwd(), 'public', 'demo.html'),
      join(process.cwd(), 'public', 'demo', 'index.html'),
      join(__dirname, '..', '..', 'public', 'demo.html'),
    ];

    for (const filePath of candidates) {
      if (existsSync(filePath)) {
        return readFileSync(filePath, 'utf8');
      }
    }

    return DEMO_HTML;
  }
}