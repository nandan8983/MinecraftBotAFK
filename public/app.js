(() => {
  const SESSION_KEY = 'mc_web_bot_session_id';
  let sessionId = localStorage.getItem(SESSION_KEY) || '';

  const socket = io({ auth: { sessionId } });

  let selectedType = 'java';

  // Elements
  const connDot = document.getElementById('connDot');
  const sessionBadge = document.getElementById('sessionBadge');
  const geminiBadge = document.getElementById('geminiBadge');
  const activeBotsBadge = document.getElementById('activeBotsBadge');

  const connectForm = document.getElementById('connectForm');
  const serverHost = document.getElementById('serverHost');
  const serverPort = document.getElementById('serverPort');
  const botUsername = document.getElementById('botUsername');
  const javaVersionRow = document.getElementById('javaVersionRow');
  const javaVersion = document.getElementById('javaVersion');
  const javaVersionCustomRow = document.getElementById('javaVersionCustomRow');
  const javaVersionCustom = document.getElementById('javaVersionCustom');
  const offlineMode = document.getElementById('offlineMode');
  const proxyRow = document.getElementById('proxyRow');
  const useProxy = document.getElementById('useProxy');
  const proxyLabel = document.getElementById('proxyLabel');
  const proxySelectRow = document.getElementById('proxySelectRow');
  const proxySelect = document.getElementById('proxySelect');
  const connectBtn = document.getElementById('connectBtn');
  const disconnectBtn = document.getElementById('disconnectBtn');
  const connectMsg = document.getElementById('connectMsg');

  const statState = document.getElementById('statState');
  const statType = document.getElementById('statType');
  const statHealth = document.getElementById('statHealth');
  const statFood = document.getElementById('statFood');
  const statPos = document.getElementById('statPos');
  const statPlayers = document.getElementById('statPlayers');
  const statProxy = document.getElementById('statProxy');
  let proxyAvailable = false;
  let proxyList = [];

  const eventLog = document.getElementById('eventLog');
  const chatForm = document.getElementById('chatForm');
  const chatInput = document.getElementById('chatInput');

  const aiMessages = document.getElementById('aiMessages');
  const aiForm = document.getElementById('aiForm');
  const aiInput = document.getElementById('aiInput');
  const aiSendBtn = document.getElementById('aiSendBtn');

  const viewerWrap = document.getElementById('viewerWrap');
  const viewerFrame = document.getElementById('viewerFrame');
  const viewerPlaceholder = document.getElementById('viewerPlaceholder');
  const viewerHint = document.getElementById('viewerHint');
  const viewerToggleBtn = document.getElementById('viewerToggleBtn');
  const viewerReloadBtn = document.getElementById('viewerReloadBtn');
  const viewerPopoutLink = document.getElementById('viewerPopoutLink');
  const radarWrap = document.getElementById('radarWrap');
  const radarCanvas = document.getElementById('radarCanvas');
  const radarNote = document.getElementById('radarNote');
  const radarCtx = radarCanvas ? radarCanvas.getContext('2d') : null;

  const BLOCK_COLORS = {
    0: '#11161d', // air
    1: '#59a84b', // grass/dirt
    2: '#388bfd', // water
    3: '#8b5a2b', // log/wood
    4: '#2d6a2e', // leaves
    5: '#d29922', // crafting_table/furnace/chest
    6: '#f97316', // lava
    7: '#c2b280', // sand/gravel
    8: '#8b949e', // stone/ore
    9: '#484f58', // other
  };

  let currentViewerUrl = '';
  let viewerHidden = false;
  let lastRadar = null;

  function drawRadar(data) {
    if (!radarCtx || !data || !Array.isArray(data.cells)) return;
    lastRadar = data;
    const size = data.radius * 2 + 1;
    const cellPx = radarCanvas.width / size;

    radarCtx.clearRect(0, 0, radarCanvas.width, radarCanvas.height);

    for (let rz = 0; rz < size; rz++) {
      for (let rx = 0; rx < size; rx++) {
        const code = data.cells[rz * size + rx] || 0;
        radarCtx.fillStyle = BLOCK_COLORS[code] || '#11161d';
        radarCtx.fillRect(rx * cellPx, rz * cellPx, cellPx, cellPx);
      }
    }

    // Subtle grid
    radarCtx.strokeStyle = 'rgba(255,255,255,0.06)';
    radarCtx.lineWidth = 1;
    for (let i = 0; i <= size; i++) {
      const p = i * cellPx;
      radarCtx.beginPath();
      radarCtx.moveTo(p, 0);
      radarCtx.lineTo(p, radarCanvas.height);
      radarCtx.stroke();
      radarCtx.beginPath();
      radarCtx.moveTo(0, p);
      radarCtx.lineTo(radarCanvas.width, p);
      radarCtx.stroke();
    }

    // Nearby entities
    for (const e of data.entities || []) {
      const ex = (e.dx + data.radius + 0.5) * cellPx;
      const ez = (e.dz + data.radius + 0.5) * cellPx;
      radarCtx.fillStyle = e.type === 'player' ? '#39d0d8' : '#f85149';
      radarCtx.beginPath();
      radarCtx.arc(ex, ez, Math.max(3, cellPx * 0.28), 0, Math.PI * 2);
      radarCtx.fill();
    }

    // Bot arrow at center (facing yaw)
    const cx = radarCanvas.width / 2;
    const cy = radarCanvas.height / 2;
    radarCtx.save();
    radarCtx.translate(cx, cy);
    // In Minecraft yaw=0 faces +Z (south/down on map), yaw=pi/2 faces -X (west/left)
    radarCtx.rotate(-(data.yaw || 0));
    radarCtx.fillStyle = '#ffffff';
    radarCtx.strokeStyle = '#0b0e14';
    radarCtx.lineWidth = 2;
    radarCtx.beginPath();
    radarCtx.moveTo(0, 9);
    radarCtx.lineTo(-6, -7);
    radarCtx.lineTo(6, -7);
    radarCtx.closePath();
    radarCtx.fill();
    radarCtx.stroke();
    radarCtx.restore();

    if (radarNote) {
      radarNote.textContent = `MC ${data.version || '?'} • X:${data.bx} Y:${data.by} Z:${data.bz} • ${(data.entities || []).length} nearby`;
    }
  }

  function updateViewerUI(status) {
    const port = status?.viewerPort;
    const isBedrock = status?.type === 'bedrock' && (status?.connected || status?.connecting);
    const isJavaOnline = status?.type === 'java' && status?.connected;
    const nextUrl = port ? `http://${window.location.hostname}:${port}` : '';

    if (nextUrl && nextUrl !== currentViewerUrl) {
      currentViewerUrl = nextUrl;
      viewerFrame.src = nextUrl;
      viewerFrame.hidden = false;
      radarWrap.hidden = true;
      viewerPlaceholder.hidden = true;
      viewerReloadBtn.disabled = false;
      viewerPopoutLink.href = nextUrl;
      viewerPopoutLink.setAttribute('aria-disabled', 'false');
      viewerHint.textContent = `Streaming live 3D perspective from ${nextUrl}`;
    } else if (!nextUrl) {
      if (currentViewerUrl) {
        currentViewerUrl = '';
        viewerFrame.src = 'about:blank';
      }
      viewerFrame.hidden = true;
      viewerReloadBtn.disabled = true;
      viewerPopoutLink.href = '#';
      viewerPopoutLink.setAttribute('aria-disabled', 'true');

      if (isJavaOnline) {
        radarWrap.hidden = false;
        viewerPlaceholder.hidden = true;
        viewerHint.textContent = status?.viewerNote || 'Live 2D radar active.';
        if (lastRadar) drawRadar(lastRadar);
      } else {
        radarWrap.hidden = true;
        viewerPlaceholder.hidden = false;
        if (status?.viewerNote) {
          viewerPlaceholder.textContent = status.viewerNote;
          viewerHint.textContent = '3D viewer unavailable for this Minecraft version.';
        } else if (isBedrock) {
          viewerPlaceholder.textContent = '3D bot perspective and 2D radar are available for Java Edition bots only.';
          viewerHint.textContent = 'Bedrock bots show status and chat only.';
        } else if (status?.connecting) {
          viewerPlaceholder.textContent = 'Connecting to server... feed will start once the bot spawns.';
          viewerHint.textContent = 'Waiting for spawn...';
        } else {
          viewerPlaceholder.innerHTML = 'Connect a <strong>Java Edition</strong> bot to see its live perspective (3D for 1.8.8–1.21.4, live 2D radar for all versions including 26.1).';
          viewerHint.textContent = 'Live world view powered by prismarine-viewer & 2D radar.';
        }
      }
    }
  }

  viewerToggleBtn.addEventListener('click', () => {
    viewerHidden = !viewerHidden;
    viewerWrap.classList.toggle('collapsed', viewerHidden);
    viewerToggleBtn.textContent = viewerHidden ? 'Show Feed' : 'Hide Feed';
  });

  viewerReloadBtn.addEventListener('click', () => {
    if (currentViewerUrl) viewerFrame.src = currentViewerUrl;
  });

  function appendLog(kind, text) {
    const line = document.createElement('div');
    line.className = `log-line ${kind}`;
    const time = new Date().toLocaleTimeString();
    line.textContent = `[${time}] ${text}`;
    eventLog.appendChild(line);
    eventLog.scrollTop = eventLog.scrollHeight;
  }

  function appendAiMessage(role, text, actions = []) {
    const wrap = document.createElement('div');
    wrap.className = `ai-msg ${role}`;
    wrap.textContent = text;

    if (actions.length > 0) {
      const bar = document.createElement('div');
      bar.className = 'ai-actions';
      for (const a of actions) {
        const tag = document.createElement('span');
        const ok = a.result?.ok !== false;
        tag.className = `action-tag${ok ? '' : ' fail'}`;
        tag.textContent = `${a.name}(${Object.values(a.args || {}).join(', ')})`;
        bar.appendChild(tag);
      }
      wrap.appendChild(bar);
    }

    aiMessages.appendChild(wrap);
    aiMessages.scrollTop = aiMessages.scrollHeight;
  }

  function updateModeUI(mode) {
    document.querySelectorAll('.mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
  }

  function updateStatusUI(status) {
    if (!status) return;
    const online = Boolean(status.connected);
    const connecting = Boolean(status.connecting);

    connDot.className = `dot${online ? ' online' : connecting ? ' connecting' : ''}`;
    statState.textContent = online ? 'Online' : connecting ? 'Connecting...' : 'Offline';
    statType.textContent = status.type ? status.type.toUpperCase() : '-';
    statHealth.textContent = status.health !== null && status.health !== undefined ? status.health : '-';
    statFood.textContent = status.food !== null && status.food !== undefined ? status.food : '-';
    statPlayers.textContent = status.players ?? '-';
    statProxy.textContent = status.usingProxy
      ? (status.proxyLabel ? `SOCKS5 (${status.proxyLabel})` : 'SOCKS5')
      : 'Direct';
    statPos.textContent = status.position
      ? `X: ${status.position.x}, Y: ${status.position.y}, Z: ${status.position.z}`
      : '-';

    disconnectBtn.disabled = !online && !connecting;
    connectBtn.disabled = connecting;
    updateViewerUI(status);
  }

  function renderProxySelect() {
    if (!proxySelect) return;
    const prev = proxySelect.value;
    proxySelect.innerHTML = '';
    for (const p of proxyList) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label || p.id;
      proxySelect.appendChild(opt);
    }
    if (prev && proxyList.some((p) => p.id === prev)) {
      proxySelect.value = prev;
    }
  }

  function syncProxyToggleUI() {
    if (javaVersionRow) {
      javaVersionRow.hidden = selectedType !== 'java';
    }
    if (!proxyRow || !useProxy || !proxyLabel) return;
    if (selectedType !== 'java') {
      proxyRow.hidden = true;
      useProxy.checked = false;
      if (proxySelectRow) proxySelectRow.hidden = true;
      return;
    }
    proxyRow.hidden = false;
    useProxy.disabled = !proxyAvailable;
    if (!proxyAvailable) useProxy.checked = false;
    proxyLabel.textContent = proxyAvailable
      ? 'Use backend SOCKS5 proxy (this Java bot session only)'
      : 'Use backend SOCKS5 proxy (not configured in .env)';
    if (proxySelectRow) {
      proxySelectRow.hidden = !(proxyAvailable && useProxy.checked && proxyList.length > 0);
    }
  }

  if (useProxy) {
    useProxy.addEventListener('change', syncProxyToggleUI);
  }

  if (javaVersion && javaVersionCustomRow) {
    javaVersion.addEventListener('change', () => {
      javaVersionCustomRow.hidden = javaVersion.value !== '__custom__';
    });
  }

  // Server type toggle
  document.querySelectorAll('.toggle-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedType = btn.dataset.type;
      document.querySelectorAll('.toggle-btn').forEach((b) => b.classList.toggle('active', b === btn));
      serverPort.value = selectedType === 'java' ? '25565' : '19132';
      syncProxyToggleUI();
    });
  });

  // Mode buttons
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      socket.emit('bot:mode', { mode: btn.dataset.mode }, (res) => {
        if (res?.ok) updateModeUI(res.mode);
      });
    });
  });

  // Connect form
  connectForm.addEventListener('submit', (e) => {
    e.preventDefault();
    connectMsg.textContent = 'Connecting...';
    let selectedVersion = '';
    if (selectedType === 'java' && javaVersion) {
      selectedVersion = javaVersion.value === '__custom__'
        ? (javaVersionCustom ? javaVersionCustom.value.trim() : '')
        : javaVersion.value.trim();
    }
    const useSelectedProxy = selectedType === 'java' && Boolean(useProxy && useProxy.checked);
    const payload = {
      serverType: selectedType,
      host: serverHost.value.trim(),
      port: Number(serverPort.value),
      username: botUsername.value.trim(),
      offline: offlineMode.checked,
      useProxy: useSelectedProxy,
    };
    if (useSelectedProxy && proxySelect && proxySelect.value) {
      payload.proxyId = proxySelect.value;
    }
    if (selectedVersion) payload.version = selectedVersion;

    socket.emit('bot:connect', payload, (res) => {
      connectMsg.textContent = res?.message || '';
      if (!res?.ok) appendLog('error', res?.message || 'Connect failed.');
    });
  });

  disconnectBtn.addEventListener('click', () => {
    socket.emit('bot:disconnect', (res) => {
      connectMsg.textContent = res?.message || '';
    });
  });

  // Manual action buttons
  document.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      const args = {};
      if (action === 'move') {
        args.direction = btn.dataset.dir;
        args.durationMs = 1000;
      } else if (action === 'look') {
        args.yawDelta = Number(btn.dataset.yaw || 0);
        args.pitchDelta = 0;
      } else if (action === 'breakTree') {
        args.count = 1;
        appendLog('info', 'Looking for nearest tree log...');
      } else if (action === 'craftItem') {
        args.itemName = btn.dataset.item || 'crafting_table';
        args.count = 1;
      }

      socket.emit('bot:action', { action, args }, (res) => {
        if (!res) return;
        if (!res.ok) appendLog('warn', res.message);
        else if (action === 'getStatus' && res.status) updateStatusUI(res.status);
        else if (res.message && (action === 'breakTree' || action === 'craftItem' || action === 'getInventory')) {
          appendLog('success', res.message);
        }
      });
    });
  });

  // In-game chat
  chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const message = chatInput.value.trim();
    if (!message) return;
    socket.emit('bot:action', { action: 'chat', args: { message } }, (res) => {
      if (res && !res.ok) appendLog('warn', res.message);
    });
    chatInput.value = '';
  });

  // Quick AI prompt chips
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      aiInput.value = chip.dataset.prompt;
      aiForm.dispatchEvent(new Event('submit'));
    });
  });

  // Gemini AI command
  aiForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const prompt = aiInput.value.trim();
    if (!prompt) return;
    aiInput.value = '';
    appendAiMessage('user', prompt);
    aiSendBtn.disabled = true;

    socket.emit('gemini:command', { prompt }, (res) => {
      aiSendBtn.disabled = false;
      appendAiMessage('assistant', res?.reply || 'No response.', res?.actions || []);
    });
  });

  // Socket events
  socket.on('init', (data) => {
    sessionId = data.sessionId;
    localStorage.setItem(SESSION_KEY, sessionId);
    sessionBadge.textContent = `Session: ${sessionId.slice(0, 8)}`;
    geminiBadge.textContent = data.geminiEnabled ? 'Gemini: Ready' : 'Gemini: No API Key';
    activeBotsBadge.textContent = `Bots: ${data.activeBots}/${data.maxBots}`;
    proxyAvailable = Boolean(data.proxyAvailable);
    proxyList = Array.isArray(data.proxies) ? data.proxies : [];
    renderProxySelect();
    syncProxyToggleUI();
    updateModeUI(data.mode || 'manual');
    updateStatusUI(data.status);

    eventLog.innerHTML = '';
    for (const l of data.logs || []) appendLog(l.level || 'info', l.message);
    for (const c of data.chats || []) appendLog('chat', `<${c.sender}> ${c.message}`);

    if (aiMessages.children.length === 0) {
      appendAiMessage(
        'assistant',
        data.geminiEnabled
          ? 'Ready! Connect your Java or Bedrock bot, then tell me what to do.'
          : 'UI is ready! Add GEMINI_API_KEY in .env to enable AI commands. Manual controls work right now.'
      );
    }
  });

  socket.on('status', (status) => updateStatusUI(status));
  socket.on('bots:count', ({ activeBots, maxBots }) => {
    activeBotsBadge.textContent = `Bots: ${activeBots}/${maxBots}`;
  });
  socket.on('radar', (data) => {
    if (!currentViewerUrl) drawRadar(data);
  });
  socket.on('mode', ({ mode }) => updateModeUI(mode));
  socket.on('log', (entry) => appendLog(entry.level || 'info', entry.message));
  socket.on('chat', (entry) => appendLog('chat', `<${entry.sender}> ${entry.message}`));
})();
