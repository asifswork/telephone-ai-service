(() => {
  const qs = (id) => document.getElementById(id);

  const tokenInput = qs('token');
  const saveBtn = qs('saveToken');
  const statusEl = qs('status');
  const statsEl = qs('stats');
  const resourcesEl = qs('resources');
  const sessionsEl = qs('sessions');
  const eventsEl = qs('events');
  const modelInput = qs('model');
  const languageInput = qs('language');
  const setModelBtn = qs('setModel');
  const modelStatus = qs('modelStatus');

  const storedToken = localStorage.getItem('mrcp_admin_token') || '';
  tokenInput.value = storedToken;

  saveBtn.addEventListener('click', () => {
    localStorage.setItem('mrcp_admin_token', tokenInput.value.trim());
    modelStatus.textContent = 'Token saved';
    setTimeout(() => (modelStatus.textContent = ''), 1500);
    connectWs();
  });

  function headers() {
    const token = (tokenInput.value || '').trim();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  async function api(path, options = {}) {
    const opts = {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...headers(),
        ...(options.headers || {})
      }
    };
    const res = await fetch(path, opts);
    if (!res.ok) {
      const msg = await res.text();
      throw new Error(msg || res.statusText);
    }
    return res.json();
  }

  function fmtMs(ms) {
    if (ms == null) return '-';
    if (ms < 1000) return `${ms}ms`;
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    if (h) return `${h}h ${m % 60}m`;
    if (m) return `${m}m ${s % 60}s`;
    return `${s}s`;
  }

  function fmtBytes(b) {
    if (b == null) return '-';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let v = b;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v.toFixed(1)} ${units[i]}`;
  }

  function renderStats(s) {
    const rows = [
      ['Active Sessions', s.activeSessions],
      ['Total Sessions', s.totalSessions],
      ['Active Calls', s.activeCalls],
      ['Total Calls', s.totalCalls],
      ['Active Connections', s.activeConnections],
      ['Total Connections', s.totalConnections],
      ['Errors', s.errors],
      ['Uptime', fmtMs(s.uptimeMs)]
    ];
    statsEl.innerHTML = rows.map(([k, v]) => `<div><strong>${k}:</strong> ${v}</div>`).join('');
  }

  function renderResources(r) {
    const rows = [
      ['Load Avg', (r.loadAvg || []).map(x => x.toFixed(2)).join(', ')],
      ['RSS', fmtBytes(r.memory?.rss)],
      ['Heap Used', fmtBytes(r.memory?.heapUsed)],
      ['Heap Total', fmtBytes(r.memory?.heapTotal)],
      ['Event Loop p99', `${r.eventLoopDelayMs?.p99 || 0}ms`]
    ];
    resourcesEl.innerHTML = rows.map(([k, v]) => `<div><strong>${k}:</strong> ${v}</div>`).join('');
  }

  function renderSessions(list) {
    if (!Array.isArray(list)) return;
    sessionsEl.innerHTML = list.map(s => {
      const dur = s.durationMs ? fmtMs(s.durationMs) : fmtMs(Date.now() - (s.startTime || Date.now()));
      const action = s.status === 'active'
        ? `<button data-uuid="${s.uuid}">Terminate</button>`
        : '';
      return `
        <tr>
          <td>${s.uuid}</td>
          <td>${s.traceId || '-'}</td>
          <td>${s.status}</td>
          <td>${s.resource || '-'}</td>
          <td>${s.peer || '-'}</td>
          <td>${s.codec || '-'}</td>
          <td>${s.language || '-'}</td>
          <td>${s.model || '-'}</td>
          <td>${dur}</td>
          <td>${action}</td>
        </tr>
      `;
    }).join('');

    sessionsEl.querySelectorAll('button[data-uuid]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const uuid = btn.getAttribute('data-uuid');
        try {
          await api(`/api/sessions/${uuid}/terminate`, { method: 'POST' });
        } catch (err) {
          alert(`Failed to terminate: ${err.message}`);
        }
      });
    });
  }

  async function refresh() {
    try {
      const [stats, resources, sessions] = await Promise.all([
        api('/api/stats'),
        api('/api/resources'),
        api('/api/sessions')
      ]);
      renderStats(stats);
      renderResources(resources);
      renderSessions(sessions);
      statusEl.textContent = 'online';
    } catch (err) {
      statusEl.textContent = 'offline';
    }
  }

  setModelBtn.addEventListener('click', async () => {
    modelStatus.textContent = '';
    try {
      const res = await api('/api/asr/model', {
        method: 'POST',
        body: JSON.stringify({ model: modelInput.value, language: languageInput.value })
      });
      modelStatus.textContent = `Updated: ${res.model}`;
    } catch (err) {
      modelStatus.textContent = `Error: ${err.message}`;
    }
  });

  let ws;
  function connectWs() {
    if (ws) try { ws.close(); } catch {}
    const token = (tokenInput.value || '').trim();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/ws/events${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    ws = new WebSocket(url);
    ws.onopen = () => { statusEl.textContent = 'online'; };
    ws.onmessage = (evt) => {
      try {
        const e = JSON.parse(evt.data);
        const trace = e.data?.traceId ? ` (${e.data.traceId})` : '';
        const line = `[${new Date(e.ts).toLocaleTimeString()}] ${e.type}${trace}`;
        const el = document.createElement('div');
        el.textContent = line;
        eventsEl.prepend(el);
        const kids = eventsEl.querySelectorAll('div');
        if (kids.length > 200) kids[kids.length - 1].remove();
      } catch {}
    };
    ws.onclose = () => { statusEl.textContent = 'offline'; };
  }

  refresh();
  setInterval(refresh, 2000);
  connectWs();
})();
