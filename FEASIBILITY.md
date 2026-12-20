# Web-Based Minecraft Bot + Gemini Control: Feasibility

## Verdict
**Yes, it is possible.** Your current setup already has the hard part: a bot that joins a server (`bedrock-protocol`, plus `express` and `mineflayer` in `package.json`). The rest is a web layer on top.

## Architecture
```
Browser (web app)
 ├─ Manual controls (WASD buttons, jump, chat, look)
 ├─ Gemini chat box ("go collect wood", "come to me")
 └─ Live status (position, health, inventory, chat log)
        │ WebSocket (Socket.IO)
Node.js backend (Express)
 ├─ Bot manager: bedrock-protocol (or mineflayer for Java)
 ├─ Action API: move(), jump(), look(), chat(), goto(x,y,z), stop()
 └─ Gemini service: Gemini API with function calling
        │
Minecraft server
```

## How Gemini controls the bot
1. The user types a command in the web chat.
2. The backend sends it to the Gemini API with **function-calling tools**: `move`, `goto`, `look`, `chat`, `stop`, `getStatus`.
3. Gemini replies with a tool call, e.g. `goto(100, 64, 200)`.
4. The backend runs the function on the bot and returns the result to Gemini.
5. Gemini answers in plain language, and the browser shows it.

The manual buttons and Gemini call the **same action API**. A mode switch (manual or AI) stops them from conflicting.

## Key points
| Topic | Notes |
|---|---|
| Bedrock vs Java | `bedrock-protocol` can join and move, but it is low level. It has no pathfinding or world API. Mineflayer (Java only) has pathfinding, inventory and block interaction. Java is much easier for smart AI control. |
| "Play" in the browser | Sending movement and chat is easy. A full 3D first-person view is hard. Use a top-down map or status panel, or `prismarine-viewer` (Java/mineflayer) for a 3D view. |
| API key | Keep the Gemini key in `.env` on the backend, never in the browser. |
| Safety | Whitelist the tools Gemini can call. Add rate limits and a stop button. Add login if the app is public. |
| AFK + chunk loading | Keep your existing keep-alive logic. The web app can start or stop it. |
| Server rules | Check that the server allows bots, and avoid anti-cheat bans. |

## Suggested stack
- Backend: Node.js, Express, Socket.IO, `@google/genai`, mineflayer or bedrock-protocol
- Frontend: plain HTML/JS or React, with a chat panel and control pad

## Roadmap
1. Refactor `MCPEByT.js` into a bot module that exposes functions.
2. Add an Express and Socket.IO server with manual control endpoints.
3. Build the UI: control pad, status and chat log.
4. Integrate Gemini function calling.
5. Add pathfinding goals, a mode switch and a safety stop.
6. Optional: 3D viewer, auth and deployment.

## Risks
- Bedrock gives limited high-level features, so the AI will only do simple actions unless you build them. Consider switching to a Java server.
- LLM latency is 1–3 seconds, so it suits high-level commands, not real-time steering.
- API costs are low for text-only use.

## Multi-User Support (added)
Yes, this is possible. Each user gets their own isolated bot session.

### Connect form
| Field | Notes |
|---|---|
| Server IP and port | Defaults: Java 25565, Bedrock 19132 |
| Username | Offline-mode name, or Microsoft login for online-mode servers |
| Server type | Java (mineflayer) or Bedrock (bedrock-protocol) |

### Design
- **Session manager:** a map of sessionId -> { bot, type, owner, gemini chat history, lastActive }. One bot per user.
- **Adapter interface:** JavaBot and BedrockBot expose the same actions (move, goto, chat, stop, status). The UI and Gemini never need to know the type. Bedrock has fewer features, so unsupported actions return "not supported".
- **Isolation:** each WebSocket connection joins its own Socket.IO room. Events and Gemini tool calls only reach that user's bot.
- **Auth:** login (or an anonymous session token) ties a user to their bot. Reconnecting the browser reattaches to the running bot, so AFK keeps working.
- **Gemini per user:** each session has its own chat history, and tool calls run only on that session's bot.

### Limits and safety
- Cap bots per user and total (each bot uses about 30-100 MB RAM). Add idle timeouts and a Disconnect button.
- Validate IP and port. Block private ranges (127.x, 10.x, 192.168.x) to prevent SSRF.
- Rate-limit Gemini calls per user to control API cost.
- Many bots from one IP may trigger server rate limits or bans. Warn users to join only servers that allow bots.
- Microsoft auth tokens must be stored per user, encrypted, and never shared.
- Use a database (SQLite or Postgres) for accounts and saved server profiles. Deploy on a VPS, since multiple long-lived connections need a persistent process.
