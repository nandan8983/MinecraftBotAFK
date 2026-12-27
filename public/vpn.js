(() => {
  const vpnBadge = document.getElementById('vpnBadge');
  const vpnStatusPill = document.getElementById('vpnStatusPill');
  const vpnPrereqBanner = document.getElementById('vpnPrereqBanner');
  const vpnLoginForm = document.getElementById('vpnLoginForm');
  const vpnPasswordInput = document.getElementById('vpnPasswordInput');
  const vpnAuthMsg = document.getElementById('vpnAuthMsg');
  const vpnLogoutBtn = document.getElementById('vpnLogoutBtn');
  const vpnControls = document.getElementById('vpnControls');

  const vpnStatState = document.getElementById('vpnStatState');
  const vpnStatIp = document.getElementById('vpnStatIp');
  const vpnStatDuration = document.getElementById('vpnStatDuration');
  const vpnStatData = document.getElementById('vpnStatData');
  const vpnStatRouting = document.getElementById('vpnStatRouting');
  const vpnStatDns = document.getElementById('vpnStatDns');

  const vpnServerSelect = document.getElementById('vpnServerSelect');
  const vpnConfirmFullRow = document.getElementById('vpnConfirmFullRow');
  const vpnConfirmFull = document.getElementById('vpnConfirmFull');
  const vpnConnectBtn = document.getElementById('vpnConnectBtn');
  const vpnDisconnectBtn = document.getElementById('vpnDisconnectBtn');
  const vpnRefreshIpBtn = document.getElementById('vpnRefreshIpBtn');
  const vpnDeleteServerBtn = document.getElementById('vpnDeleteServerBtn');
  const vpnActionMsg = document.getElementById('vpnActionMsg');
  const vpnLogBox = document.getElementById('vpnLogBox');

  const vpnAddForm = document.getElementById('vpnAddForm');
  const vpnName = document.getElementById('vpnName');
  const vpnRegion = document.getElementById('vpnRegion');
  const vpnEndpoint = document.getElementById('vpnEndpoint');
  const vpnClientAddress = document.getElementById('vpnClientAddress');
  const vpnServerPubKey = document.getElementById('vpnServerPubKey');
  const vpnClientPrivKey = document.getElementById('vpnClientPrivKey');
  const vpnDns = document.getElementById('vpnDns');
  const vpnPsk = document.getElementById('vpnPsk');
  const vpnRoutingMode = document.getElementById('vpnRoutingMode');
  const vpnAllowedIpsLabel = document.getElementById('vpnAllowedIpsLabel');
  const vpnAllowedIps = document.getElementById('vpnAllowedIps');
  const vpnFormMsg = document.getElementById('vpnFormMsg');

  let csrfToken = null;
  let authenticated = false;
  let servers = [];
  let currentStatus = null;
  let durationTickTimer = null;
  let vpnSocket = null;

  function connectVpnSocket() {
    if (vpnSocket || typeof io !== 'function') return;
    vpnSocket = io('/vpn', { withCredentials: true });
    vpnSocket.on('vpn:status', (st) => renderStatus(st));
    vpnSocket.on('vpn:log', (entry) => {
      if (authenticated) appendVpnLog(entry.level, entry.message, entry.time);
    });
  }

  function disconnectVpnSocket() {
    if (vpnSocket) {
      vpnSocket.disconnect();
      vpnSocket = null;
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = String(Math.floor(s / 3600)).padStart(2, '0');
    const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const rem = String(s % 60).padStart(2, '0');
    return `${h}:${m}:${rem}`;
  }

  function appendVpnLog(level, message, time) {
    const line = document.createElement('div');
    line.className = `log-line ${level || 'info'}`;
    const ts = time ? new Date(time).toLocaleTimeString() : new Date().toLocaleTimeString();
    line.textContent = `[${ts}] ${message}`;
    vpnLogBox.appendChild(line);
    while (vpnLogBox.children.length > 100) vpnLogBox.removeChild(vpnLogBox.firstChild);
    vpnLogBox.scrollTop = vpnLogBox.scrollHeight;
  }

  async function apiFetch(url, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (csrfToken && options.method && options.method !== 'GET') {
      headers['X-CSRF-Token'] = csrfToken;
    }
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers,
    });
    const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
    return { status: res.status, data };
  }

  function renderPrerequisites(prereqs, authConfigured) {
    const issues = [];
    if (authConfigured === false) {
      issues.push('Set VPN_ADMIN_PASSWORD (min 8 chars) in .env and restart the server to unlock VPN controls.');
    }
    if (prereqs && Array.isArray(prereqs.missing) && prereqs.missing.length > 0) {
      issues.push(...prereqs.missing);
    }
    if (issues.length === 0) {
      vpnPrereqBanner.hidden = true;
      vpnPrereqBanner.textContent = '';
      return;
    }
    vpnPrereqBanner.hidden = false;
    vpnPrereqBanner.innerHTML = '';
    const title = document.createElement('strong');
    title.textContent = 'Host Prerequisites Missing (Real WireGuard Required):';
    vpnPrereqBanner.appendChild(title);
    const list = document.createElement('ul');
    list.style.margin = '6px 0 0 18px';
    list.style.padding = '0';
    for (const item of issues) {
      const li = document.createElement('li');
      li.textContent = item;
      list.appendChild(li);
    }
    vpnPrereqBanner.appendChild(list);
  }

  function renderStatus(st) {
    if (!st) return;
    currentStatus = st;
    const state = st.state || 'disconnected';
    const label = state.charAt(0).toUpperCase() + state.slice(1);

    vpnStatusPill.className = `vpn-status-pill ${state}`;
    vpnStatusPill.textContent = label;
    if (vpnBadge) {
      vpnBadge.textContent = st.activeProfileName && state === 'connected'
        ? `VPN: ${st.activeProfileName}`
        : `VPN: ${label}`;
    }

    vpnStatState.textContent = label;
    vpnStatIp.textContent = st.publicIp || 'Not checked';
    vpnStatData.textContent = `${formatBytes(st.rxBytes)} / ${formatBytes(st.txBytes)}`;
    vpnStatRouting.textContent = st.routingMode ? `${st.routingMode.toUpperCase()}-tunnel` : '-';
    vpnStatDns.textContent = st.dns || '-';

    if (state === 'connected' && st.connectedAt) {
      const elapsed = Math.floor((Date.now() - Date.parse(st.connectedAt)) / 1000);
      vpnStatDuration.textContent = formatDuration(elapsed);
      if (!durationTickTimer) {
        durationTickTimer = setInterval(() => {
          if (currentStatus && currentStatus.state === 'connected' && currentStatus.connectedAt) {
            const sec = Math.floor((Date.now() - Date.parse(currentStatus.connectedAt)) / 1000);
            vpnStatDuration.textContent = formatDuration(sec);
          }
        }, 1000);
      }
    } else {
      vpnStatDuration.textContent = '00:00:00';
      if (durationTickTimer) {
        clearInterval(durationTickTimer);
        durationTickTimer = null;
      }
    }

    const prereqReady = Boolean(st.prerequisites && st.prerequisites.ready);
    vpnConnectBtn.disabled = state === 'connecting' || !vpnServerSelect.value || !prereqReady;
    vpnDisconnectBtn.disabled = state === 'disconnected';
  }

  function updateSelectedServerUI() {
    const selected = servers.find((s) => s.id === vpnServerSelect.value) || null;
    vpnDeleteServerBtn.disabled = !selected;
    if (selected && selected.routingMode === 'full') {
      vpnConfirmFullRow.hidden = false;
    } else {
      vpnConfirmFullRow.hidden = true;
      vpnConfirmFull.checked = false;
    }
    renderStatus(currentStatus);
  }

  function renderServerList() {
    const prev = vpnServerSelect.value;
    vpnServerSelect.innerHTML = '';
    if (servers.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '-- Add a WireGuard profile on the right --';
      vpnServerSelect.appendChild(opt);
    } else {
      for (const s of servers) {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = `${s.name} (${s.region || 'Custom'}) — ${s.endpoint} [${s.routingMode}]`;
        vpnServerSelect.appendChild(opt);
      }
      if (prev && servers.some((s) => s.id === prev)) {
        vpnServerSelect.value = prev;
      }
    }
    updateSelectedServerUI();
  }

  async function loadAuthenticatedData() {
    const [statusRes, serversRes] = await Promise.all([
      apiFetch('/api/vpn/status'),
      apiFetch('/api/vpn/servers'),
    ]);
    if (statusRes.data.ok) {
      renderPrerequisites(statusRes.data.prerequisites, true);
      renderStatus(statusRes.data.status);
      vpnLogBox.innerHTML = '';
      for (const l of statusRes.data.logs || []) {
        appendVpnLog(l.level, l.message, l.time);
      }
    }
    if (serversRes.data.ok) {
      servers = serversRes.data.servers || [];
      renderServerList();
    }
  }

  function setAuthState(isAuthed, token) {
    authenticated = isAuthed;
    csrfToken = token || null;
    vpnLoginForm.hidden = isAuthed;
    vpnControls.hidden = !isAuthed;
    vpnLogoutBtn.hidden = !isAuthed;
    if (isAuthed) {
      connectVpnSocket();
    } else {
      disconnectVpnSocket();
    }
  }

  async function initSession() {
    const { data } = await apiFetch('/api/vpn/session');
    if (!data.ok) return;
    if (data.authenticated) {
      renderPrerequisites(data.prerequisites, data.authConfigured);
      renderStatus(data.status);
      setAuthState(true, data.csrfToken);
      await loadAuthenticatedData();
    } else {
      renderPrerequisites(null, data.authConfigured);
      setAuthState(false, null);
    }
  }

  vpnLoginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    vpnAuthMsg.textContent = '';
    const password = vpnPasswordInput.value;
    const { data } = await apiFetch('/api/vpn/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    vpnPasswordInput.value = '';
    if (!data.ok) {
      vpnAuthMsg.textContent = data.message || 'Login failed.';
      return;
    }
    setAuthState(true, data.csrfToken);
    await loadAuthenticatedData();
  });

  vpnLogoutBtn.addEventListener('click', async () => {
    await apiFetch('/api/vpn/logout', { method: 'POST', body: '{}' });
    setAuthState(false, null);
    vpnAuthMsg.textContent = 'VPN panel locked.';
  });

  vpnServerSelect.addEventListener('change', updateSelectedServerUI);

  vpnRoutingMode.addEventListener('change', () => {
    const isFull = vpnRoutingMode.value === 'full';
    vpnAllowedIpsLabel.hidden = isFull;
    vpnAllowedIps.required = !isFull;
  });

  vpnAddForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    vpnFormMsg.textContent = 'Encrypting and saving profile...';
    const payload = {
      name: vpnName.value.trim(),
      region: vpnRegion.value.trim(),
      endpoint: vpnEndpoint.value.trim(),
      clientAddress: vpnClientAddress.value.trim(),
      serverPublicKey: vpnServerPubKey.value.trim(),
      clientPrivateKey: vpnClientPrivKey.value.trim(),
      presharedKey: vpnPsk.value.trim(),
      dns: vpnDns.value.trim(),
      routingMode: vpnRoutingMode.value,
      allowedIps: vpnRoutingMode.value === 'split' ? vpnAllowedIps.value.trim() : '0.0.0.0/0, ::/0',
    };
    const { data } = await apiFetch('/api/vpn/servers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!data.ok) {
      vpnFormMsg.textContent = data.message || 'Failed to save profile.';
      return;
    }
    vpnClientPrivKey.value = '';
    vpnPsk.value = '';
    vpnAddForm.reset();
    vpnDns.value = '1.1.1.1, 9.9.9.9';
    vpnAllowedIps.value = '10.8.0.0/24';
    vpnAllowedIpsLabel.hidden = false;
    vpnFormMsg.textContent = `Saved encrypted profile "${data.server.name}".`;
    await loadAuthenticatedData();
    vpnServerSelect.value = data.server.id;
    updateSelectedServerUI();
  });

  vpnDeleteServerBtn.addEventListener('click', async () => {
    const id = vpnServerSelect.value;
    if (!id) return;
    const { data } = await apiFetch(`/api/vpn/servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    vpnActionMsg.textContent = data.message || (data.ok ? 'Profile deleted.' : 'Delete failed.');
    if (data.ok) await loadAuthenticatedData();
  });

  vpnConnectBtn.addEventListener('click', async () => {
    const serverId = vpnServerSelect.value;
    if (!serverId) return;
    const selected = servers.find((s) => s.id === serverId);
    if (selected && selected.routingMode === 'full' && !vpnConfirmFull.checked) {
      vpnActionMsg.textContent = 'Check the confirmation box before enabling full-tunnel routing.';
      return;
    }
    vpnActionMsg.textContent = 'Connecting WireGuard tunnel...';
    const { data } = await apiFetch('/api/vpn/connect', {
      method: 'POST',
      body: JSON.stringify({
        serverId,
        confirmRoutingChange: selected?.routingMode === 'full' ? vpnConfirmFull.checked : false,
      }),
    });
    vpnActionMsg.textContent = data.message || '';
    if (data.status) renderStatus(data.status);
  });

  vpnDisconnectBtn.addEventListener('click', async () => {
    vpnActionMsg.textContent = 'Disconnecting WireGuard tunnel...';
    const { data } = await apiFetch('/api/vpn/disconnect', {
      method: 'POST',
      body: '{}',
    });
    vpnActionMsg.textContent = data.message || '';
    if (data.status) renderStatus(data.status);
  });

  vpnRefreshIpBtn.addEventListener('click', async () => {
    vpnActionMsg.textContent = 'Checking current public IP...';
    const { data } = await apiFetch('/api/vpn/ip/refresh', {
      method: 'POST',
      body: '{}',
    });
    vpnActionMsg.textContent = data.ok ? `Public IP: ${data.ip}` : (data.message || 'IP lookup failed.');
    if (data.status) renderStatus(data.status);
  });

  initSession();
})();
