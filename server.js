'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { Server } = require('socket.io');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------------------------- SQLite ---------------------------- */
const db = new Database(path.join(DATA_DIR, 'nexa.db'));
db.pragma('journal_mode = WAL');
db.exec(`
create table if not exists users(id text primary key, phone text unique not null, username text unique not null collate nocase, pass text not null, data text not null, created integer not null);
create table if not exists sessions(token text primary key, user_id text not null, created integer not null);
create table if not exists chats(id text primary key, data text not null, created integer not null);
create table if not exists chat_members(chat_id text not null, user_id text not null, unread integer not null default 0, primary key(chat_id, user_id));
create index if not exists cm_user on chat_members(user_id);
create table if not exists messages(id text primary key, chat_id text not null, t integer not null, data text not null, exp integer, gw_end integer);
create index if not exists msg_chat on messages(chat_id, t);
create table if not exists stickers(id integer primary key autoincrement, data text not null);
create table if not exists settings(k text primary key, v text);
insert or ignore into settings(k, v) values('secret', '11');
`);

const st = {
  userById: db.prepare('select * from users where id=?'),
  userByPhone: db.prepare('select * from users where phone=?'),
  userByName: db.prepare('select id from users where username=?'),
  allUsers: db.prepare('select * from users'),
  countUsers: db.prepare('select count(*) n from users'),
  addUser: db.prepare('insert into users(id,phone,username,pass,data,created) values(?,?,?,?,?,?)'),
  setUser: db.prepare('update users set data=? where id=?'),
  addSess: db.prepare('insert into sessions(token,user_id,created) values(?,?,?)'),
  sess: db.prepare('select user_id from sessions where token=?'),
  delSess: db.prepare('delete from sessions where token=?'),
  chat: db.prepare('select data from chats where id=?'),
  upChat: db.prepare('insert into chats(id,data,created) values(?,?,?) on conflict(id) do update set data=excluded.data'),
  chanByName: db.prepare("select id from chats where json_extract(data,'$.type')='channel' and lower(json_extract(data,'$.username'))=?"),
  allChans: db.prepare("select id, data from chats where json_extract(data,'$.type')='channel' and json_extract(data,'$.pub')=1"),
  chatsOf: db.prepare('select chat_id, unread from chat_members where user_id=?'),
  members: db.prepare('select user_id from chat_members where chat_id=?'),
  addMem: db.prepare('insert or ignore into chat_members(chat_id,user_id) values(?,?)'),
  delMem: db.prepare('delete from chat_members where chat_id=? and user_id=?'),
  unread: db.prepare('select unread from chat_members where chat_id=? and user_id=?'),
  incUnread: db.prepare('update chat_members set unread=unread+1 where chat_id=? and user_id=?'),
  setUnread: db.prepare('update chat_members set unread=? where chat_id=? and user_id=?'),
  dm: db.prepare("select c.id from chats c join chat_members a on a.chat_id=c.id and a.user_id=? join chat_members b on b.chat_id=c.id and b.user_id=? where json_extract(c.data,'$.type')='dm'"),
  msgs: db.prepare('select data from messages where chat_id=? order by t desc, rowid desc limit ?'),
  msg: db.prepare('select * from messages where id=?'),
  addMsg: db.prepare('insert into messages(id,chat_id,t,data,exp,gw_end) values(?,?,?,?,?,?)'),
  updMsg: db.prepare('update messages set data=?, exp=?, gw_end=? where id=?'),
  delMsg: db.prepare('delete from messages where id=?'),
  expired: db.prepare('select id, chat_id from messages where exp is not null and exp<=?'),
  gwDue: db.prepare('select * from messages where gw_end is not null and gw_end<=?'),
  stickers: db.prepare('select data from stickers order by id'),
  addSticker: db.prepare('insert into stickers(data) values(?)'),
  getSet: db.prepare('select v from settings where k=?'),
  setSet: db.prepare('insert into settings(k,v) values(?,?) on conflict(k) do update set v=excluded.v'),
  stats: db.prepare("select (select count(*) from users) users, (select count(*) from chats where json_extract(data,'$.type')<>'fav') chats, (select count(*) from messages) msgs")
};

/* ---------------------------- helpers ---------------------------- */
const P = JSON.parse, JS = JSON.stringify, now = () => Date.now();
const rid = () => crypto.randomBytes(6).toString('hex');
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const imgOk = s => (typeof s === 'string' && s.startsWith('data:image/') && s.length < 500000 ? s : undefined);
const hashPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex'); };
const checkPw = (pw, h) => { const [salt, hex] = h.split(':'); const a = Buffer.from(hex, 'hex'), b = crypto.scryptSync(pw, salt, 32); return a.length === b.length && crypto.timingSafeEqual(a, b); };

const conn = new Map(); // userId -> число открытых соединений
const online = id => (conn.get(id) || 0) > 0;
const userRow = id => (typeof id === 'string' ? st.userById.get(id) : undefined);
const isDev = id => { const r = userRow(id); return !!(r && P(r.data).dev); };
const pubUser = (r, self) => {
  const d = P(r.data);
  const u = { id: r.id, phone: r.phone, username: r.username, name: d.name, about: d.about, city: d.city, avatar: d.avatar, badges: d.badges || [], verified: !!d.verified, dev: !!d.dev, ghost: !!d.ghost, online: online(r.id) };
  if (self) u.contacts = d.contacts || [];
  return u;
};

const chatMeta = id => { const r = typeof id === 'string' ? st.chat.get(id) : null; return r ? { id, ...P(r.data) } : null; };
const isAdm = (c, u) => c.type !== 'dm' && (c.owner === u || (c.admins || []).includes(u));
const saveChat = c => {
  const { id, msgs, unread, ...m } = c;
  db.transaction(() => {
    st.upChat.run(id, JS(m), now());
    const keep = new Set(m.members || []);
    st.members.all(id).forEach(r => { if (!keep.has(r.user_id)) st.delMem.run(id, r.user_id); });
    keep.forEach(u => st.addMem.run(id, u));
  })();
};
const recent = (cid, n = 200) => st.msgs.all(cid, n).reverse().map(r => P(r.data));
const unreadOf = (cid, u) => (st.unread.get(cid, u) || {}).unread || 0;
const profiles = (c, target) => {
  let ids = c.members || [];
  if (c.type === 'channel' && ids.length > 60) ids = [...new Set([...(c.admins || []), c.owner, target].filter(Boolean))];
  return ids.map(id => userRow(id)).filter(Boolean).map(r => pubUser(r, r.id === target));
};

/* ---------------------------- http + socket.io ---------------------------- */
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.json({ ok: true }));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 25e6 });

const toUser = (id, ev, p) => io.to('u:' + id).emit(ev, p);
const toMembers = (c, ev, p) => (c.members || []).forEach(u => toUser(u, ev, p));
const sendChat = (u, cid) => {
  const c = chatMeta(cid);
  if (!c || !(c.members || []).includes(u)) return toUser(u, 'chat:drop', cid);
  toUser(u, 'chat:full', { chat: { ...c, msgs: recent(cid), unread: { [u]: unreadOf(cid, u) } }, users: profiles(c, u) });
};
const payload = u => {
  const chats = st.chatsOf.all(u).map(r => { const c = chatMeta(r.chat_id); return c && { ...c, msgs: recent(r.chat_id), unread: { [u]: r.unread } }; }).filter(Boolean);
  const map = new Map();
  const add = r => { if (r) map.set(r.id, pubUser(r, r.id === u)); };
  add(userRow(u));
  chats.forEach(c => profiles(c, u).forEach(p => map.set(p.id, p)));
  (P(userRow(u).data).contacts || []).forEach(id => add(userRow(id)));
  return { users: [...map.values()], chats, stickers: st.stickers.all().map(r => r.data), secret: isDev(u) ? st.getSet.get('secret').v : '' };
};
const login = (s, id, token, cb) => {
  s.data.uid = id; s.data.token = token; s.join('u:' + id);
  conn.set(id, (conn.get(id) || 0) + 1);
  io.emit('user:upd', { id, online: true });
  cb({ token, uid: id, ...payload(id) });
};
const leave = s => {
  const id = s.data.uid; if (!id) return;
  s.leave('u:' + id); s.data.uid = null;
  const n = Math.max((conn.get(id) || 1) - 1, 0); conn.set(id, n);
  io.emit('user:upd', { id, online: n > 0 });
};

/* ---------------------------- сообщения ---------------------------- */
function addMsg(me, cid, m) {
  const c = chatMeta(cid);
  if (!c || !c.members.includes(me) || !m || typeof m.id !== 'string' || m.id.length > 64 || st.msg.get(m.id)) return false;
  const bot = m.from === 'bot' || m.from === 'giveaway_bot';
  if (m.from !== me && !bot) return false;
  if (c.type === 'channel' && !isAdm(c, me)) return false;
  if (c.type === 'dm' && c.blocked) return false;
  const x = { ...m, t: now() };
  delete x.seen;
  if (x.gw) {
    if (!isAdm(c, me)) delete x.gw;
    else x.gw = { prize: str(x.gw.prize, 100), n: Math.max(1, Math.min(100, +x.gw.n || 1)), end: Math.min(Math.max(+x.gw.end || 0, now() + 5000), now() + 30 * 864e5), parts: [], done: false, winners: [] };
  }
  const json = JS(x);
  if (json.length > 20e6) return false;
  st.addMsg.run(x.id, cid, x.t, json, x.exp || null, x.gw ? x.gw.end : null);
  c.members.forEach(u => { if (u !== me) { st.incUnread.run(cid, u); toUser(u, 'unread', { c: cid, n: unreadOf(cid, u) }); } });
  toMembers(c, 'msg:add', { c: cid, m: x });
  return true;
}

function finish(row) {
  const x = P(row.data), g = x.gw;
  if (!g || g.done) return;
  g.done = true;
  g.winners = [...g.parts].sort(() => Math.random() - 0.5).slice(0, g.n).map(id => { const u = userRow(id); return u ? P(u.data).name : 'Участник'; });
  st.updMsg.run(JS(x), x.exp || null, null, x.id);
  const c = chatMeta(row.chat_id);
  if (c) toMembers(c, 'msg:set', { c: row.chat_id, m: x });
}

setInterval(() => {
  try {
    const t = now(), gone = {};
    st.expired.all(t).forEach(r => { st.delMsg.run(r.id); (gone[r.chat_id] = gone[r.chat_id] || []).push(r.id); });
    Object.entries(gone).forEach(([cid, ids]) => { const c = chatMeta(cid); if (c) toMembers(c, 'msg:del', { c: cid, ids }); });
    st.gwDue.all(t).forEach(finish);
  } catch (e) { console.error('tick', e); }
}, 1000);

/* ---------------------------- соединения ---------------------------- */
io.on('connection', s => {
  s.data = {};
  const on = (ev, fn) => s.on(ev, (...a) => {
    try {
      if (!s.data.uid) { const cb = a[a.length - 1]; if (typeof cb === 'function') cb(null); return; }
      fn(s.data.uid, ...a);
    } catch (e) { console.error(ev, e); }
  });

  s.on('auth:enter', (f, cb) => {
    if (typeof cb !== 'function') return;
    try {
      f = f || {};
      const ph = '+' + String(f.phone || '').replace(/\D/g, ''), pw = String(f.password || '');
      if (ph.length < 8 || ph.length > 17) return cb({ err: 'Введите корректный номер телефона' });
      if (pw.length < 6) return cb({ err: 'Пароль — не короче 6 символов' });
      let r = st.userByPhone.get(ph);
      if (r) {
        if (!checkPw(pw, r.pass)) return cb({ err: 'Неверный пароль' });
      } else {
        const un = String(f.username || '').replace('@', '').toLowerCase();
        if (!/^[a-z0-9_]{3,32}$/.test(un)) return cb({ err: 'Новый номер: укажите @username (3–32 символа: a-z, 0-9, _)' });
        if (st.userByName.get(un)) return cb({ err: '@username уже занят' });
        if (!str(f.name, 60).trim()) return cb({ err: 'Введите имя' });
        const first = st.countUsers.get().n === 0, id = rid();
        const d = { name: str(f.name, 60).trim(), about: str(f.about, 200), city: str(f.city, 40), avatar: imgOk(f.avatar), badges: first ? ['Разработчик', 'Первопроходец'] : [], verified: first, dev: first, contacts: [] };
        st.addUser.run(id, ph, un, hashPw(pw), JS(d), now());
        saveChat({ id: rid(), type: 'fav', title: 'Избранное', members: [id], owner: id, admins: [id], muted: [], pub: 0 });
        r = st.userById.get(id);
      }
      leave(s);
      const token = crypto.randomBytes(24).toString('hex');
      st.addSess.run(token, r.id, now());
      login(s, r.id, token, cb);
    } catch (e) { console.error(e); cb({ err: 'Ошибка сервера' }); }
  });

  s.on('auth:token', (t, cb) => {
    if (typeof cb !== 'function') return;
    const r = typeof t === 'string' ? st.sess.get(t) : null;
    if (!r || !userRow(r.user_id)) return cb({ err: 'bad_token' });
    leave(s); login(s, r.user_id, t, cb);
  });
  s.on('auth:logout', () => { if (s.data.token) st.delSess.run(s.data.token); s.data.token = null; leave(s); });
  s.on('disconnect', () => leave(s));

  /* профиль */
  on('user:set', (me, u) => {
    if (!u) return;
    const row = userRow(u.id); if (!row) return;
    const mine = u.id === me, dev = isDev(me);
    if (!mine && !dev) return;
    const d = P(row.data);
    ['name', 'about', 'city'].forEach(k => { if (typeof u[k] === 'string') d[k] = str(u[k], k === 'about' ? 200 : 60); });
    if ('avatar' in u) d.avatar = imgOk(u.avatar);
    if (mine && Array.isArray(u.contacts)) d.contacts = u.contacts.filter(x => typeof x === 'string' && userRow(x)).slice(0, 1000);
    if (mine && dev && typeof u.ghost === 'boolean') d.ghost = u.ghost;
    if (dev) {
      if (typeof u.verified === 'boolean') d.verified = u.verified;
      if (Array.isArray(u.badges)) d.badges = u.badges.filter(b => typeof b === 'string').slice(0, 6).map(b => str(b, 30));
    }
    st.setUser.run(JS(d), u.id);
    io.emit('user:upd', pubUser(userRow(u.id), false));
  });

  /* поиск */
  on('search', (me, q, cb) => {
    if (typeof cb !== 'function') return;
    const t = str(q, 60).trim().toLowerCase().replace(/^@/, ''), dig = t.replace(/\D/g, '');
    if (!t) return cb({ people: [], chans: [] });
    const people = st.allUsers.all().filter(r => r.id !== me).filter(r => {
      const d = P(r.data);
      return r.username.toLowerCase().includes(t) || String(d.name || '').toLowerCase().includes(t) || (dig.length >= 4 && r.phone.replace(/\D/g, '').includes(dig));
    }).slice(0, 20).map(r => pubUser(r, false));
    const chans = st.allChans.all().map(r => ({ id: r.id, ...P(r.data) })).filter(c => String(c.title || '').toLowerCase().includes(t) || String(c.username || '').toLowerCase().includes(t)).slice(0, 20);
    cb({ people, chans });
  });
  on('chan:preview', (me, id, cb) => {
    if (typeof cb !== 'function') return;
    const c = chatMeta(id);
    if (!c || c.type !== 'channel' || !c.pub) return cb(null);
    cb({ chat: { ...c, msgs: recent(id, 100), unread: {} }, users: profiles(c, me) });
  });
  on('chat:get', (me, cid) => sendChat(me, cid));
  on('chat:read', (me, cid) => { st.setUnread.run(0, cid, me); toUser(me, 'unread', { c: cid, n: 0 }); });

  /* чаты */
  on('chat:set', (me, c) => {
    if (!c || typeof c.id !== 'string' || c.id.length > 64) return;
    const old = chatMeta(c.id);
    const clean = x => {
      const { id, msgs, unread, ...m } = x;
      m.title = str(m.title, 80);
      if (m.description) m.description = str(m.description, 300);
      if (m.username) m.username = str(m.username, 32).toLowerCase();
      if ('avatar' in m) m.avatar = imgOk(m.avatar);
      m.members = [...new Set((Array.isArray(m.members) ? m.members : []).filter(u => userRow(u)))].slice(0, 5000);
      m.admins = (Array.isArray(m.admins) ? m.admins : []).filter(u => m.members.includes(u));
      m.muted = (Array.isArray(m.muted) ? m.muted : []).filter(u => m.members.includes(u));
      m.pub = m.pub ? 1 : 0;
      return m;
    };
    if (!old) {
      const m = clean(c);
      if (!['dm', 'group', 'channel', 'bot', 'gwbot', 'mybot'].includes(m.type) || !m.members.includes(me)) return;
      if (m.type === 'dm') {
        if (m.members.length !== 2) return;
        const dup = st.dm.get(m.members[0], m.members[1]);
        if (dup) { sendChat(me, dup.id); toUser(me, 'chat:drop', c.id); return; }
        delete m.owner; m.admins = []; m.pub = 0;
      } else {
        m.owner = me; if (!m.admins.includes(me)) m.admins.push(me);
        if (!['group', 'channel'].includes(m.type)) { m.members = [me]; m.pub = 0; }
        if (m.type === 'group') m.pub = 0;
      }
      if (m.type === 'channel') {
        m.pub = 1;
        if (!m.username || st.chanByName.get(m.username)) { toUser(me, 'toast', 'Этот @username уже занят или некорректен'); toUser(me, 'chat:drop', c.id); return; }
      }
      if (JS(m).length > 6e5) return;
      saveChat({ id: c.id, ...m });
      (Array.isArray(c.msgs) ? c.msgs : []).slice(0, 50).forEach(x => addMsg(me, c.id, x));
      chatMeta(c.id).members.forEach(u => sendChat(u, c.id));
      return;
    }
    if (!old.members.includes(me) && !(old.pub && (c.members || []).includes(me))) return sendChat(me, c.id);
    let m;
    if (isAdm(old, me)) {
      m = clean(c); m.type = old.type; m.owner = old.owner;
      if (!m.members.includes(old.owner)) m.members.push(old.owner);
      if (!m.admins.includes(old.owner)) m.admins.push(old.owner);
      if (old.type === 'channel') m.username = old.username;
    } else {
      m = { ...old };
      const had = old.members.includes(me), has = (c.members || []).includes(me);
      if (!had && has && old.pub) m.members = [...old.members, me];
      else if (had && !has && old.owner !== me) m.members = old.members.filter(x => x !== me);
      if (m.members.includes(me)) m.muted = (old.muted || []).filter(x => x !== me).concat((c.muted || []).includes(me) ? [me] : []);
      if (old.type === 'dm' && had && typeof c.blocked === 'boolean') m.blocked = c.blocked;
    }
    if (JS(m).length > 6e5) return;
    saveChat({ id: c.id, ...m });
    const nw = chatMeta(c.id);
    const added = nw.members.filter(u => !old.members.includes(u)), removed = old.members.filter(u => !nw.members.includes(u));
    nw.members.filter(u => !added.includes(u)).forEach(u => toUser(u, 'chat:meta', { chat: nw, users: profiles(nw, u) }));
    added.forEach(u => sendChat(u, c.id));
    removed.forEach(u => toUser(u, 'chat:drop', c.id));
  });

  /* сообщения */
  on('msg:add', (me, p) => { if (p && !addMsg(me, p.c, p.m) && typeof p.c === 'string') sendChat(me, p.c); });
  on('msg:set', (me, p) => {
    if (!p || !p.m) return;
    const row = st.msg.get(p.m.id); if (!row) return;
    const old = P(row.data), c = chatMeta(row.chat_id);
    if (!c || !c.members.includes(me)) return;
    let n;
    if (old.from === me || isAdm(c, me)) n = { ...p.m, id: old.id, from: old.from, t: old.t, gw: old.gw, seen: old.seen || p.m.seen };
    else {
      n = { ...old, rx: p.m.rx && typeof p.m.rx === 'object' ? p.m.rx : old.rx, seen: old.seen || p.m.seen };
      if (c.type === 'dm') n.pin = p.m.pin;
    }
    const json = JS(n); if (json.length > 20e6) return;
    st.updMsg.run(json, n.exp || null, n.gw && !n.gw.done ? n.gw.end : null, n.id);
    toMembers(c, 'msg:set', { c: row.chat_id, m: n });
  });
  on('msg:del', (me, p) => {
    if (!p || !Array.isArray(p.ids)) return;
    const c = chatMeta(p.c); if (!c || !c.members.includes(me)) return;
    const ok = []; let bad = false;
    p.ids.slice(0, 5000).forEach(id => {
      const row = st.msg.get(id); if (!row || row.chat_id !== p.c) return;
      if (P(row.data).from === me || isAdm(c, me)) { st.delMsg.run(id); ok.push(id); } else bad = true;
    });
    if (ok.length) toMembers(c, 'msg:del', { c: p.c, ids: ok });
    if (bad) sendChat(me, p.c);
  });

  /* розыгрыши */
  on('gw:join', (me, p) => {
    const row = p && st.msg.get(p.m); if (!row) return;
    const c = chatMeta(row.chat_id); if (!c || !c.members.includes(me)) return;
    const x = P(row.data), g = x.gw;
    if (!g || g.done || g.end <= now()) return;
    if (!g.parts.includes(me)) g.parts.push(me);
    st.updMsg.run(JS(x), x.exp || null, g.end, x.id);
    toMembers(c, 'msg:set', { c: row.chat_id, m: x });
  });
  on('gw:finish', (me, p) => {
    const row = p && st.msg.get(p.m); if (!row) return;
    const c = chatMeta(row.chat_id);
    if (c && c.members.includes(me) && isAdm(c, me)) finish(row);
  });

  /* секретный код, Dev-панель */
  on('gate', (me, code, cb) => { if (typeof cb === 'function') cb(str(code, 50).trim() === st.getSet.get('secret').v); });
  on('dev:secret', (me, v) => { v = str(v, 50).trim(); if (v && isDev(me)) st.setSet.run('secret', v); });
  on('dev:stats', (me, cb) => { if (typeof cb === 'function' && isDev(me)) cb(st.stats.get()); });
  on('sticker:add', (me, src) => { if (isDev(me) && imgOk(src)) { st.addSticker.run(src); io.emit('sticker:add', src); } });
});

server.listen(PORT, '0.0.0.0', () => console.log('Nexa запущен: http://0.0.0.0:' + PORT));
const stop = () => { try { db.close(); } catch (e) {} process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
