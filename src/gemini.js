const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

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
    ],
  },
];

const SYSTEM_INSTRUCTION = {
  parts: [
    {
      text: [
        'You are the AI controller for a user\'s personal Minecraft bot inside a multi-user web app.',
        'Use the provided tools to control ONLY this user\'s bot when they ask you to move, jump, look around, chat, stop, or check status.',
        'Keep replies short, friendly, and clear.',
        'If a tool returns ok:false (for example Bedrock does not support movement yet), explain that plainly without making things up.',
      ].join(' '),
    },
  ],
};

async function callGeminiApi(contents) {
  const apiKey = process.env.GEMINI_API_KEY;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: SYSTEM_INSTRUCTION,
      contents,
      tools: BOT_TOOLS,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API ${res.status}: ${errText.slice(0, 300)}`);
  }

  return res.json();
}

async function runGeminiCommand(session, userPrompt, executeAction) {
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

  // Keep per-session history bounded
  const contents = [...session.history.slice(-12), { role: 'user', parts: [{ text: prompt }] }];
  const actionsTaken = [];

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

        session.history = contents.slice(-16);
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

    session.history = contents.slice(-16);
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

module.exports = { runGeminiCommand };
