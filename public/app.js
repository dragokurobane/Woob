const $ = s => document.querySelector(s);
const socket = io();
let room = null, session = null, count = 1;

/* ---------- ตัวช่วย ---------- */
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ic');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
};
const fileSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';

let toastTimer;
function toast(text) {
  const box = $('#toast');
  clearTimeout(toastTimer);
  // ถ้ามี dialog เปิดอยู่ ต้องย้ายเข้าไปข้างใน ไม่งั้นจะโดนบัง
  (document.querySelector('dialog[open]') || document.body).append(box);
  box.textContent = text;
  box.hidden = false;
  toastTimer = setTimeout(() => { box.hidden = true; }, 2800);
}

/* ---------- ตัวตน ---------- */
let key = store.get('woobKey');
if (!key) {
  key = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  store.set('woobKey', key);
}
const nickEl = $('#nick');
nickEl.value = store.get('nick') || 'ผู้ใช้' + Math.floor(100 + Math.random() * 900);
const nick = () => {
  const n = nickEl.value.trim() || 'ผู้ใช้';
  store.set('nick', n);
  return n;
};

/* ---------- เข้า/ออกห้อง ---------- */
function showHome() {
  room = session = null;
  cancelUploads();
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  $('#chat').hidden = true;
  $('#home').hidden = false;
  document.title = 'วูบ · ส่งข้อความ รูป และไฟล์ผ่านรหัสห้อง';
  history.replaceState(null, '', location.pathname);
  search();
}

function setMeta() {
  $('#meta').textContent = socket.connected ? count + ' คนในห้อง · รหัส ' + room.code : 'กำลังเชื่อมต่อใหม่';
}

function join(code, quiet) {
  socket.emit('join', { code: String(code).trim(), nick: nick(), key }, res => {
    if (!res.ok) {
      toast(room && room.code === code ? 'ห้องถูกลบแล้ว เพราะไม่มีคนอยู่' : 'ไม่พบห้องนี้ ตรวจรหัสอีกครั้ง');
      if (room) showHome();
      else history.replaceState(null, '', location.pathname);
      return;
    }
    if (room && room.code !== res.room.code) cancelUploads();
    room = res.room; session = res; count = res.count;
    $('#home').hidden = true;
    $('#chat').hidden = false;
    $('#title').textContent = room.name;
    document.title = room.name + ' · วูบ';
    setMeta();
    history.replaceState(null, '', '#' + room.code);
    render(res.msgs);
    if (!quiet && matchMedia('(pointer:fine)').matches) $('#text').focus();
  });
}

/* ---------- ข้อความ ---------- */
const box = $('#msgs'), column = $('#column');
let stick = true, lastDay = '';
box.addEventListener('scroll', () => { stick = box.scrollHeight - box.scrollTop - box.clientHeight < 120; });
const toBottom = () => { box.scrollTop = box.scrollHeight; };

function render(msgs) {
  column.replaceChildren();
  lastDay = '';
  stick = true;
  if (!msgs.length) {
    const blank = el('div', 'blank');
    const b = el('button', 'btn');
    b.type = 'button';
    b.append(icon('qr'), 'เปิด QR ให้เพื่อนสแกน');
    b.onclick = openQr;
    blank.append(el('p', '', 'ยังไม่มีข้อความในห้องนี้'), b);
    column.append(blank);
  }
  msgs.forEach(addMsg);
  toBottom();
}

function fileUrl(f) { return '/files/' + room.code + '/' + f.id; }

function downloadLink(f) {
  const a = el('a', 'dl');
  a.href = fileUrl(f) + '?download';
  a.download = f.name;
  a.setAttribute('aria-label', 'โหลด ' + f.name);
  a.append(icon('download'), 'โหลด');
  return a;
}

function fileInfo(f) {
  const info = el('div', 'meta');
  const name = el('b', '', f.name);
  name.title = f.name;
  info.append(name, el('small', '', fileSize(f.size)));
  return info;
}

function fileNode(f) {
  if (!f.image) {
    const card = el('div', 'filecard');
    card.append(icon('file'), fileInfo(f), downloadLink(f));
    return card;
  }
  const shot = el('div', 'shot');
  const open = el('button', 'open');
  open.type = 'button';
  open.setAttribute('aria-label', 'ดูรูป ' + f.name);
  const img = el('img');
  img.src = fileUrl(f);
  img.alt = f.name;
  img.loading = 'lazy';
  img.onload = () => { if (stick) toBottom(); };
  open.append(img);
  open.onclick = () => {
    $('#viewerImg').src = img.src;
    $('#viewerImg').alt = f.name;
    $('#viewerName').textContent = f.name;
    $('#viewerDownload').href = fileUrl(f) + '?download';
    $('#viewerDownload').download = f.name;
    $('#viewer').showModal();
  };
  const row = el('div', 'row');
  row.append(fileInfo(f), downloadLink(f));
  shot.append(open, row);
  return shot;
}

function addMsg(m) {
  column.querySelector('.blank')?.remove();
  const date = new Date(m.ts);
  const day = date.toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: 'numeric' });
  if (day !== lastDay) { column.append(el('div', 'day', day)); lastDay = day; }
  const me = m.uid === session.uid;
  const node = el('div', 'm' + (me ? ' me' : ''));
  if (!me) node.append(el('span', 'who', m.nick));
  node.append(m.file ? fileNode(m.file) : el('div', 'bubble', m.text));
  node.append(el('time', 'stamp', date.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })));
  const follow = stick || me;
  column.append(node);
  if (follow) toBottom();
}

socket.on('msg', m => { if (session) addMsg(m); });
socket.on('sys', s => {
  if (!room) return;
  count = s.count;
  setMeta();
  column.append(el('div', 'sys', s.text));
  if (stick) toBottom();
});
socket.on('connect', () => { if (room) join(room.code, true); });
socket.on('disconnect', () => { if (room) setMeta(); });

/* ---------- พิมพ์และส่ง ---------- */
const text = $('#text');
function grow() {
  text.style.height = 'auto';
  text.style.height = text.scrollHeight + 2 + 'px';
}
text.addEventListener('input', grow);
text.addEventListener('keydown', e => {
  // บนมือถือ Enter คือขึ้นบรรทัดใหม่
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) {
    e.preventDefault();
    $('#sendForm').requestSubmit();
  }
});
let sending = false;
$('#sendForm').onsubmit = e => {
  e.preventDefault();
  const value = text.value.trim();
  if (!value || sending) return;
  if (!socket.connected) return toast('ยังเชื่อมต่อไม่ได้ ลองใหม่อีกครั้ง');
  sending = true;
  socket.timeout(8000).emit('msg', value, (err, res) => {
    sending = false;
    if (err || !res.ok) return toast('ส่งไม่สำเร็จ ลองอีกครั้ง');
    if (text.value.trim() === value) { text.value = ''; grow(); }
  });
};

/* ---------- อัปโหลด ---------- */
const queue = [];
let active = null;

function addFiles(files) {
  if (!session) return;
  for (const file of files) {
    if (file.size > session.maxFile) { toast(file.name + ' ใหญ่เกิน ' + session.maxFile / 1048576 + ' MB'); continue; }
    if (!file.size) { toast(file.name + ' เป็นไฟล์ว่าง'); continue; }
    const item = { file, row: el('li'), bar: el('progress') };
    item.bar.max = 1;
    item.bar.value = 0;
    const cancel = el('button', 'iconbtn');
    cancel.type = 'button';
    cancel.setAttribute('aria-label', 'ยกเลิก ' + file.name);
    cancel.append(icon('x'));
    cancel.onclick = () => {
      if (item === active) return item.xhr.abort();
      queue.splice(queue.indexOf(item), 1);
      item.row.remove();
    };
    item.row.append(el('span', '', file.name), item.bar, cancel);
    $('#uploads').append(item.row);
    queue.push(item);
  }
  next();
}

function next() {
  if (active || !queue.length || !session || !socket.connected) return;
  const item = active = queue.shift();
  const xhr = item.xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/rooms/' + room.code + '/files');
  xhr.setRequestHeader('X-Token', session.token);
  xhr.setRequestHeader('X-File-Name', encodeURIComponent(item.file.name.toWellFormed?.() || item.file.name));
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.upload.onprogress = e => { if (e.lengthComputable) item.bar.value = e.loaded / e.total; };
  xhr.onload = () => {
    if (xhr.status === 200) return;
    let message = 'ส่ง ' + item.file.name + ' ไม่สำเร็จ';
    try { message = JSON.parse(xhr.responseText).error || message; } catch (e) {}
    toast(message);
  };
  xhr.onerror = () => toast('ส่ง ' + item.file.name + ' ไม่สำเร็จ');
  xhr.onloadend = () => {
    item.row.remove();
    if (active === item) active = null;
    next();
  };
  xhr.send(item.file);
}

function cancelUploads() {
  queue.length = 0;
  if (active) { const x = active.xhr; active = null; x.abort(); }
  $('#uploads').replaceChildren();
}

for (const [button, input] of [['#pickImage', '#imageInput'], ['#pickFile', '#fileInput']]) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = () => { addFiles([...$(input).files]); $(input).value = ''; };
}
text.addEventListener('paste', e => {
  const files = [...e.clipboardData.files];
  if (files.length) { e.preventDefault(); addFiles(files); }
});

let depth = 0;
const hasFiles = e => e.dataTransfer?.types.includes('Files');
// กันเบราว์เซอร์เปิดไฟล์ทับหน้าเว็บเมื่อลากไฟล์มาวาง
addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', e => { if (hasFiles(e)) e.preventDefault(); });
const chat = $('#chat');
chat.addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; $('#drop').hidden = false; } });
chat.addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) $('#drop').hidden = true; });
chat.addEventListener('drop', e => {
  depth = 0;
  $('#drop').hidden = true;
  if (hasFiles(e)) addFiles([...e.dataTransfer.files]);
});

/* ---------- QR และลิงก์ ---------- */
const roomUrl = (origin = location.origin) => origin + location.pathname + '#' + room.code;

function drawQr(url) {
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  $('#qrLink').value = url;
}

async function openQr() {
  const code = room.code;
  $('#qrTitle').textContent = room.name;
  $('#qrCode').textContent = code;
  $('#qrWarn').hidden = true;
  drawQr(roomUrl());
  $('#qrDialog').showModal();
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;
  let ip = null;
  try { ip = (await (await fetch('/api/lan')).json()).ip; } catch (e) {}
  if (!room || room.code !== code) return;
  if (ip) drawQr(roomUrl(location.protocol + '//' + ip + (location.port ? ':' + location.port : '')));
  else $('#qrWarn').hidden = false;
}

function copy(url) {
  (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject())
    .then(() => toast('คัดลอกลิงก์แล้ว'), () => {
      // http ในวงแลนใช้ clipboard API ไม่ได้ ให้ลองวิธีเก่า
      if (!$('#qrDialog').open) openQr();
      $('#qrLink').select();
      toast(document.execCommand('copy') ? 'คัดลอกลิงก์แล้ว' : 'กดค้างที่ลิงก์เพื่อคัดลอก');
    });
}

$('#showQr').onclick = openQr;
$('#share').onclick = () => copy(roomUrl());
$('#copyLink').onclick = () => copy($('#qrLink').value);
// กดพื้นที่มืดรอบ ๆ เพื่อปิด
$('#qrDialog').addEventListener('click', e => { if (e.target === e.currentTarget) e.currentTarget.close(); });

/* ---------- หน้าแรก ---------- */
$('#openCreate').onclick = () => {
  const f = $('#createForm');
  f.hidden = !f.hidden;
  $('#openCreate').setAttribute('aria-expanded', String(!f.hidden));
  if (!f.hidden) $('#rname').focus();
};
$('#createForm').onsubmit = e => {
  e.preventDefault();
  socket.emit('create', { name: $('#rname').value, isPublic: $('#pub').checked }, res => {
    if (!res.ok) return toast(res.error);
    $('#createForm').reset();
    $('#createForm').hidden = true;
    $('#openCreate').setAttribute('aria-expanded', 'false');
    join(res.code);
  });
};
$('#joinForm').onsubmit = e => {
  e.preventDefault();
  const c = $('#code').value.trim();
  if (c) join(c);
};
$('#back').onclick = () => { socket.emit('leave'); showHome(); };

let searchTimer;
async function search() {
  if ($('#home').hidden) return;
  const q = $('#q').value;
  let list;
  try { list = await (await fetch('/api/rooms?q=' + encodeURIComponent(q))).json(); } catch (e) { return; }
  if (q !== $('#q').value) return;
  const items = list.map(x => {
    const li = el('li'), b = el('button');
    b.type = 'button';
    b.append(el('span', 'n', x.name), el('span', 'people', x.count + ' คน'), el('span', 'tag', x.code));
    b.onclick = () => join(x.code);
    li.append(b);
    return li;
  });
  if (!items.length) items.push(el('li', 'empty', q ? 'ไม่พบห้องที่ตรงกับคำค้น' : 'ยังไม่มีห้องสาธารณะ สร้างห้องแรกได้เลย'));
  $('#list').replaceChildren(...items);
}
$('#q').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 250); };
setInterval(search, 10000);

// เข้าจากลิงก์หรือ QR
const fromHash = () => {
  const h = location.hash.slice(1);
  if (h && (!room || room.code !== h.toUpperCase())) { $('#code').value = h; join(h); }
};
addEventListener('hashchange', fromHash);
socket.once('connect', fromHash);
search();
