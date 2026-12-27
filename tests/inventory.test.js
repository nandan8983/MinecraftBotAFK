const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');

const JavaBotAdapter = require('../src/adapters/javaBot');
const BedrockBotAdapter = require('../src/adapters/bedrockBot');
const SessionManager = require('../src/sessionManager');
const { BOT_TOOLS, SYSTEM_INSTRUCTION } = require('../src/gemini');

function makeConnectedJavaAdapter(items = []) {
  const slots = new Array(46).fill(null);
  for (const it of items) {
    slots[it.slot] = it;
  }

  const equipCalls = [];
  const moveCalls = [];
  const logs = [];

  const fakeBot = new EventEmitter();
  fakeBot.inventory = {
    slots,
    items: () => slots.filter(Boolean),
  };
  fakeBot.equip = async (item, dest) => {
    equipCalls.push({ item, dest });
  };
  fakeBot.moveSlotItem = async (src, dst) => {
    moveCalls.push({ src, dst });
    const tmp = slots[src];
    slots[src] = slots[dst];
    slots[dst] = tmp;
  };
  fakeBot.quit = () => {};

  const adapter = new JavaBotAdapter({
    host: 'mc.example.com',
    port: 25565,
    username: 'InvBot',
    emit: (event, payload) => {
      if (event === 'log') logs.push(payload);
    },
  });
  adapter.bot = fakeBot;
  adapter.connected = true;

  return { adapter, fakeBot, equipCalls, moveCalls, logs };
}

test('JavaBotAdapter.getInventory includes slot numbers and equipItem supports all 6 destinations', async () => {
  const items = [
    { name: 'diamond_sword', count: 1, slot: 36 },
    { name: 'shield', count: 1, slot: 10 },
    { name: 'iron_helmet', count: 1, slot: 11 },
    { name: 'iron_chestplate', count: 1, slot: 12 },
    { name: 'iron_leggings', count: 1, slot: 13 },
    { name: 'iron_boots', count: 1, slot: 14 },
  ];
  const { adapter, fakeBot, equipCalls } = makeConnectedJavaAdapter(items);

  const inv = await adapter.getInventory();
  assert.equal(inv.ok, true);
  assert.equal(inv.items.find((i) => i.name === 'diamond_sword').slot, 36);
  assert.match(inv.message, /diamond_sword x1 \(slot 36\)/);

  // Default destination ('hand') + substring match
  const rHand = await adapter.equipItem('sword');
  assert.equal(rHand.ok, true);
  assert.equal(equipCalls[0].item.name, 'diamond_sword');
  assert.equal(equipCalls[0].dest, 'hand');

  // Remaining 5 destinations
  for (const [name, dest] of [
    ['shield', 'off-hand'],
    ['iron_helmet', 'head'],
    ['iron_chestplate', 'torso'],
    ['iron_leggings', 'legs'],
    ['iron_boots', 'feet'],
  ]) {
    const r = await adapter.equipItem(name, dest);
    assert.equal(r.ok, true);
    assert.match(r.message, new RegExp(`Equipped ${name} to ${dest}`));
  }
  assert.equal(equipCalls.length, 6);

  // Validation & error cases
  const badDest = await adapter.equipItem('shield', 'pocket');
  assert.equal(badDest.ok, false);
  assert.match(badDest.message, /Invalid equip destination/i);

  const missing = await adapter.equipItem('netherite_axe', 'hand');
  assert.equal(missing.ok, false);
  assert.match(missing.message, /No item matching/i);

  fakeBot.equip = async () => { throw new Error('Cannot equip right now'); };
  const errRes = await adapter.equipItem('shield', 'off-hand');
  assert.equal(errRes.ok, false);
  assert.match(errRes.message, /Failed to equip shield/i);
});

test('JavaBotAdapter.moveInventorySlot validates slots, moves items, and handles errors', async () => {
  const { adapter, fakeBot, moveCalls } = makeConnectedJavaAdapter([
    { name: 'cooked_beef', count: 16, slot: 12 },
  ]);

  const okRes = await adapter.moveInventorySlot(12, 37);
  assert.equal(okRes.ok, true);
  assert.match(okRes.message, /Moved cooked_beef from slot 12 to slot 37/);
  assert.deepEqual(moveCalls, [{ src: 12, dst: 37 }]);

  // Empty source slot
  const emptyRes = await adapter.moveInventorySlot(12, 38);
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.message, /Source slot 12 is empty/i);

  // Same slot / out-of-range
  assert.equal((await adapter.moveInventorySlot(37, 37)).ok, false);
  assert.equal((await adapter.moveInventorySlot(-1, 37)).ok, false);
  assert.equal((await adapter.moveInventorySlot(37, 99)).ok, false);

  // Mineflayer error propagation
  fakeBot.moveSlotItem = async () => { throw new Error('Window closed'); };
  const errRes = await adapter.moveInventorySlot(37, 38);
  assert.equal(errRes.ok, false);
  assert.match(errRes.message, /Failed to move slot 37 to slot 38/i);
});

test('SessionManager dispatches equipItem and moveInventorySlot and Gemini tool schemas are registered', async () => {
  const fakeIo = { emit() {}, to: () => ({ emit() {} }) };
  const sm = new SessionManager(fakeIo);
  const { adapter } = makeConnectedJavaAdapter([{ name: 'stone_pickaxe', count: 1, slot: 9 }]);
  const session = sm.getOrCreateSession('sess_inv');
  session.bot = adapter;

  const eq = await sm.runAction('sess_inv', 'equipItem', { itemName: 'stone_pickaxe', destination: 'hand' });
  assert.equal(eq.ok, true);

  const mv = await sm.runAction('sess_inv', 'moveInventorySlot', { sourceSlot: 9, destSlot: 36 });
  assert.equal(mv.ok, true);

  // Bedrock graceful unsupported response
  const bedrock = new BedrockBotAdapter({ host: 'mc.example.com', port: 19132, username: 'BR', emit: () => {} });
  assert.equal((await bedrock.equipItem('sword')).ok, false);
  assert.equal((await bedrock.moveInventorySlot(9, 36)).ok, false);

  // LLM tool schema & system instruction checks
  const decls = BOT_TOOLS[0].functionDeclarations;
  const equipDecl = decls.find((d) => d.name === 'equipItem');
  const moveDecl = decls.find((d) => d.name === 'moveInventorySlot');
  assert.ok(equipDecl);
  assert.deepEqual(equipDecl.parameters.properties.destination.enum, ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet']);
  assert.ok(moveDecl);
  assert.deepEqual(moveDecl.parameters.required, ['sourceSlot', 'destSlot']);
  assert.match(SYSTEM_INSTRUCTION.parts[0].text, /equipItem/);
  assert.match(SYSTEM_INSTRUCTION.parts[0].text, /moveInventorySlot/);
});
