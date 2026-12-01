const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

// ห้องทั้งหมดเก็บในหน่วยความจำ (รีสตาร์ทเซิร์ฟเวอร์แล้วหาย)
const rooms = new Map();
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TTLS = [30, 300, 3600];

const clean = (s, n) => String(s || '').trim().slice(0, n);
const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function genCode() {
  let c;
  do {
    c = Array.from({ length: 6 }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join('');
  } while (rooms.has(c));
  return c;
}

// ค้นหาห้องสาธารณะด้วยชื่อหรือรหัส
app.get('/api/rooms', (req, res) => {
  const q = clean(req.query.q, 30).toLowerCase();
  const list = [...rooms.values()]
    .filter(r => r.isPublic && (!q || r.name.toLowerCase().includes(q) || r.code.toLowerCase().includes(q)))
    .sort((a, b) => b.members.size - a.members.size)
    .slice(0, 30)
    .map(r => ({ code: r.code, name: r.name, count: r.members.size, ttl: r.ttl }));
  res.json(list);
});

io.on('connection', socket => {
  let cur = null;
  let nick = 'Guest';
  let last = 0;

  const leave = () => {
    if (!cur) return;
    const r = rooms.get(cur);
    socket.leave(cur);
    if (r) {
      r.members.delete(socket.id);
      io.to(cur).emit('sys', { text: nick + ' ออกจากห้อง', count: r.members.size });
      if (!r.members.size) {
        r.timer = setTimeout(() => { if (!r.members.size) rooms.delete(r.code); }, 120000);
      }
    }
    cur = null;
  };

  socket.on('create', (d, cb) => {
    d = d || {};
    const code = genCode();
    rooms.set(code, {
      code,
      name: clean(d.name, 30) || 'ห้องไม่มีชื่อ',
      isPublic: !!d.isPublic,
      ttl: TTLS.includes(+d.ttl) ? +d.ttl : 300,
      members: new Set(),
      msgs: []
    });
    cb({ ok: true, code });
  });

  socket.on('join', (d, cb) => {
    d = d || {};
    const r = rooms.get(clean(d.code, 10).toUpperCase());
    if (!r) return cb({ ok: false });
    leave();
    clearTimeout(r.timer);
    nick = clean(d.nick, 20) || 'Guest';
    cur = r.code;
    r.members.add(socket.id);
    socket.join(cur);
    socket.to(cur).emit('sys', { text: nick + ' เข้าห้อง', count: r.members.size });
    cb({
      ok: true,
      room: { code: r.code, name: r.name, ttl: r.ttl },
      count: r.members.size,
      msgs: r.msgs
    });
  });

  socket.on('msg', text => {
    const r = rooms.get(cur);
    text = clean(text, 500);
    const now = Date.now();
    if (!r || !text || now - last < 300) return;
    last = now;
    const m = { id: rid(), sid: socket.id, nick, text, ts: now };
    r.msgs.push(m);
    io.to(r.code).emit('msg', m);
    setTimeout(() => {
      r.msgs = r.msgs.filter(x => x.id !== m.id);
      io.to(r.code).emit('expire', m.id);
    }, r.ttl * 1000);
  });

  socket.on('leave', leave);
  socket.on('disconnect', leave);
});

server.listen(process.env.PORT || 3000, () => console.log('woob is running'));
