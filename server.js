const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const MAX_FILE = (Number(process.env.MAX_FILE_MB) || 25) * 1024 * 1024;
const MAX_STORAGE = (Number(process.env.MAX_STORAGE_MB) || 1024) * 1024 * 1024;
// ห้องที่ไม่มีคนจะถูกลบหลังเวลานี้ (เผื่อรีเฟรชหน้าหรือเน็ตหลุด)
const EMPTY_MINUTES = Number(process.env.EMPTY_ROOM_MINUTES ?? 2);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ROOM_DIR = path.join(DATA_DIR, 'rooms');
const FILE_DIR = path.join(DATA_DIR, 'files');
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

fs.mkdirSync(ROOM_DIR, { recursive: true });
fs.mkdirSync(FILE_DIR, { recursive: true });

const clean = (s, n) => String(s || '').trim().slice(0, n);
const rid = () => crypto.randomBytes(16).toString('hex');

/* ---------- ที่เก็บข้อมูล: หนึ่งห้องต่อหนึ่งไฟล์ .jsonl (บรรทัดแรกคือข้อมูลห้อง ต่อด้วยข้อความ) ---------- */

const rooms = new Map();
const tokens = new Map(); // token ของคนที่อยู่ในห้อง ใช้ยืนยันตอนอัปโหลด
let used = 0;             // ขนาดไฟล์ทั้งหมดบนดิสก์
let reserved = 0;         // พื้นที่ที่จองไว้ให้ไฟล์ที่กำลังอัปโหลด

const roomPath = code => path.join(ROOM_DIR, code + '.jsonl');

function addRoom(meta) {
  const r = { ...meta, members: new Set(), msgs: [], files: new Map() };
  rooms.set(r.code, r);
  return r;
}

function index(r, m) {
  r.msgs.push(m);
  if (m.file) r.files.set(m.file.id, m.file);
}

function loadRooms() {
  for (const name of fs.readdirSync(ROOM_DIR)) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(ROOM_DIR, name);
    const raw = fs.readFileSync(full, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    let room;
    try { room = addRoom(JSON.parse(lines[0])); } catch (e) { console.warn('ข้ามไฟล์ห้องที่เสีย:', name); continue; }
    for (const line of lines.slice(1)) {
      try {
        const m = JSON.parse(line);
        index(room, m);
        if (m.file) used += m.file.size;
      } catch (e) { console.warn('ข้ามบรรทัดที่เสียใน', name); }
    }
    // ถ้าเซิร์ฟเวอร์ดับกลางการเขียน บรรทัดสุดท้ายอาจค้างครึ่งเดียว ปิดบรรทัดก่อนเขียนต่อ
    if (!raw.endsWith('\n')) fs.appendFileSync(full, '\n');
  }
  // ลบไฟล์อัปโหลดที่ค้างครึ่งทาง และไฟล์ที่ไม่มีห้องไหนอ้างถึงแล้ว
  const keep = new Set([...rooms.values()].flatMap(r => [...r.files.keys()]));
  for (const name of fs.readdirSync(FILE_DIR)) {
    if (!keep.has(name)) fs.rmSync(path.join(FILE_DIR, name), { force: true });
  }
  // หลังรีสตาร์ททุกห้องยังว่าง ให้เวลาคนต่อกลับเข้ามาก่อนลบ
  rooms.forEach(scheduleDelete);
}

function deleteRoom(r) {
  clearTimeout(r.timer);
  rooms.delete(r.code);
  fs.rmSync(roomPath(r.code), { force: true });
  for (const f of r.files.values()) {
    used -= f.size;
    fs.rm(path.join(FILE_DIR, f.id), { force: true }, () => {});
  }
}

function scheduleDelete(r) {
  clearTimeout(r.timer);
  r.timer = setTimeout(() => { if (!r.members.size) deleteRoom(r); }, EMPTY_MINUTES * 60000);
}

function genCode() {
  let c;
  do {
    c = Array.from({ length: 6 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join('');
  } while (rooms.has(c));
  return c;
}

function post(r, data) {
  const m = { id: rid(), ts: Date.now(), ...data };
  fs.appendFileSync(roomPath(r.code), JSON.stringify(m) + '\n');
  index(r, m);
  io.to(r.code).emit('msg', m);
  return m;
}

/* ---------- ไฟล์ ---------- */

// แสดงเป็นรูปในหน้าแชทเฉพาะชนิดที่ตรวจจากเนื้อไฟล์แล้วเท่านั้น (ชนิดอื่นรวมถึง SVG/HTML บังคับดาวน์โหลด)
function sniffImage(file) {
  const b = Buffer.alloc(12);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, b, 0, 12, 0); } finally { fs.closeSync(fd); }
  if (b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function cleanFileName(header) {
  let name = '';
  try { name = decodeURIComponent(String(header || '')); } catch (e) {}
  name = name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069/\\]/g, '_').trim().toWellFormed();
  if (!name) return 'file';
  if (name.length <= 120) return name;
  const ext = path.extname(name).slice(0, 12);
  return name.slice(0, 120 - ext.length).toWellFormed() + ext;
}

app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: res => res.set('Cache-Control', 'no-cache') }));
app.get('/vendor/qrcode.js', (req, res) => res.sendFile(require.resolve('qrcode-generator')));

app.post('/api/rooms/:code/files', (req, res) => {
  const fail = (status, error) => { req.resume(); res.status(status).json({ ok: false, error }); };
  const who = tokens.get(req.get('x-token'));
  const r = rooms.get(req.params.code);
  if (!who || !r || who.code !== r.code) return fail(403, 'ต้องอยู่ในห้องก่อนส่งไฟล์');

  const length = Number(req.get('content-length'));
  if (length > MAX_FILE) return fail(413, 'ไฟล์ใหญ่เกิน ' + MAX_FILE / 1048576 + ' MB');
  const claim = Number.isFinite(length) && length > 0 ? length : MAX_FILE;
  if (used + reserved + claim > MAX_STORAGE) return fail(507, 'พื้นที่เก็บไฟล์ของเซิร์ฟเวอร์เต็ม');
  reserved += claim;

  const id = rid();
  const final = path.join(FILE_DIR, id);
  const part = final + '.part';
  const out = fs.createWriteStream(part);
  let size = 0;
  let done = false;

  const finish = (status, error) => {
    if (done) return;
    done = true;
    reserved -= claim;
    if (!error) return;
    req.unpipe(out);
    out.destroy();
    fs.rm(part, { force: true }, () => {});
    if (!res.headersSent && !req.aborted) fail(status, error);
  };

  req.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_FILE || size > claim) finish(413, 'ไฟล์ใหญ่เกินกำหนด');
  });
  req.on('aborted', () => finish(400, 'ยกเลิกการอัปโหลด'));
  out.on('error', () => finish(500, 'บันทึกไฟล์ไม่สำเร็จ'));
  out.on('finish', () => {
    if (done) return;
    if (!size) return finish(400, 'ไฟล์ว่างเปล่า');
    if (rooms.get(r.code) !== r) return finish(410, 'ห้องถูกลบแล้ว');
    try {
      const mime = sniffImage(part);
      fs.renameSync(part, final);
      const file = { id, name: cleanFileName(req.get('x-file-name')), size, image: !!mime, mime: mime || 'application/octet-stream' };
      post(r, { uid: who.uid, nick: who.nick, file });
      used += size;
      finish();
      res.json({ ok: true });
    } catch (e) {
      console.error(e);
      fs.rm(final, { force: true }, () => {});
      finish(500, 'บันทึกไฟล์ไม่สำเร็จ');
    }
  });
  req.pipe(out);
});

app.get('/files/:code/:id', (req, res) => {
  const file = rooms.get(req.params.code)?.files.get(req.params.id);
  if (!file) return res.status(404).send('ไม่พบไฟล์');
  const inline = file.image && !('download' in req.query);
  const encoded = encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const ascii = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  res.set({
    'Content-Type': file.mime,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=86400'
  });
  res.sendFile(path.join(FILE_DIR, file.id), { dotfiles: 'allow' }, err => {
    if (err && !res.headersSent) res.status(404).send('ไม่พบไฟล์');
  });
});

// ใช้ตอนเปิดเว็บผ่าน localhost เพื่อให้ QR ชี้ไปที่ IP ในวงแลน มือถือจะได้สแกนเข้าได้
app.get('/api/lan', (req, res) => {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(req.hostname)) return res.json({ ip: null });
  const nets = Object.values(os.networkInterfaces()).flat();
  const hit = nets.find(n => n.family === 'IPv4' && !n.internal);
  res.json({ ip: hit ? hit.address : null });
});

// ค้นหาห้องสาธารณะด้วยชื่อหรือรหัส
app.get('/api/rooms', (req, res) => {
  const q = clean(req.query.q, 30).toLowerCase();
  const last = r => r.msgs.length ? r.msgs[r.msgs.length - 1].ts : r.createdAt;
  const list = [...rooms.values()]
    .filter(r => r.isPublic && r.members.size && (!q || r.name.toLowerCase().includes(q) || r.code.toLowerCase().includes(q)))
    .sort((a, b) => b.members.size - a.members.size || last(b) - last(a))
    .slice(0, 30)
    .map(r => ({ code: r.code, name: r.name, count: r.members.size }));
  res.json(list);
});

/* ---------- แชท ---------- */

io.on('connection', socket => {
  let cur = null;
  let token = null;
  let lastMsg = 0;
  let lastRoom = 0;

  const leave = () => {
    if (!cur) return;
    const r = rooms.get(cur);
    const who = tokens.get(token);
    tokens.delete(token);
    socket.leave(cur);
    if (r && who) {
      r.members.delete(socket.id);
      io.to(cur).emit('sys', { text: who.nick + ' ออกจากห้อง', count: r.members.size });
      if (!r.members.size) scheduleDelete(r);
    }
    cur = token = null;
  };

  const reply = cb => typeof cb === 'function' ? cb : () => {};

  socket.on('create', (d, cb) => {
    cb = reply(cb);
    d = d || {};
    if (Date.now() - lastRoom < 3000) return cb({ ok: false, error: 'รอสักครู่แล้วลองสร้างอีกครั้ง' });
    lastRoom = Date.now();
    const meta = {
      code: genCode(),
      name: clean(d.name, 30) || 'ห้องไม่มีชื่อ',
      isPublic: !!d.isPublic,
      createdAt: Date.now()
    };
    fs.writeFileSync(roomPath(meta.code), JSON.stringify(meta) + '\n');
    scheduleDelete(addRoom(meta)); // สร้างแล้วไม่มีใครเข้าก็ลบ
    cb({ ok: true, code: meta.code });
  });

  socket.on('join', (d, cb) => {
    cb = reply(cb);
    d = d || {};
    const r = rooms.get(clean(d.code, 10).toUpperCase());
    if (!r) return cb({ ok: false });
    leave();
    clearTimeout(r.timer);
    const nick = clean(d.nick, 20) || 'ผู้ใช้';
    // key เป็นความลับของเครื่องผู้ใช้ ส่วน uid (แฮช) คือสิ่งที่คนอื่นเห็น ใช้บอกว่าข้อความไหนเป็นของใคร
    const uid = crypto.createHash('sha256').update(clean(d.key, 64) || socket.id).digest('hex').slice(0, 16);
    cur = r.code;
    token = rid();
    tokens.set(token, { code: r.code, nick, uid });
    r.members.add(socket.id);
    socket.join(cur);
    socket.to(cur).emit('sys', { text: nick + ' เข้าห้อง', count: r.members.size });
    cb({
      ok: true,
      room: { code: r.code, name: r.name },
      count: r.members.size,
      msgs: r.msgs,
      uid,
      token,
      maxFile: MAX_FILE
    });
  });

  socket.on('msg', (text, cb) => {
    cb = reply(cb);
    const r = rooms.get(cur);
    const who = tokens.get(token);
    text = clean(text, 2000);
    const now = Date.now();
    if (!r || !who || !text || now - lastMsg < 300) return cb({ ok: false });
    lastMsg = now;
    post(r, { uid: who.uid, nick: who.nick, text });
    cb({ ok: true });
  });

  socket.on('leave', leave);
  socket.on('disconnect', leave);
});

loadRooms();
server.requestTimeout = 15 * 60 * 1000; // เผื่ออัปโหลดบนเน็ตช้า
server.listen(process.env.PORT || 3000, () => console.log('woob is running on port ' + server.address().port));
