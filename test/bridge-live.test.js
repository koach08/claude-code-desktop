const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const live = require('../src/bridge-live');

const NO_FLAG = path.join(os.tmpdir(), `bw-no-flag-${process.pid}`);

function chatTab(over = {}) {
  const sent = [];
  const answered = [];
  const s = {
    mode: 'chat', name: '請求書', cwd: '/Users/me/souji', busy: false, sleeping: false, exited: false,
    lastOutputAt: Date.now(), pendingPermissions: new Map(), conversationId: 'c1',
    chat: { submit: (t) => { sent.push(t); return true; }, respondPermission: (rid, allow) => { answered.push([rid, allow]); s.pendingPermissions.delete(rid); return true; } },
    ...over,
  };
  return { s, sent, answered };
}

test('行き先: hub の URL から /bridge-live を作る。https 以外は外へ出さない', () => {
  assert.strictEqual(live.liveBase('https://x.up.railway.app/api/hub/'), 'https://x.up.railway.app/api/bridge-live');
  assert.strictEqual(live.liveBase('http://evil.example/api/hub'), '');
  assert.strictEqual(live.liveBase('http://127.0.0.1:8000/api/hub'), 'http://127.0.0.1:8000/api/bridge-live');
  assert.strictEqual(live.liveBase(''), '');
});

test('会話タブの状態: 許可待ち > 作業中 > 返事待ち > 眠り', () => {
  const now = Date.now();
  const { s } = chatTab();
  s.pendingPermissions.set('r1', { tool: 'Bash', input: { command: 'npm test' } });
  assert.strictEqual(live.stateOf(s, '', now), 'permission');
  s.pendingPermissions.clear(); s.busy = true;
  assert.strictEqual(live.stateOf(s, '', now), 'working');
  s.busy = false; s.lastTurnEndAt = now - 1000;
  assert.strictEqual(live.stateOf(s, '', now), 'waiting');
  s.lastTurnEndAt = now - 3 * 3600 * 1000; s.sleeping = true;
  assert.strictEqual(live.stateOf(s, '', now), 'sleeping');
});

test('一覧: 最後の数行だけ。色のコードは落とす。眠っている端末タブは中身を出さない', () => {
  const { s } = chatTab();
  s.pendingPermissions.set('r1', { tool: 'Bash', input: { command: 'rm -rf build' } });
  const term = { mode: 'claude', name: 't', cwd: '/a/b', sleeping: true, lastOutputAt: 1 };
  const buf = Array.from({ length: 40 }, (_, i) => `\x1b[31mline ${i}\x1b[0m`).join('\n');
  const snap = live.buildSnapshot(new Map([['s1', s], ['s2', term], ['../x', s]]), new Map([['s1', buf], ['s2', buf]]));
  assert.strictEqual(snap.tabs.length, 2);                    // 形の違う id は送らない
  const [a, b] = snap.tabs;
  assert.strictEqual(a.project, 'souji');
  assert.ok(!a.tail.includes('\x1b') && a.tail.split('\n').length === 15 && a.tail.endsWith('line 39'));
  assert.deepStrictEqual(a.perms, [{ request_id: 'r1', tool: 'Bash', detail: 'rm -rf build' }]);
  assert.strictEqual(b.tail, '');
});

test('返事: 文は制御文字を落として会話に入れる', () => {
  const { s, sent } = chatTab();
  const r = live.applyCommand({ tab_id: 's1', kind: 'text', text: '続けて\x03\x1b' }, new Map([['s1', s]]), { controlOff: NO_FLAG });
  assert.ok(r.ok);
  assert.deepStrictEqual(sent, ['続けて']);
});

test('返事: 許可は、まだ待っている問い合わせにだけ。画面の札も閉じる', () => {
  const { s, answered } = chatTab();
  s.pendingPermissions.set('r1', { tool: 'Bash', input: {} });
  const notes = [];
  const sessions = new Map([['s1', s]]);
  const opts = { controlOff: NO_FLAG, notify: (id, ev) => notes.push([id, ev]) };
  assert.ok(live.applyCommand({ tab_id: 's1', kind: 'allow', request_id: 'r1' }, sessions, opts).ok);
  assert.deepStrictEqual(answered, [['r1', true]]);
  assert.strictEqual(notes[0][1].kind, 'permission-resolved');
  // 二度目 (画面で先に押した・もう終わった) は断る
  assert.strictEqual(live.applyCommand({ tab_id: 's1', kind: 'deny', request_id: 'r1' }, sessions, opts).ok, false);
});

test('返事: 知らない種類・無いタブ・止めてあるときは断る', () => {
  const { s } = chatTab();
  const sessions = new Map([['s1', s]]);
  assert.strictEqual(live.applyCommand({ tab_id: 's1', kind: 'run', text: 'ls' }, sessions, { controlOff: NO_FLAG }).ok, false);
  assert.strictEqual(live.applyCommand({ tab_id: 'zz', kind: 'text', text: 'a' }, sessions, { controlOff: NO_FLAG }).ok, false);
  const off = path.join(os.tmpdir(), `bw-off-${process.pid}`);
  fs.writeFileSync(off, '');
  try {
    const r = live.applyCommand({ tab_id: 's1', kind: 'text', text: 'a' }, sessions, { controlOff: off });
    assert.strictEqual(r.ok, false);
    assert.match(r.note, /control-off/);
  } finally { fs.unlinkSync(off); }
});

test('端末タブ: 選択肢の画面で数字 1 つなら改行を足さない', () => {
  const written = [];
  const term = { mode: 'claude', pty: { write: (d) => written.push(d) }, sleeping: false };
  const sessions = new Map([['t1', term]]);
  const menu = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n';
  live.applyCommand({ tab_id: 't1', kind: 'text', text: '1' }, sessions, { controlOff: NO_FLAG, buffers: new Map([['t1', menu]]) });
  live.applyCommand({ tab_id: 't1', kind: 'text', text: 'テストして' }, sessions, { controlOff: NO_FLAG, buffers: new Map([['t1', '']]) });
  assert.deepStrictEqual(written, ['1', 'テストして\r']);
  // 端末タブには許可の口を出さない
  assert.strictEqual(live.applyCommand({ tab_id: 't1', kind: 'allow', request_id: 'x' }, sessions, { controlOff: NO_FLAG }).ok, false);
});

test('回し方: 置いて、取りに行って、入れた結果を返す', async () => {
  const calls = [];
  let polls = 0;
  const id = 'a'.repeat(32);
  const fetchImpl = async (url, opts = {}) => {
    calls.push([opts.method || 'GET', url.replace('https://h/api/bridge-live', ''), opts.body ? JSON.parse(opts.body) : null, opts.headers]);
    if (url.includes('/commands?')) {
      polls += 1;
      const commands = polls === 1 ? [{ id, tab_id: 's1', kind: 'text', text: 'はい' }] : [];
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, json: async () => ({ commands }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const applied = [];
  const runner = live.startBridgeLive({
    conn: () => ({ url: 'https://h/api/hub', headers: { Authorization: 'Bearer t' } }),
    snapshot: () => ({ tabs: [{ id: 's1', name: 'a', state: 'idle' }] }),
    apply: (cmd) => { applied.push(cmd); return { ok: true, note: '入れました' }; },
    fetchImpl, liveOff: NO_FLAG,
  });
  await runner.push(true);
  await new Promise((r) => setTimeout(r, 100));
  runner.stop();
  assert.ok(calls.some(([m, u, b, h]) => m === 'PUT' && u === '/tabs' && b.tabs[0].id === 's1' && h.Authorization === 'Bearer t'));
  assert.strictEqual(applied.length, 1);
  assert.ok(calls.some(([m, u, b]) => m === 'POST' && u === `/commands/${id}/result` && b.ok === true));
});

test('live-off があれば何も送らない', async () => {
  const off = path.join(os.tmpdir(), `bw-live-off-${process.pid}`);
  fs.writeFileSync(off, '');
  const calls = [];
  const runner = live.startBridgeLive({
    conn: () => ({ url: 'https://h/api/hub', headers: {} }),
    snapshot: () => ({ tabs: [] }), apply: () => ({ ok: true }),
    fetchImpl: async (u) => { calls.push(u); return { ok: true, json: async () => ({ commands: [] }) }; },
    liveOff: off,
  });
  await runner.push(true);
  await new Promise((r) => setTimeout(r, 50));
  runner.stop();
  fs.unlinkSync(off);
  assert.deepStrictEqual(calls, []);
});
