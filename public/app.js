(() => {
  const SESSION_KEY = 'mc_web_bot_session_id';
  let sessionId = localStorage.getItem(SESSION_KEY) || '';

  const socket = io({ auth: { sessionId } });

  let selectedType = 'java';
  let currentMode = 'manual';

  // Elements
  const connDot = document.getElementById('connDot');
  const sessionBadge = document.getElementById('sessionBadge');
  const geminiBadge = document.getElementById('geminiBadge');
  const activeBotsBadge = document.getElementById('activeBotsBadge');

  const connectForm = document.getElementById('connectForm');
  const serverHost = document.getElementById('serverHost');
  const serverPort = document.getElementById('serverPort');
  const botUsername = document.getElementById('botUsername');
  const offlineMode = document.getElementById('offlineMode');
  const connectBtn = document.getElementById('connectBtn');
  const disconnectBtn = document.getElementById('disconnectBtn');
  const connectMsg = document.getElementById('connectMsg');

  const statState = document.getElementById('statState');
  const statType = document.getElementById('statType');
  const statHealth = document.getElementById('statHealth');
  const statFood = document.getElementById('statFood');
  const statPos = document.getElementById('statPos');
  const statPlayers = document.getElementById('statPlayers');

  const eventLog = document.getElementById('eventLog');
  const chatForm = document.getElementById('chatForm');
  const chatInput = document.getElementById('chatInput');

  const aiMessages = document.getElementById('aiMessages');
  const aiForm = document.getElementById('aiForm');
  const aiInput = document.getElementById('aiInput');
  const aiSendBtn = document.getElementById('aiSendBtn');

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
    currentMode = mode;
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
    statPos.textContent = status.position
      ? `X: ${status.position.x}, Y: ${status.position.y}, Z: ${status.position.z}`
      : '-';

    disconnectBtn.disabled = !online && !connecting;
    connectBtn.disabled = connecting;
  }

  // Server type toggle
  document.querySelectorAll('.toggle-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedType = btn.dataset.type;
      document.querySelectorAll('.toggle-btn').forEach((b) => b.classList.toggle('active', b === btn));
      serverPort.value = selectedType === 'java' ? '25565' : '19132';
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
    socket.emit(
      'bot:connect',
      {
        serverType: selectedType,
        host: serverHost.value.trim(),
        port: Number(serverPort.value),
        username: botUsername.value.trim(),
        offline: offlineMode.checked,
      },
      (res) => {
        connectMsg.textContent = res?.message || '';
        if (!res?.ok) appendLog('error', res?.message || 'Connect failed.');
      }
    );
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
      }

      socket.emit('bot:action', { action, args }, (res) => {
        if (res && !res.ok) appendLog('warn', res.message);
        else if (action === 'getStatus' && res?.status) updateStatusUI(res.status);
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
  socket.on('mode', ({ mode }) => updateModeUI(mode));
  socket.on('log', (entry) => appendLog(entry.level || 'info', entry.message));
  socket.on('chat', (entry) => appendLog('chat', `<${entry.sender}> ${entry.message}`));
})();
