const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const BOT_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'move',
        description: 'Move the Minecraft bot in a direction for a short duration.',
        parameters: {
          type: 'OBJECT',
          properties: {
            direction: {
              type: 'STRING',
              description: 'Direction to move: forward, back, left, or right.',
              enum: ['forward', 'back', 'left', 'right'],
            },
            durationMs: {
              type: 'NUMBER',
              description: 'How long to move in milliseconds (150 to 10000). Default 1000.',
            },
          },
          required: ['direction'],
        },
      },
      {
        name: 'jump',
        description: 'Make the Minecraft bot jump once.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'look',
        description: 'Turn the bot camera horizontally or vertically by degrees.',
        parameters: {
          type: 'OBJECT',
          properties: {
            yawDelta: {
              type: 'NUMBER',
              description: 'Horizontal turn in degrees (positive = left, negative = right).',
            },
            pitchDelta: {
              type: 'NUMBER',
              description: 'Vertical turn in degrees (positive = up, negative = down).',
            },
          },
        },
      },
      {
        name: 'chat',
        description: 'Send a chat message or server command (like /list) in Minecraft.',
        parameters: {
          type: 'OBJECT',
          properties: {
            message: {
              type: 'STRING',
              description: 'Text message to send in-game chat (max 256 chars).',
            },
          },
          required: ['message'],
        },
      },
      {
        name: 'stop',
        description: 'Stop all current bot movement immediately.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'getStatus',
        description: 'Get the bot current status: server, type, health, food, position, and player count.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'getInventory',
        description: 'List all items currently in the bot inventory.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      {
        name: 'breakTree',
        description: 'Find the nearest tree log within 32 blocks, walk to it, and break it to collect wood logs.',
        parameters: {
          type: 'OBJECT',
          properties: {
            count: {
              type: 'NUMBER',
              description: 'How many logs to break (1 to 8). Default 1.',
            },
          },
        },
      },
      {
        name: 'mineBlock',
        description: 'Find the nearest block matching blockName within 32 blocks, walk to it, and dig it.',
        parameters: {
          type: 'OBJECT',
          properties: {
            blockName: {
              type: 'STRING',
              description: 'Block name substring (e.g. oak_log, dirt, stone, sand).',
            },
            count: {
              type: 'NUMBER',
              description: 'How many blocks to mine (1 to 8). Default 1.',
            },
          },
          required: ['blockName'],
        },
      },
      {
        name: 'craftItem',
        description: 'Craft an item using the bot inventory (auto-crafts planks from logs if crafting a crafting_table).',
        parameters: {
          type: 'OBJECT',
          properties: {
            itemName: {
              type: 'STRING',
              description: 'Minecraft item ID (e.g. crafting_table, oak_planks, stick).',
            },
            count: {
              type: 'NUMBER',
              description: 'How many times to craft (1 to 16). Default 1.',
            },
          },
          required: ['itemName'],
        },
      },
      {
        name: 'equipItem',
        description: 'Equip an item from the bot inventory into a hand or armor slot (e.g. sword, pickaxe, shield, armor).',
        parameters: {
          type: 'OBJECT',
          properties: {
            itemName: {
              type: 'STRING',
              description: 'Minecraft item name or substring from inventory (e.g. diamond_sword, iron_pickaxe, shield, iron_chestplate).',
            },
            destination: {
              type: 'STRING',
              description: 'Target equipment slot. Default is "hand".',
              enum: ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'],
            },
          },
          required: ['itemName'],
        },
      },
      {
        name: 'moveInventorySlot',
        description: 'Move or swap an item between two inventory slot indices (armor: 5-8, main inventory: 9-35, hotbar: 36-44, off-hand: 45). Call getInventory first if you need current slot numbers.',
        parameters: {
          type: 'OBJECT',
          properties: {
            sourceSlot: {
              type: 'INTEGER',
              description: 'Source inventory slot index (0 to 45) containing the item to move.',
            },
            destSlot: {
              type: 'INTEGER',
              description: 'Destination inventory slot index (0 to 45).',
            },
          },
          required: ['sourceSlot', 'destSlot'],
        },
      },
    ],
  },
];

const SYSTEM_INSTRUCTION = {
  parts: [
    {
      text: [
        'You are the AI controller for a user\'s personal Minecraft bot inside a multi-user web app.',
        'Use the provided tools directly to control ONLY this user\'s bot.',
        'Available high-level actions include breakTree, mineBlock, craftItem (which auto-crafts planks from logs when making a crafting_table), getInventory (which includes slot numbers), equipItem (equip weapons, tools, shield, or armor to hand/off-hand/head/torso/legs/feet), and moveInventorySlot (rearrange or swap inventory slots).',
        'Do NOT call getStatus first if current status is already given in the prompt context.',
        'Keep replies short, friendly, and clear.',
        'If a tool returns ok:false, explain plainly why without making things up.',
      ].join(' '),
    },
  ],
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callGeminiApi(contents) {
  const apiKey = process.env.GEMINI_API_KEY;
  const primaryModel = process.env.GEMINI_MODEL || GEMINI_MODEL;
  const modelsToTry = [primaryModel];
  if (process.env.GEMINI_FALLBACK_MODEL && process.env.GEMINI_FALLBACK_MODEL !== primaryModel) {
    modelsToTry.push(process.env.GEMINI_FALLBACK_MODEL);
  }

  let lastError = null;

  for (const model of modelsToTry) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    // Retry once on transient 503/429 spikes
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 20000);
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: SYSTEM_INSTRUCTION,
            contents,
            tools: BOT_TOOLS,
          }),
        });
      } catch (err) {
        lastError = new Error(
          err.name === 'AbortError'
            ? `Gemini API timed out after 20s (${model}).`
            : `Gemini fetch error (${model}): ${err.message}`
        );
        if (attempt === 0) {
          await sleep(800);
          continue;
        }
        break;
      } finally {
        clearTimeout(timeoutId);
      }

      if (res.ok) return res.json();

      const errText = await res.text();
      lastError = new Error(`Gemini API ${res.status} (${model}): ${errText.slice(0, 300)}`);

      if ((res.status === 503 || res.status === 429) && attempt === 0) {
        await sleep(800);
        continue;
      }
      break;
    }
  }

  throw lastError || new Error('Gemini API request failed.');
}

function trimHistory(history, maxItems = 12) {
  if (!Array.isArray(history) || history.length <= maxItems) return Array.isArray(history) ? history : [];
  let sliced = history.slice(-maxItems);
  // Ensure history starts on a plain user text turn so functionCall/functionResponse pairs stay valid
  while (sliced.length > 0) {
    const first = sliced[0];
    const hasText = Array.isArray(first?.parts) && first.parts.some((p) => typeof p.text === 'string');
    if (first?.role === 'user' && hasText) break;
    sliced.shift();
  }
  return sliced;
}

async function runGeminiCommand(session, userPrompt, executeAction, liveStatus = null) {
  if (!process.env.GEMINI_API_KEY) {
    return {
      ok: false,
      reply: 'Gemini is not configured yet. Add GEMINI_API_KEY to your .env file and restart the server.',
      actions: [],
    };
  }

  const prompt = String(userPrompt || '').trim();
  if (!prompt) {
    return { ok: false, reply: 'Please enter a command.', actions: [] };
  }

  const statusLine = liveStatus
    ? `[Live bot status: connected=${Boolean(liveStatus.connected)}, connecting=${Boolean(liveStatus.connecting)}, type=${liveStatus.type || 'none'}, health=${liveStatus.health ?? '?'}, food=${liveStatus.food ?? '?'}, pos=${liveStatus.position ? `${liveStatus.position.x},${liveStatus.position.y},${liveStatus.position.z}` : 'unknown'}]\n`
    : '[Live bot status: connected=false, connecting=false, type=none (no bot connected in this browser session)]\n';

  // Keep per-session history bounded without splitting tool-call pairs
  const baseHistory = trimHistory(session.history, 10);
  const contents = [
    ...baseHistory,
    { role: 'user', parts: [{ text: `${statusLine}${prompt}` }] },
  ];
  const actionsTaken = [];

  const saveCleanHistory = (finalContents) => {
    // Store clean user prompt without stale [Live bot status: ...] prefixes
    const cleaned = finalContents.map((turn, idx) => {
      if (idx === baseHistory.length && turn?.role === 'user' && Array.isArray(turn.parts)) {
        return { role: 'user', parts: [{ text: prompt }] };
      }
      return turn;
    });
    session.history = cleaned.slice(-16);
  };

  try {
    // Allow up to 4 tool-calling turns per user message
    for (let step = 0; step < 4; step++) {
      const data = await callGeminiApi(contents);
      const candidate = data?.candidates?.[0];
      const modelContent = candidate?.content;
      const parts = modelContent?.parts || [];

      if (!modelContent) {
        return { ok: false, reply: 'Gemini returned an empty response.', actions: actionsTaken };
      }

      contents.push(modelContent);

      const functionCalls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
      if (functionCalls.length === 0) {
        const replyText = parts
          .filter((p) => typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n')
          .trim();

        saveCleanHistory(contents);
        return {
          ok: true,
          reply: replyText || 'Done.',
          actions: actionsTaken,
        };
      }

      const responseParts = [];
      for (const call of functionCalls) {
        const result = await executeAction(call.name, call.args || {});
        actionsTaken.push({ name: call.name, args: call.args || {}, result });
        responseParts.push({
          functionResponse: {
            name: call.name,
            response: { result },
          },
        });
      }

      contents.push({ role: 'user', parts: responseParts });
    }

    saveCleanHistory(contents);
    return {
      ok: true,
      reply: 'Executed the requested bot actions.',
      actions: actionsTaken,
    };
  } catch (err) {
    return {
      ok: false,
      reply: `Gemini error: ${err.message}`,
      actions: actionsTaken,
    };
  }
}

module.exports = { runGeminiCommand, BOT_TOOLS, SYSTEM_INSTRUCTION };
