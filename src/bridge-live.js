// タブの様子を koach os に置き、スマホやブラウザから届いた返事を受け取る。
//
// 本人 (2026-11-16):「スマホから見たり答えたり」「ブラウザで見ていたら、こっちに切り替える動作」
//
// ⚠️ Mac の入口は外に開けない。こちらから koach os のサーバーに置きに行き、取りに行く。
//    サーバー側は koach-os-app-live の backend/routers/bridge_live.py。
// ⚠️ 外から来るのは「返事の文」「許可」「断る」の 3 つだけ。それ以外の種類は捨てる。
//    文は control-server と同じ sanitize を通す (Ctrl-C や ESC を流させない)。
// ⚠️ ~/.claude-code-app/control-off があれば外からの返事は全部断る (control-server と同じ札)。
//    ~/.claude-code-app/live-off があれば、様子を送ること自体をやめる。
// ⚠️ 送るのはタブ名・作業フォルダ名・状態・最後の数行・許可の中身。サーバーはメモリに置くだけ。
//
// electron に依存させない (テストで押さえるため)。

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const promptDetect = require('./prompt-detect');
const { sanitize } = require('./control-server');

const DIR = path.join(os.homedir(), '.claude-code-app');
const LIVE_OFF = path.join(DIR, 'live-off');
const CONTROL_OFF = path.join(DIR, 'control-off');

const MAX_TAIL = 1500;
const TAIL_LINES = 15;
const WAITING_WINDOW_MS = 2 * 60 * 60 * 1000;   // 返事を返してから 2 時間は「返事待ち」に出す
const HEARTBEAT_MS = 15000;
const PUSH_MIN_MS = 3000;
const POLL_WAIT_SEC = 25;

function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }

// 中継の場所。hub-config の apiUrl は …/api/hub なので、末尾の /hub を外す
function liveBase(hubUrl) {
  const u = String(hubUrl || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u + '/')) return '';
  return u.replace(/\/hub$/, '') + '/bridge-live';
}

function tailOf(buf) {
  const lines = promptDetect.cleanTail(String(buf || ''), MAX_TAIL * 3)
    .split(/\r?\n|\r/).map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  return lines.slice(-TAIL_LINES).join('\n').slice(-MAX_TAIL);
}

function stateOf(s, buf, now) {
  if (s.exited) return 'exited';
  if (s.mode === 'chat') {
    if (s.pendingPermissions && s.pendingPermissions.size) return 'permission';
    if (s.busy) return 'working';
    if (s.lastTurnEndAt && now - s.lastTurnEndAt < WAITING_WINDOW_MS) return 'waiting';
    return s.sleeping ? 'sleeping' : 'idle';
  }
  if (s.sleeping) return 'sleeping';
  if (promptDetect.isAwaitingUser(String(buf || ''))) return 'permission';
  if (s.lastOutputAt && now - s.lastOutputAt < 4000) return 'working';
  return 'idle';
}

function permsOf(s) {
  if (!s.pendingPermissions) return [];
  const out = [];
  for (const [rid, p] of s.pendingPermissions) {
    const i = (p && p.input) || {};
    const detail = i.command || i.file_path || i.url || i.path || JSON.stringify(i);
    out.push({ request_id: String(rid).slice(0, 120), tool: String((p && p.tool) || '').slice(0, 80), detail: String(detail || '').slice(0, 600) });
    if (out.length >= 8) break;
  }
  return out;
}

function buildSnapshot(sessions, buffers, now = Date.now()) {
  const tabs = [];
  for (const [id, s] of sessions) {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(String(id))) continue;
    const buf = buffers.get(id);
    tabs.push({
      id: String(id),
      name: String(s.name || '').slice(0, 120),
      project: path.basename(String(s.cwd || '')).slice(0, 120),
      mode: String(s.mode || '').slice(0, 16),
      state: stateOf(s, buf, now),
      idle_sec: s.lastOutputAt ? Math.max(0, Math.round((now - s.lastOutputAt) / 1000)) : null,
      // 眠っているタブの画面は前回のもの。中身は出さない
      tail: s.sleeping && s.mode !== 'chat' ? '' : tailOf(buf),
      perms: s.mode === 'chat' ? permsOf(s) : [],
      conversation_id: String(s.conversationId || '').slice(0, 64),
    });
    if (tabs.length >= 80) break;
  }
  return { tabs };
}

// 届いた返事を 1 件入れる。{ok, note} を返す
function applyCommand(cmd, sessions, { notify, buffers, controlOff = CONTROL_OFF } = {}) {
  if (!cmd || typeof cmd !== 'object') return { ok: false, note: '形が違います' };
  if (exists(controlOff)) return { ok: false, note: 'Mac 側で止めてあります (control-off)' };
  const s = sessions.get(String(cmd.tab_id || ''));
  if (!s) return { ok: false, note: 'そのタブはもうありません' };
  if (cmd.kind === 'text') {
    const text = sanitize(cmd.text).trim();
    if (!text) return { ok: false, note: '返事が空です' };
    if (s.mode === 'chat' && s.chat) {
      return s.chat.submit(text) ? { ok: true, note: '会話に入れました' } : { ok: false, note: '入れられませんでした' };
    }
    if (!s.pty || s.exited) return { ok: false, note: 'このタブは止まっています' };
    if (s.sleeping && s.wake) s.wake();
    // 選択肢の画面は数字 1 つで決まる。改行を足すと次の画面まで進めてしまう
    const pick = /^\d$/.test(text) && promptDetect.isAwaitingUser(String((buffers && buffers.get(String(cmd.tab_id))) || ''));
    s.pty.write(pick ? text : `${text}\r`);
    return { ok: true, note: pick ? `「${text}」を選びました` : '端末に入れました' };
  }
  if (cmd.kind === 'allow' || cmd.kind === 'deny') {
    if (s.mode !== 'chat' || !s.chat) return { ok: false, note: 'このタブでは許可を外から出せません' };
    const rid = String(cmd.request_id || '');
    if (!s.pendingPermissions || !s.pendingPermissions.has(rid)) return { ok: false, note: 'その問い合わせはもう終わっています' };
    const allow = cmd.kind === 'allow';
    const ok = !!s.chat.respondPermission(rid, allow);
    if (ok && notify) notify(cmd.tab_id, { kind: 'permission-resolved', requestId: rid, allow, by: 'remote' });
    return ok ? { ok: true, note: allow ? '許可しました' : '断りました' } : { ok: false, note: '返せませんでした' };
  }
  return { ok: false, note: '知らない種類です' };
}

// 画面の「あなた待ち」と Dock の数のための軽い版 (最後の数行は作らない)
function statesOf(sessions, buffers, now = Date.now()) {
  const out = [];
  for (const [id, s] of sessions) out.push({ id: String(id), state: stateOf(s, buffers.get(id), now) });
  return out;
}

function hashOf(snap) {
  return crypto.createHash('sha1').update(JSON.stringify(snap.tabs.map((t) => ({ ...t, idle_sec: t.state === 'working' ? 0 : Math.floor((t.idle_sec || 0) / 60) })))).digest('hex');
}

// 置きに行く・取りに行くを回す。止めるときは返り値の stop()
function startBridgeLive({ conn, snapshot, apply, fetchImpl = fetch, log = () => {}, app = '', liveOff = LIVE_OFF }) {
  let stopped = false;
  let lastHash = '';
  let lastPush = 0;
  let pushing = false;
  let failCount = 0;

  const headers = () => ({ 'Content-Type': 'application/json', ...(conn().headers || {}) });
  const base = () => liveBase(conn().url);

  async function push(force) {
    if (stopped || pushing || exists(liveOff)) return;
    const b = base();
    if (!b) return;
    const snap = snapshot();
    const h = hashOf(snap);
    const now = Date.now();
    if (!force && h === lastHash && now - lastPush < HEARTBEAT_MS) return;
    if (!force && now - lastPush < PUSH_MIN_MS) return;
    pushing = true;
    try {
      const r = await fetchImpl(`${b}/tabs`, { method: 'PUT', headers: headers(), body: JSON.stringify({ ...snap, app }) });
      if (r.ok) { lastHash = h; lastPush = now; } else log(`live push ${r.status}`);
    } catch (e) { log(`live push 失敗: ${e.message}`); } finally { pushing = false; }
  }

  async function pollLoop() {
    while (!stopped) {
      const b = base();
      if (!b || exists(liveOff)) { await sleep(10000); continue; }
      try {
        const r = await fetchImpl(`${b}/commands?wait=${POLL_WAIT_SEC}`, { headers: headers() });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        failCount = 0;
        for (const cmd of (j.commands || []).slice(0, 20)) {
          let res;
          try { res = apply(cmd); } catch (e) { res = { ok: false, note: String(e.message || e).slice(0, 200) }; }
          log(`live ${cmd.kind} ${cmd.tab_id} → ${res.ok ? 'ok' : 'ng'} ${res.note}`);
          if (/^[0-9a-f]{32}$/.test(String(cmd.id || ''))) {
            fetchImpl(`${b}/commands/${cmd.id}/result`, { method: 'POST', headers: headers(), body: JSON.stringify(res) }).catch(() => {});
          }
        }
        if ((j.commands || []).length) setTimeout(() => push(true), 800);
      } catch (e) {
        failCount += 1;
        if (failCount === 1 || failCount % 20 === 0) log(`live poll 失敗: ${e.message}`);
        await sleep(Math.min(60000, 2000 * 2 ** Math.min(failCount, 5)));
      }
    }
  }

  const timer = setInterval(() => push(false), 2000);
  if (timer.unref) timer.unref();
  pollLoop();
  return { stop: () => { stopped = true; clearInterval(timer); }, push };
}

function sleep(ms) { return new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }); }

module.exports = { liveBase, tailOf, stateOf, statesOf, permsOf, buildSnapshot, applyCommand, startBridgeLive, hashOf, LIVE_OFF };
