'use strict';
// 의존성 없는 Claude Code 웹 채팅 서버 (Node 18+ 내장 모듈만 사용)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
// 개발용 감자알(start.sh 감시 밖, 예: 방 폴더에서 app start로 켠 것)은 자기 폴더의 .env를 직접 읽는다. 이미 있는 환경변수는 덮어쓰지 않는다
if (process.env.GAMJA_SUPERVISED !== '1') {
  try {
    for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {}
}
const TM = require('./tools/test-mode'); // 시험용 주입 지점의 관문: 시험 모드(GAMJA_TEST_MODE=1)에서만 켜진다
TM.enforce(); // 운영 모드에 시험용 설정이 남아 있거나 운영 환경에서 시험 모드를 켰으면 여기서 끝낸다

// 기본 포트: 개발 도구들이 흔히 쓰는 3000과 겹치지 않게 26514를 쓴다. 예전에 설치한 폰은 .env에 PORT=3000이 적혀 있어서 그대로 3000을 쓴다 (앱이 .env의 PORT를 읽는다)
const PORT = Number(process.env.PORT) || 26514;
const HOST = process.env.HOST || '0.0.0.0';
const PASSWORD = process.env.APP_PASSWORD;
const PROJECTS_DIR = path.resolve(process.env.PROJECTS_DIR || path.join(os.homedir(), 'projects'));
// 사용자 정보를 한 폴더에 모으는 새 구조: GAMJA_HOME(.env에 적는다)이 있으면 그 아래 data/ crews/ workspaces/ trash/ 를 쓴다.
// 없으면 예전 방식 그대로 (크루 폴더·방 폴더·휴지통이 모두 PROJECTS_DIR 안, 개발 폰과 예전에 설치한 폰)
const GAMJA_HOME = process.env.GAMJA_HOME ? path.resolve(process.env.GAMJA_HOME) : '';
const CREWS_DIR = GAMJA_HOME ? path.join(GAMJA_HOME, 'crews') : PROJECTS_DIR; // 크루 폴더(지침·자료)
const WORK_BASE = GAMJA_HOME ? path.join(GAMJA_HOME, 'workspaces') : PROJECTS_DIR; // 감자 톡톡과 폴더 없는 옛 방이 일하는 곳, 새 방 폴더가 모이는 곳
const TRASH_DIR = GAMJA_HOME ? path.join(GAMJA_HOME, 'trash') : path.join(PROJECTS_DIR, '.trash'); // 지운 크루 폴더 (30일 보관)
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
// 선택: acceptEdits 모드에서 추가로 허용할 도구 (예: "Bash(git status:*) Bash(npm test:*)")
const ALLOWED_TOOLS = (process.env.ALLOWED_TOOLS || '').trim();
const SESSION_DAYS = Number(process.env.SESSION_DAYS) || 30;
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');

if (!PASSWORD) {
  console.error('APP_PASSWORD 환경변수가 필요합니다. 예) APP_PASSWORD=secret node server.js');
  process.exit(1);
}

// ---------- 예전에 설치한 폰을 새 폴더 구조(GAMJA_HOME)로 한 번 옮기기 ----------
// 감자알이 켜질 때 맨 처음(대화·설정을 읽기 전)에 한다. 조건: start.sh 감시 아래에서 돌고, .env에 GAMJA_HOME·DATA_DIR이 없고,
// 감자알이 크루 폴더(PROJECTS_DIR) 밖에 있을 때만. 개발 폰은 감자알이 크루 폴더 안에 있어서 해당되지 않는다.
// 폴더는 복사가 아니라 이름만 바꿔 옮긴다. 하나 옮길 때마다 저널(~/gamja/migration.json)에 적고, 끝에 .env를 바꾼다.
// 실패하거나 도중에 꺼지면 저널을 거꾸로 되돌린다. 두 번 실패하면 더 시도하지 않고 예전 방식을 그대로 쓴다.
function migrateToHome() {
  if (GAMJA_HOME || process.env.DATA_DIR || process.env.GAMJA_NO_MIGRATE === '1' || process.env.GAMJA_SUPERVISED !== '1') return false;
  if (__dirname === PROJECTS_DIR || __dirname.startsWith(PROJECTS_DIR + path.sep)) return false;
  const envFile = path.join(__dirname, '.env');
  if (!fs.existsSync(envFile)) return false;
  const oldData = path.join(__dirname, 'data');
  const home = path.join(os.homedir(), 'gamja');
  const journalFile = path.join(home, 'migration.json');
  const backupDir = path.join(home, 'migration-backup');
  const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
  const writeJournal = (j) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(journalFile + '.tmp', JSON.stringify(j)); fs.renameSync(journalFile + '.tmp', journalFile); };
  let journal = null;
  try { journal = JSON.parse(fs.readFileSync(journalFile, 'utf8')); } catch { /* 처음 */ }
  // 옮긴 것을 거꾸로 되돌린다 (옮긴 순서의 반대로). 대화 기록은 백업에서 복원한다
  const rollback = (j, why) => {
    console.error(`폴더 옮기기를 되돌려요: ${why}`);
    for (let i = (j.done || 0) - 1; i >= 0; i--) {
      const [from, to] = j.moves[i];
      try { if (exists(to) && !exists(from)) fs.renameSync(to, from); } catch (e) { console.error(`되돌리기 실패: ${to} → ${from} (${e.message})`); }
    }
    try { if (exists(path.join(backupDir, 'conversations')) && exists(path.join(oldData, 'conversations'))) fs.cpSync(path.join(backupDir, 'conversations'), path.join(oldData, 'conversations'), { recursive: true, force: true }); } catch (e) { console.error(`대화 기록 복원 실패: ${e.message}`); }
    for (const d of ['crews', 'workspaces', 'trash']) { try { fs.rmdirSync(path.join(home, d)); } catch { /* 비어 있지 않으면 그대로 */ } }
    j.state = 'rolled-back'; j.done = 0; j.reason = String(why).slice(0, 300);
    try { writeJournal(j); } catch { /* 저널을 못 써도 .env는 그대로라 예전 방식으로 돈다 */ }
  };
  if (journal && journal.state === 'running') rollback(journal, '이전 작업이 끝나지 않았어요');
  if (journal && (journal.state === 'done' || (journal.tries || 0) >= 2)) return false;
  // ~/gamja에 우리가 만든 것 말고 다른 것이 있으면 건드리지 않는다
  try { if (fs.readdirSync(home).some((n) => !['migration.json', 'migration-backup'].includes(n))) return false; } catch { /* 폴더가 아직 없다 */ }

  const moves = [];
  const add = (from, to) => { if (exists(from)) moves.push([from, to]); };
  const names = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const crewNames = names(PROJECTS_DIR).filter((n) => { try { return !n.startsWith('.') && n !== 'gamjaTT' && fs.statSync(path.join(PROJECTS_DIR, n)).isDirectory(); } catch { return false; } });
  for (const n of crewNames) add(path.join(PROJECTS_DIR, n), path.join(home, 'crews', n));
  for (const n of names(path.join(PROJECTS_DIR, '.rooms'))) add(path.join(PROJECTS_DIR, '.rooms', n), path.join(home, 'workspaces', n));
  add(path.join(PROJECTS_DIR, 'gamjaTT'), path.join(home, 'workspaces', 'gamjaTT'));
  for (const n of names(path.join(PROJECTS_DIR, '.trash'))) add(path.join(PROJECTS_DIR, '.trash', n), path.join(home, 'trash', n));
  add(oldData, path.join(home, 'data')); // 대화 기록·설정은 마지막에 옮긴다

  const j = { state: 'running', tries: ((journal && journal.tries) || 0) + 1, startedAt: Date.now(), moves, done: 0 };
  try {
    for (const d of ['crews', 'workspaces', 'trash']) fs.mkdirSync(path.join(home, d), { recursive: true });
    writeJournal(j);
    if (exists(path.join(oldData, 'conversations'))) fs.cpSync(path.join(oldData, 'conversations'), path.join(backupDir, 'conversations'), { recursive: true });
    for (const [from, to] of moves) { fs.renameSync(from, to); j.done++; writeJournal(j); }
    // 폴더 위치가 바뀌면 Claude는 이전 대화를 이을 수 없다: 대화마다 이어가기 번호를 비우고, 첫 메시지에 최근 대화를 요약해 붙이도록 표시한다 (화면의 대화는 그대로)
    const convDir = path.join(home, 'data', 'conversations');
    for (const f of names(convDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const file = path.join(convDir, f);
        if (fs.statSync(file).size > 512 * 1024 * 1024) continue; // 너무 큰 파일은 읽지 않고 그대로 둔다
        const c = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
        c.sessionId = null; c.recap = true;
        fs.writeFileSync(file + '.tmp', JSON.stringify(c)); fs.renameSync(file + '.tmp', file);
      } catch { /* 읽을 수 없는 파일은 그대로 */ }
    }
    // 맨 마지막: .env에 새 위치를 적는다 (여기서 실패하면 .env는 그대로라 되돌릴 수 있다)
    const envText = fs.readFileSync(envFile, 'utf8');
    fs.writeFileSync(envFile + '.tmp', `${envText}${envText && !envText.endsWith('\n') ? '\n' : ''}GAMJA_HOME=${home}\nDATA_DIR=${path.join(home, 'data')}\n`, { mode: 0o600 });
    fs.renameSync(envFile + '.tmp', envFile);
    j.state = 'done'; j.finishedAt = Date.now();
    try { writeJournal(j); } catch { /* .env가 이미 바뀌었으니 다음에는 새 구조로 켜진다 */ }
    for (const d of ['.rooms', '.trash']) { try { fs.rmdirSync(path.join(PROJECTS_DIR, d)); } catch { /* 비어 있지 않으면 그대로 */ } }
    console.log(`폴더를 새 구조로 옮겼어요: ${home} (${moves.length}개)`);
    return true;
  } catch (e) {
    rollback(j, e.message);
    return false;
  }
}
if (migrateToHome()) process.exit(0); // 새 설정으로 다시 켜지도록 한 번 종료 (start.sh 감시가 3초 뒤 다시 띄운다)

// ---------- 인증: 비밀번호에서 파생한 키로 HMAC 서명된 쿠키 (재시작해도 유지, 비번 바꾸면 무효화) ----------
// 로그인 열쇠를 만드는 글자 (비밀번호와 섞어서 쓴다). 이 값을 바꾸면 모든 기기가 한 번 로그아웃된다
const SIGN_KEY = crypto.createHash('sha256').update('gamja-egg:' + PASSWORD).digest();
const COOKIE = 'cc_session';

function sign(payload) {
  return crypto.createHmac('sha256', SIGN_KEY).update(payload).digest('base64url');
}
function makeToken() {
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  const payload = `${exp}.${crypto.randomBytes(12).toString('base64url')}`;
  return `${payload}.${sign(payload)}`;
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function verifyToken(token) {
  if (!token) return false;
  const i = token.lastIndexOf('.');
  if (i < 0) return false;
  const payload = token.slice(0, i);
  if (!safeEqual(sign(payload), token.slice(i + 1))) return false;
  return Number(payload.split('.')[0]) > Date.now();
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
// 이 폰 안에서 직접 온 요청인지 (감자 앱, 이 폰의 브라우저). 같은 와이파이나 터널을 거친 요청은 아니다
function isLocalReq(req) {
  const s = req.socket.remoteAddress || '';
  return (s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1') && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'];
}
function isAuthed(req) {
  const token = parseCookies(req)[COOKIE];
  if (!verifyToken(token)) return false;
  // 같은 와이파이 접속을 끈 시각 이전에 로그인한 다른 기기는 로그인이 풀린다 (이 폰 안의 화면은 그대로).
  // 로그인한 시각 = 만료 시각 - 로그인 유지 기간
  const revoked = settings.remoteRevokedAt || 0;
  if (revoked && !isLocalReq(req) && Number(token.split('.')[0]) - SESSION_DAYS * 86400e3 <= revoked) return false;
  return true;
}

const loginTickets = new Map(); // 앱이 브라우저를 열 때 쓰는 한 번용 로그인 표 → 만료 시각
// 로그인 무차별 대입 방지: IP당 15분에 10회 (로그인 실패와 비밀번호 바꾸기 실패는 따로 센다)
const attempts = new Map();   // 로그인 실패
const pwAttempts = new Map(); // 비밀번호 바꾸기에서 현재 비밀번호를 틀린 횟수
const ATTEMPT_WINDOW = 15 * 60e3;
function recentFails(map, ip) {
  const now = Date.now();
  const list = (map.get(ip) || []).filter((t) => now - t < ATTEMPT_WINDOW);
  map.set(ip, list);
  return list;
}
const tooManyAttempts = (ip, map = attempts) => recentFails(map, ip).length >= 10;
// 막힌 사람이 몇 분 뒤에 다시 시도할 수 있는지 (가장 오래된 실패가 15분을 채우면 풀린다)
function waitMinutes(map, ip) {
  const list = recentFails(map, ip);
  return list.length ? Math.max(1, Math.ceil((ATTEMPT_WINDOW - (Date.now() - list[0])) / 60e3)) : 1;
}

// ---------- 유틸 ----------
function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('파일이 너무 커요')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- 이미지 첨부 ----------
// Claude가 Read 도구로 열어 볼 수 있도록 그 프로젝트 폴더 안의 숨김 폴더에 저장한다 (git에는 안 올라가게 .gitignore 생성)
const VOICE_HINT = '[음성 대화 모드: 사용자는 화면 대신 소리로 듣고 있어요. 2~3문장의 말하듯 짧은 한국어로 답해 주세요. ' +
  '코드·경로·긴 목록은 읽지 말고 "자세한 내용은 화면에 있어요"라고만 해 주세요. 작업 자체는 평소처럼 해도 돼요.]';
const UPLOAD_DIR = '.gamja-uploads';
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAX_IMAGES = 12;
function uploadDir(cwd) {
  const dir = path.join(cwd, UPLOAD_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), '*\n');
  }
  return dir;
}
const isUploadName = (n) => typeof n === 'string' && /^\d+-[a-z0-9]+\.(jpg|png|webp|gif)$/.test(n);
// 사진이 아닌 일반 파일: "시각-무작위-원래이름" (크루가 이름을 보고 어떤 파일인지 알 수 있게 원래 이름을 남긴다)
const MAX_FILE_BYTES = 50e6;
const MAX_VIDEO_BYTES = 100e6;
const VIDEO_FILE_RE = /\.(mp4|m4v|mov|avi|mkv|webm|3gp|3g2|wmv|flv|mpe?g|m2ts|hevc)$/i;
const isFileUploadName = (n) => typeof n === 'string' && n.length <= 100 && n === path.basename(n) &&
  /^\d+-[a-f0-9]{8}-[^\/\\\0]+$/.test(n);
function safeFileName(raw) {
  let n = '';
  try { n = decodeURIComponent(String(raw || '')); } catch { n = String(raw || ''); }
  n = path.basename(n.replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
  if (n.length > 70) { const ext = path.extname(n).slice(0, 12); n = n.slice(0, 70 - ext.length) + ext; }
  return n || 'file';
}

// 감자 톡톡(크루가 아닌 기본 대화)이 만든 결과물을 모아 두는 폴더. 크루 목록에는 나오지 않는다
const TALK_DIR_NAME = 'gamjaTT';
const TALK_DIR = path.join(WORK_BASE, TALK_DIR_NAME);
let isQuarantinedName = () => false; // 가져오기 복구에 실패해 숨겨 둔 크루·방 (importFlow가 만들어진 뒤 채워진다)
// 대화 파일을 읽지 못한 상태 (파일이 없는 "빈 대화"와 다르다). 이때는 원본 파일을 절대 덮어쓰지 않고, 그 방만 막는다
class ConvUnreadableError extends Error { constructor(reason) { super('이 대화 파일을 읽을 수 없어요. 원본은 그대로 두었어요.'); this.code = 'GAMJA_CONV_UNREADABLE'; this.reason = reason; } }
class LockedError extends Error { constructor() { super('복구 중인 항목이라 잠시 쓸 수 없어요.'); this.code = 'GAMJA_LOCKED'; } }
function listProjects() {
  try {
    return fs.readdirSync(CREWS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== TALK_DIR_NAME && !isQuarantinedName(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}
// ---------- 프로젝트 관리 (만들기·이름 바꾸기·삭제·프로젝트별 설정) ----------
const isProjectName = (n) => typeof n === 'string' && /^[\w가-힣-]{1,40}$/.test(n) && !n.startsWith('-');
const isReservedCrewName = (n) => String(n).toLowerCase() === 'gamjatt'; // 감자 톡톡 결과물 폴더 이름(gamjaTT)은 크루 폴더로 쓸 수 없다
// GAMJA 자신이 들어 있는 폴더는 이름 바꾸기·삭제 금지 (지금 돌고 있는 서버가 망가짐)
const holdsApp = (dir) => __dirname === dir || __dirname.startsWith(dir + path.sep);
function projectConfFile() { return path.join(DATA_DIR, 'projects.json'); }
let projectConf = {}; // 프로젝트별 설정 { 이름: { model } } — 서버가 뜰 때 loadProjectConf()로 읽는다
function loadProjectConf() {
  try { projectConf = JSON.parse(fs.readFileSync(projectConfFile(), 'utf8')); } catch {}
}
function saveProjectConf() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(projectConfFile(), JSON.stringify(projectConf, null, 2));
}

// ---------- 크루 지침 버전 기록 ----------
// 시험한 템플릿으로 만든 크루는 projectConf[크루].tpl = { id, ver, hash }를 갖는다. hash는 그때 저장한 CLAUDE.md의 요약값이라,
// 지금 파일의 요약값과 다르면 사용자가 직접 고친 것이다. 업데이트 전의 지침은 data/crew-backups/<크루>/에 3개까지 보관한다
const instrHash = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);
const readInstr = (dir) => { try { return fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'); } catch { return ''; } };
const crewBackupDir = (name) => path.join(DATA_DIR, 'crew-backups', encodeURIComponent(name));
const crewBackups = (name) => { try { return fs.readdirSync(crewBackupDir(name)).filter((f) => f.endsWith('.json')).sort(); } catch { return []; } };
// 크루 버전은 n.n.n 모양으로 통일한다. 옛 기록("3.2")도 "3.2.0"으로 읽는다
const normVer = (v) => { const m = /^(\d{1,3})(?:\.(\d{1,3}))?(?:\.(\d{1,3}))?$/.exec(String(v)); return m ? `${m[1]}.${m[2] || 0}.${m[3] || 0}` : String(v); };
const cleanTpl = (t) => (t && typeof t.id === 'string' && typeof t.ver === 'string' && t.id.length <= 40 && t.ver.length <= 20 ? { id: t.id, ver: normVer(t.ver) } : null);
function crewTplInfo(name) { // 화면이 배지·"새 버전이 있어요"를 정하는 데 쓰는 정보
  const hash = instrHash(readInstr(path.join(CREWS_DIR, name)));
  const t = projectConf[name] && projectConf[name].tpl;
  return { hash, tpl: t ? { id: t.id, ver: normVer(t.ver), edited: t.hash !== hash } : null, backups: crewBackups(name).length };
}

// ---------- 크루 목록(GitHub: webgamja/gamja-crews) ----------
// index.json만 읽어 새 버전을 알려 주고, 사용자가 업데이트를 누를 때만 지침 파일을 받는다. 받은 글은 목록의 해시와 같아야 적용한다
// 주소는 이 저장소로 고정한다(테스트에서만 CREWS_BASE_URL로 바꾼다)
const CREWS_BASE = (process.env.CREWS_BASE_URL || 'https://raw.githubusercontent.com/webgamja/gamja-crews/main').replace(/\/+$/, '');
const CREWS_INDEX_FILE = () => path.join(DATA_DIR, 'crews-index.json');
const CREWS_INDEX_TTL = 24 * 60 * 60 * 1000;
const CREWS_MAX_INDEX = 256 * 1024;
const CREWS_MAX_MD = 64 * 1024;
let crewsIndex = null; // { at, crews: [...] }
let crewsFetching = null;
function fetchText(url, max, redirects = 3) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? require('https') : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'gamja' }, timeout: 8000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        if (!next.startsWith(CREWS_BASE)) return reject(new Error('허용하지 않는 주소예요.'));
        return resolve(fetchText(next, max, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = []; let n = 0;
      res.on('data', (d) => { n += d.length; if (n > max) { req.destroy(new Error('too large')); } else chunks.push(d); });
      res.on('end', () => { try { resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { reject(new Error('not utf-8')); } });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
const VER_PAT = /^\d{1,3}(\.\d{1,3}){0,2}$/;
const HASH_PAT = /^[0-9a-f]{16}$/;
function parseCrewsIndex(text) { // 모양이 틀린 항목은 버린다
  const j = JSON.parse(text);
  if (!j || j.format !== 'gamja-crews' || j.version !== 1 || !Array.isArray(j.crews)) throw new Error('bad index');
  const crews = [];
  for (const c of j.crews) {
    if (!c || typeof c.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(c.id)) continue;
    if (!VER_PAT.test(String(c.latest)) || !HASH_PAT.test(String(c.hash))) continue;
    crews.push({ id: c.id, latest: normVer(c.latest), hash: c.hash, official: c.official === true, old: (Array.isArray(c.old) ? c.old : []).filter((h) => HASH_PAT.test(String(h))).slice(0, 50) });
  }
  return crews;
}
function loadCrewsIndexFile() {
  try { const j = JSON.parse(fs.readFileSync(CREWS_INDEX_FILE(), 'utf8')); if (j && Array.isArray(j.crews)) crewsIndex = { at: Number(j.at) || 0, crews: j.crews }; } catch {}
}
async function getCrewsIndex(force) { // 실패하면 저장해 둔 목록(없으면 빈 목록)을 쓴다. 오류는 화면에 알리지 않는다
  if (!crewsIndex) loadCrewsIndexFile();
  if (!force && crewsIndex && Date.now() - crewsIndex.at < CREWS_INDEX_TTL) return crewsIndex;
  if (!crewsFetching) {
    crewsFetching = fetchText(`${CREWS_BASE}/index.json`, CREWS_MAX_INDEX)
      .then((text) => {
        crewsIndex = { at: Date.now(), crews: parseCrewsIndex(text) };
        fs.writeFileSync(CREWS_INDEX_FILE(), JSON.stringify(crewsIndex));
      })
      .catch(() => { if (crewsIndex) crewsIndex.at = Math.max(crewsIndex.at, Date.now() - CREWS_INDEX_TTL + 60 * 60 * 1000); }) // 실패하면 1시간 뒤에 다시 시도
      .finally(() => { crewsFetching = null; });
  }
  await crewsFetching;
  return crewsIndex || { at: 0, crews: [] };
}
async function fetchCrewInstructions(id, ver) { // 목록의 최신 버전만 받고, 해시가 다르면 거절한다
  const idx = await getCrewsIndex(false);
  const e = idx.crews.find((c) => c.id === id);
  if (!e || e.latest !== normVer(ver)) throw new Error('목록에 없는 버전이에요. 크루 탭을 새로 열어 다시 해 주세요.');
  let text;
  try { text = await fetchText(`${CREWS_BASE}/crews/${encodeURIComponent(id)}/${encodeURIComponent(ver)}.md`, CREWS_MAX_MD); } catch { throw new Error('새 지침을 받지 못했어요. 인터넷 연결을 확인해 주세요.'); }
  if (instrHash(text) !== e.hash) throw new Error('받은 지침이 목록과 달라서 적용하지 않았어요.');
  return text;
}

// 이름이 실제 ~/projects 하위 폴더일 때만 경로 반환 (경로 조작 방지)
// 채팅방 번호(rid): 첫 방은 크루 폴더 이름 그대로(예전 대화 기록이 그대로 이어진다), 같은 크루의 다른 방은 "크루@짧은번호".
// 대화·진행 중 작업은 방 번호로, 폴더와 설정은 크루(= @ 앞부분)로 찾는다
const ROOM_SUFFIX = /^[a-z0-9]{3,8}$/;
// 그룹 채팅: 한 크루의 방에 다른 참여자를 초대하면 그룹 방이 된다. 일은 방장만 하고, 나머지는 의견만 낸다 (화면 쪽 app.js의 GROUP_CHAT_ENABLED도 같이)
const GROUP_CHAT_ENABLED = true;
const MAX_ROOM_MEMBERS = 4; // 한 채팅방의 참여자 수 한도 (참여자마다 AI를 한 번씩 부르므로 사용량과 폰 부담 때문에 4명까지)
// 방이 어느 크루의 방인지. 옛 방은 아이디 앞부분("크루@번호")이 크루이고, 새 방("@번호")은 대화 파일의 crew 기록을 따른다.
// 크루 칸이 비어 있는 방은 크루가 없다(감자 톡톡·그룹 방)
function crewOf(rid) {
  const s = String(rid || '');
  const at = s.indexOf('@');
  if (at < 0) return s;
  if (at > 0) return s.slice(0, at);
  if (!ROOM_SUFFIX.test(s.slice(1)) || !fs.existsSync(convFile(s))) return '';
  const c = (peekConv(s) || {}).crew; // 읽지 못한 방은 크루를 알 수 없다 (그 방은 접근이 막히고, 지우기·휴지통은 그대로 된다)
  return typeof c === 'string' ? c : '';
}
// 새 채팅방은 자기만의 폴더("chat-번호")에서 일한다. 그래서 결과물도 그 방 것만 보인다.
// 방 폴더는 크루 폴더 안이 아니라 ~/projects/.rooms/ 에 둔다. 결과물은 크루가 아니라 채팅방에 속하므로, 크루를 지우거나 바꿔도 방과 함께 남는다.
// 폴더 이름은 대화 파일의 dir에 적어 둔다. dir이 없는 방(이 기능 전에 만든 방)은 예전처럼 크루 폴더에서 계속 일한다 (Claude의 이전 대화 기록이 폴더에 묶여 있어서)
const ROOM_DIR_RE = /^chat-[a-z0-9]{3,8}$/;
const ROOMS_DIR = GAMJA_HOME ? WORK_BASE : path.join(PROJECTS_DIR, '.rooms');
const roomPreviewKey = (dir) => `room~${dir}`; // 결과물 주소에 쓰는 이름 (크루가 없어져도 방 폴더로 찾아간다)
function roomDirName(rid) {
  const s = String(rid || '');
  if (!s.startsWith('@') || !ROOM_SUFFIX.test(s.slice(1)) || !fs.existsSync(convFile(s))) return '';
  const d = (peekConv(s) || {}).dir;
  return typeof d === 'string' && ROOM_DIR_RE.test(d) ? d : '';
}
function resolveProject(name) {
  const s = String(name || '');
  if (isQuarantinedName(s)) throw new LockedError();
  const at = s.indexOf('@');
  if (at >= 0 && !ROOM_SUFFIX.test(s.slice(at + 1))) return null;
  const crew = crewOf(s);
  if (crew && !listProjects().includes(crew)) return null;
  const rd = roomDirName(s);
  if (rd) return path.join(ROOMS_DIR, rd);
  return crew ? path.join(CREWS_DIR, crew) : WORK_BASE;
}
// 이 방이 일하는 크루 폴더 (방 폴더와 별개). 감자 톡톡·크루 없는 방이면 null
function crewDirOf(rid) {
  const crew = crewOf(rid);
  return crew && listProjects().includes(crew) ? path.join(CREWS_DIR, crew) : null;
}
// 크루 폴더 안에 만들었던 방 폴더(바로 앞 버전)를 .rooms로 옮긴다. 폴더가 바뀌면 Claude의 이전 대화 기록을 이을 수 없어서 sessionId는 비운다 (화면의 대화는 그대로)
const CONV_FILE_MAX_BYTES = 512 * 1024 * 1024; // 앱이 쓰는 대화 파일(최대 500개 메시지)은 이보다 훨씬 작다
function migrateRoomDirs() {
  try {
    for (const f of fs.readdirSync(CONV_DIR)) {
      if (!f.startsWith('p_%40') || !f.endsWith('.json')) continue;
      const file = path.join(CONV_DIR, f);
      let c;
      try {
        if (fs.statSync(file).size > CONV_FILE_MAX_BYTES) continue; // 비정상적으로 큰 대화 파일은 켤 때 읽지 않는다 (메모리 보호)
        c = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch { continue; }
      if (!c || typeof c.dir !== 'string' || !ROOM_DIR_RE.test(c.dir)) continue;
      const dest = path.join(ROOMS_DIR, c.dir);
      if (fs.existsSync(dest)) continue;
      const old = [c.crew ? path.join(CREWS_DIR, c.crew, c.dir) : '', path.join(TALK_DIR, c.dir)].find((d) => d && fs.existsSync(d));
      if (!old) continue;
      fs.mkdirSync(ROOMS_DIR, { recursive: true });
      fs.renameSync(old, dest);
      c.sessionId = null;
      c.recap = true;
      fs.writeFileSync(file + '.tmp', JSON.stringify(c));
      fs.renameSync(file + '.tmp', file);
      convCache.delete(`@${f.slice(5, -5)}`);
      console.log(`방 폴더를 옮겼어요: ${c.dir}`);
    }
  } catch (e) { console.error('방 폴더 옮기기 실패:', e.message); }
}
// 크루 자체를 다루는 곳(설정·이름·삭제)은 채팅방 번호가 아니라 크루 이름만 받는다
const resolveCrew = (name) => (String(name || '').includes('@') ? null : resolveProject(name));
// 한 크루의 채팅방들: 첫 방과 "크루@번호" 방들의 대화 파일
function roomFilesOf(crew) {
  const out = [];
  if (fs.existsSync(convFile(crew))) out.push({ rid: crew, file: convFile(crew) });
  const oldPrefix = `p_${encodeURIComponent(crew)}%40`; // 옛 방: 크루@번호
  const newPrefix = 'p_%40'; // 새 방: @번호 (어느 크루의 방인지는 대화 파일 안에 있다). 크루가 ''이면 크루 없는 방(그룹 방)
  try {
    for (const f of fs.readdirSync(CONV_DIR)) {
      if (!f.endsWith('.json')) continue;
      if (crew && f.startsWith(oldPrefix)) {
        const code = f.slice(oldPrefix.length, -5);
        if (ROOM_SUFFIX.test(code)) out.push({ rid: `${crew}@${code}`, file: path.join(CONV_DIR, f) });
      } else if (f.startsWith(newPrefix)) {
        const code = f.slice(newPrefix.length, -5);
        const rid = `@${code}`;
        if (isQuarantinedName(rid)) continue;
        if (ROOM_SUFFIX.test(code) && crewOf(rid) === crew) out.push({ rid, file: path.join(CONV_DIR, f) });
      }
    }
  } catch { /* 대화 폴더가 아직 없으면 방도 없다 */ }
  return out;
}
// 이 크루가 들어가 있는 채팅방 수 (진행 중 + 보관). 하나라도 있으면 크루를 지울 수 없다.
// 크루의 첫 방은 채팅 목록에 보일 때만 센다: 대화가 있거나, 방을 열었거나(roomMade), 고정했거나, 보관했을 때
function crewRoomUsage(crew) {
  let rooms = 0, archived = 0;
  const done = new Set();
  const uiOn = (map, k) => !!(uiState[map] && uiState[map][k] && uiState[map][k].v);
  const count = (rid) => {
    if (done.has(rid)) return;
    done.add(rid);
    const conv = fs.existsSync(convFile(rid)) ? peekConv(rid) : { messages: [] };
    if (!conv) { rooms++; return; } // 읽지 못한 방도 방으로 센다 (모르고 지우지 않게)
    if (rid === crew && !conv.archived && !uiOn('roomMade', rid) && !uiOn('roomPin', rid)
      && !(conv.messages || []).some((m) => m.role === 'user' || m.role === 'bot')) return;
    rooms++;
    if (conv.archived) archived++;
  };
  count(crew);
  for (const r of roomFilesOf(crew)) count(r.rid);
  // 다른 크루의 방(그룹 방)에 참여자로 들어가 있어도 센다
  try {
    for (const f of fs.readdirSync(CONV_DIR)) {
      if (!f.startsWith('p_%40') || !f.endsWith('.json')) continue;
      const rid = `@${f.slice(5, -5)}`;
      if (done.has(rid) || !ROOM_SUFFIX.test(rid.slice(1)) || isQuarantinedName(rid)) continue;
      const c = peekConv(rid);
      if (c && Array.isArray(c.participants) && c.participants.includes(crew)) count(rid);
    }
  } catch { /* 대화 폴더가 아직 없으면 방도 없다 */ }
  return { rooms, archived };
}
// 화면 정보(이름·고정·만든 시각)에서 지운 방을 뺀다 (기기들은 더 늦은 ts를 따르므로 null로 덮는다)
function forgetRoomUi(rid) {
  let changed = false;
  for (const map of ['roomTitle', 'roomPin', 'roomMade']) {
    const m = uiState[map];
    if (m && m[rid] && m[rid].v !== null) { m[rid] = { v: null, ts: Date.now() }; changed = true; }
  }
  if (changed) saveUi();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
// 앱 사용 통계(구글 애널리틱스)의 사용자 구분 번호. 쿠키는 접속 주소(127·192·도메인)마다 따로라 한 사람이 여러 명으로 세어지므로,
// 폰마다 한 번 만든 임의의 번호를 대신 쓴다 (개인을 알아볼 수 없는 무작위 값). data/ga-internal 파일이 있으면 개발폰으로 표시한다
let gaCid = '';
function gaConfig() {
  if (!gaCid) {
    const f = path.join(DATA_DIR, 'ga-client-id');
    try { gaCid = fs.readFileSync(f, 'utf8').trim(); } catch { gaCid = ''; }
    if (!/^\d{6,12}\.\d{9,11}$/.test(gaCid)) {
      gaCid = `${crypto.randomInt(1e8, 2 ** 31)}.${Math.floor(Date.now() / 1000)}`;
      try { fs.writeFileSync(f, gaCid + '\n'); } catch { /* 못 쓰면 이번 실행 동안만 */ }
    }
  }
  return { cid: gaCid, internal: fs.existsSync(path.join(DATA_DIR, 'ga-internal')) };
}
function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// ---------- 도구 사용 → 진행 상태 문구 ----------
function shortPath(p) {
  if (!p) return '';
  const parts = String(p).split('/');
  return parts.slice(-2).join('/');
}
function toolStatus(name, input = {}) {
  const f = shortPath(input.file_path || input.notebook_path || input.path);
  switch (name) {
    case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      return `✏️ 파일 수정 중... ${f}`;
    case 'Write':
      return `📝 파일 작성 중... ${f}`;
    case 'Read':
      return `📖 파일 읽는 중... ${f}`;
    case 'Bash':
      return `💻 명령 실행 중... ${String(input.description || input.command || '').slice(0, 60)}`;
    case 'Grep':
      return `🔍 코드 검색 중... ${String(input.pattern || '').slice(0, 40)}`;
    case 'Glob': case 'LS':
      return `📂 파일 찾는 중... ${String(input.pattern || f || '').slice(0, 40)}`;
    case 'WebFetch':
      return '🌐 웹 페이지 가져오는 중...';
    case 'WebSearch':
      return `🌐 웹 검색 중... ${String(input.query || '').slice(0, 40)}`;
    case 'TodoWrite':
      return '🗒️ 할 일 정리 중...';
    case 'Task': case 'Agent':
      return `🤖 서브 에이전트 작업 중... ${String(input.description || '').slice(0, 40)}`;
    default:
      return `🔧 ${name} 사용 중...`;
  }
}

// ---------- 대화 기록 (서버에 저장 → 어느 기기에서 들어와도 같은 기록) ----------
// 프로젝트마다 data/conversations/<프로젝트>.json 하나: { sessionId, messages: [{role, text, ts, tools?, meta?}] }
const DATA_DIR = path.resolve(process.env.DATA_DIR || (GAMJA_HOME ? path.join(GAMJA_HOME, 'data') : path.join(__dirname, 'data')));
const CONV_DIR = path.join(DATA_DIR, 'conversations');
const ARCHIVE_DIR = path.join(CONV_DIR, 'archive'); // 크루를 지워도 남겨 두는 대화 기록
const MAX_MESSAGES = 500;
const ROLES = new Set(['user', 'bot', 'error', 'notice']);
const convCache = new Map(); // project -> conv
const zipTool = require('./tools/gamja-zip'); // 채팅 내보내기·가져오기용 zip (의존성 없음)
const ZIP_MAX_BYTES = 1024 * 1024 * 1024; // 새 채팅으로 이어가기 때 복사할 수 있는 결과물 크기 (1GB). 내보내기·가져오기 한도(import-flow의 LIMITS)와는 따로다
const EXPORT_LIMITS = require('./tools/import-flow').LIMITS; // 내보내기는 가져오기와 같은 한도를 쓴다 (내가 만든 zip을 내가 못 가져오는 일이 없도록)
const zipScan = require('./tools/import-scan');
const ROOM_TRASH_DIR =path.join(CONV_DIR, 'roomtrash'); // 지운 채팅방(대화 + 방 폴더) 30일 보관: "시각__방아이디/conv.json, folder/"
const archiveChatCache = new Map(); // 삭제된 크루의 보관 대화 파일 -> 채팅 목록에 보일 요약 (파일이 바뀌면 다시 읽는다)

function convFile(project) {
  return path.join(CONV_DIR, (project ? 'p_' + encodeURIComponent(project) : '_root') + '.json');
}
// 대화 파일 읽기: 결과는 셋 중 하나다.
//   { state: 'missing' }            파일이 없다 (새 방. 빈 대화로 시작해도 된다)
//   { state: 'ok', conv }           정상으로 읽었다 (빈 대화여도 ok)
//   { state: 'failed', reason }     있는데 읽지 못했다 (너무 크다·JSON이 깨졌다·너무 깊다·모양이 이상하다·읽기 오류). 빈 대화로 취급하면 안 된다
const { parseJsonSafe, JsonLimitError } = require('./tools/safe-json');
function readConvPath(file) {
  let st;
  try { st = fs.statSync(file); } catch (e) { return e.code === 'ENOENT' ? { state: 'missing' } : { state: 'failed', reason: 'io' }; }
  if (!st.isFile()) return { state: 'failed', reason: 'not-file' };
  if (st.size > CONV_FILE_MAX_BYTES) return { state: 'failed', reason: 'too-big', size: st.size };
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { return e.code === 'ENOENT' ? { state: 'missing' } : { state: 'failed', reason: 'io' }; }
  let conv;
  try { conv = parseJsonSafe(buf, { maxBytes: CONV_FILE_MAX_BYTES, maxDepth: 64, maxNodes: 20000000 }); }
  catch (e) { return { state: 'failed', reason: e instanceof JsonLimitError ? e.code : 'bad-json' }; }
  if (!conv || typeof conv !== 'object' || Array.isArray(conv)) return { state: 'failed', reason: 'bad-shape' };
  if (conv.messages !== undefined && !Array.isArray(conv.messages)) return { state: 'failed', reason: 'bad-shape' };
  return { state: 'ok', conv };
}
const convFailCache = new Map(); // project -> { mtimeMs, size, reason }: 깨진 파일을 요청마다 다시 파싱하지 않는다 (파일이 바뀌면 다시 읽는다)
function loadConv(project) {
  if (isQuarantinedName(project)) throw new LockedError(); // 가져오기 복구에 실패해 격리 중인 크루·방은 대화도 읽거나 쓰지 못한다
  if (convCache.has(project)) return convCache.get(project);
  const file = convFile(project);
  const fc = convFailCache.get(project);
  if (fc) {
    let st = null;
    try { st = fs.statSync(file); } catch { /* 없어졌으면 다시 읽는다 */ }
    if (st && st.mtimeMs === fc.mtimeMs && st.size === fc.size) throw new ConvUnreadableError(fc.reason);
    convFailCache.delete(project);
  }
  const r = readConvPath(file);
  if (r.state === 'failed') {
    try { const st = fs.statSync(file); convFailCache.set(project, { mtimeMs: st.mtimeMs, size: st.size, reason: r.reason }); } catch { /* 캐시는 없어도 된다 */ }
    console.error(`대화 파일을 읽지 못했어요(${r.reason}): ${path.basename(file)} — 원본은 그대로 둬요.`);
    throw new ConvUnreadableError(r.reason);
  }
  const conv = { sessionId: null, messages: [], ...(r.state === 'ok' ? r.conv : {}) };
  convCache.set(project, conv);
  return conv;
}
// 읽지 못해도 던지지 않는다: 목록·방 정보처럼 "없으면 건너뛰면 되는" 곳에서 쓴다. 읽지 못한 방은 null
function peekConv(project) {
  try { return loadConv(project); } catch (e) { if (e instanceof ConvUnreadableError) return null; throw e; }
}
function saveConv(project) {
  let conv;
  try { conv = loadConv(project); } catch (e) {
    if (e instanceof ConvUnreadableError) { console.error('대화 저장을 건너뛰었어요(원본을 읽지 못한 상태라 덮어쓰지 않아요):', project); return false; }
    throw e;
  }
  if (conv.messages.length > MAX_MESSAGES) conv.messages = conv.messages.slice(-MAX_MESSAGES);
  conv.updatedAt = Date.now();
  // 이 방이 어느 크루의 방인지 대화 파일에 적어 둔다 (기록용. 지금은 방 아이디에서 읽고, 나중에 방 아이디를 크루와 분리할 때 쓴다)
  const ownerCrew = crewOf(project);
  if (ownerCrew && !conv.crew) conv.crew = ownerCrew;
  try {
    fs.mkdirSync(CONV_DIR, { recursive: true });
    const file = convFile(project);
    fs.writeFileSync(file + '.tmp', JSON.stringify(conv));
    fs.renameSync(file + '.tmp', file); // 쓰다가 죽어도 기존 파일은 안전
    return true;
  } catch (e) {
    console.error('대화 저장 실패:', e.message);
    return false;
  }
}
// 브라우저에서 올라온 메시지(이전 버전의 localStorage 기록) 정리
function cleanMessage(m) {
  if (!m || !ROLES.has(m.role) || typeof m.text !== 'string') return null;
  const out = { role: m.role, text: m.text.slice(0, 200000), ts: Number(m.ts) || Date.now() };
  if (Array.isArray(m.tools)) out.tools = m.tools.filter((t) => typeof t === 'string').slice(0, 200).map((t) => t.slice(0, 300));
  if (typeof m.meta === 'string') out.meta = m.meta.slice(0, 200);
  return out;
}
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// ---------- 설정 (호칭·답변 스타일·모델) ----------
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const MODELS = ['', 'opus', 'sonnet']; // '' = Claude Code 기본값
const AUTOCOMPACT = ['', '100k', '150k', '200k', '400k']; // '' = Claude Code 기본(한계 가까이에서 자동 압축). 추천은 200k
// Claude 로그인이 풀렸을 때 Claude Code가 내는 오류 글. 이런 오류에는 화면이 "로그인하기" 안내를 붙인다
const AUTH_ERR = /not logged in|please run \/login|invalid api key|authentication[_ ]error|oauth token (has )?expired|login required/i;
const EFFORTS = ['', 'low', 'medium', 'high']; // 생각 깊이 (--effort). '' = Claude Code 기본값
// lanAccess: 같은 와이파이의 다른 기기(PC·아이폰 등)에서 접속하는 것을 허용할지. 기본은 꺼짐 (이 폰 안의 감자 앱·브라우저만)
let settings = { nickname: '', style: '', model: '', autocompact: '200k', effort: '', lanAccess: false }; // 자동 압축은 20만 토큰이 기본(추천)
try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch {}
// 기기 간에 같이 쓰는 화면 정보: 크루 이름·아이콘·묶음(crew), 템플릿(tpl), ★ 자주 쓰는 크루(favs), 채팅방 이름(roomTitle),
// 📌 고정(roomPin), 방 만든 시각(roomMade). 항목마다 { v, ts }로 두고 더 늦은 ts가 이긴다 (v가 null이면 지운 것)
const UI_FILE = path.join(DATA_DIR, 'ui-state.json');
const UI_MAPS = new Set(['crew', 'tpl', 'favs', 'roomTitle', 'roomPin', 'roomMade']);
let uiState = {};
try { uiState = JSON.parse(fs.readFileSync(UI_FILE, 'utf8')) || {}; } catch {}
function saveUi() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(UI_FILE, JSON.stringify(uiState));
}
// 읽음 기록: { 방 이름: 마지막으로 읽은 답변 시각 }. 모든 기기가 같이 쓴다 (한 기기에서 읽으면 다른 기기의 안 읽음 숫자도 줄어든다)
const SEEN_FILE = path.join(DATA_DIR, 'seen.json');
// 화면에 내보내는 화면 정보·읽음 표시에서는 격리 중인 크루·방 항목을 뺀다 (파일의 원본 데이터는 그대로 둔다)
function publicUi() {
  const out = {};
  for (const [map, m] of Object.entries(uiState || {})) {
    if (!m || typeof m !== 'object') { out[map] = m; continue; }
    out[map] = {};
    for (const [k, v] of Object.entries(m)) if (!isQuarantinedName(k)) out[map][k] = v;
  }
  return out;
}
function publicSeen() {
  const out = {};
  for (const [k, v] of Object.entries(seenMap)) if (!isQuarantinedName(k)) out[k] = v;
  return out;
}
let seenMap = {};
try { seenMap = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')) || {}; } catch {}
function saveSeen() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SEEN_FILE, JSON.stringify(seenMap));
}
function saveSettings() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}
// Claude Code에 덧붙일 지시 (공식 --append-system-prompt). 대화를 시작할 때의 지시가 유지되므로 새 대화부터 적용된다
function settingsPrompt(lang = '') {
  const lines = [];
  // 화면 언어가 영어면 답변도 영어로 (한국어가 기본이라 따로 말하지 않는다). 사용자가 다른 언어로 말하면 그 언어를 따르게 둔다
  if (lang === 'en') lines.push('The user uses the app in English. Reply in English unless the user writes in another language, and explain things simply.');
  if (settings.nickname) lines.push(`사용자를 "${settings.nickname}"(이)라고 불러 주세요.`);
  if (settings.style) lines.push(`답변 스타일: ${settings.style}`);
  return lines.join('\n');
}

// ---------- 사용량 (토큰) — 대화별은 대화 기록에, 하루별은 data/usage.json에 ----------
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
let usage = { days: {} };
try { usage = { days: {}, ...JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')) }; } catch {}
const today = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD (서버 시간대)
function recordUsage(input, output, cost) {
  const d = (usage.days[today()] ||= { in: 0, out: 0, cost: 0 });
  d.in += input;
  d.out += output;
  d.cost = (d.cost || 0) + cost;
  const keep = Object.keys(usage.days).sort().slice(-90); // 최근 90일만
  usage.days = Object.fromEntries(keep.map((k) => [k, usage.days[k]]));
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(USAGE_FILE, JSON.stringify(usage)); } catch {}
}

// 설정 화면의 "정보"용: 마지막으로 쓴 모델, Claude Code 버전, 로그인 계정
let lastModel = null;
let claudeVersion = null;
function readClaudeInfo() {
  if (!claudeInstalled()) return;
  require('child_process').execFile(CLAUDE_BIN, ['--version'], { env: childEnv(), timeout: 15000 }, (err, out) => {
    if (!err) claudeVersion = String(out).trim().split(/\s+/)[0];
  });
}
function claudeAccount() {
  try {
    const email = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')).oauthAccount?.emailAddress;
    if (!email) return null;
    const [user, domain] = email.split('@');
    return `${user.slice(0, 1)}***@${domain}`; // 화면에는 가려서
  } catch { return null; }
}


// Claude 계정 여러 개 저장·전환: 로그인 정보(토큰 파일 + 설정 파일의 계정 칸)를 계정별로 보관해 두고 바꿔 끼운다. 대화 기록·메모리는 건드리지 않는다
// CLAUDE_CONFIG_DIR(개발용 감자알 등)가 있으면 Claude Code처럼 그 폴더에 로그인 정보와 설정 파일을 둔다 → 운영 감자알의 로그인과 섞이지 않는다
const CLAUDE_CFG_DIR = process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : '';
const CLAUDE_CRED = path.join(CLAUDE_CFG_DIR || path.join(os.homedir(), '.claude'), '.credentials.json');
const CLAUDE_JSON = CLAUDE_CFG_DIR ? path.join(CLAUDE_CFG_DIR, '.claude.json') : path.join(os.homedir(), '.claude.json');
const ACCT_DIR = path.join(DATA_DIR, 'accounts');
// Claude Code가 설치돼 있는지. 처음 설치 때 넣지 않고 더보기 › AI › Claude에서 설치할 수 있다 (Codex와 같은 방식)
let claudeOk = false;
function claudeInstalled() {
  if (claudeOk) return true;
  if (claudeJob.installing) return false;
  claudeOk = CLAUDE_BIN.includes('/') ? (() => { try { fs.accessSync(CLAUDE_BIN, fs.constants.X_OK); return true; } catch { return false; } })() : hasCmd(CLAUDE_BIN);
  return claudeOk;
}
const claudeJob = { installing: false, installError: '', log: [] };
const claudeInstallState = () => ({ installed: claudeInstalled(), installing: claudeJob.installing, installError: claudeJob.installError, log: claudeJob.log.slice(-3) });
// 공식 설치 스크립트로 설치한다 (앱 첫 설치 때와 같은 명령). 실행 파일은 ~/.local/bin/claude 에 생긴다
function claudeInstall() {
  if (claudeJob.installing || claudeInstalled()) return;
  claudeJob.installing = true; claudeJob.installError = ''; claudeJob.log = [];
  const p = spawn('bash', ['-c', 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'], { env: childEnv() });
  const feed = (b) => { for (const ln of String(b).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n')) if (ln.trim()) claudeJob.log.push(ln.slice(0, 200)); claudeJob.log = claudeJob.log.slice(-20); };
  p.stdout.on('data', feed); p.stderr.on('data', feed);
  p.on('error', (e) => { claudeJob.installing = false; claudeJob.installError = e.message; });
  p.on('close', (code) => {
    claudeJob.installing = false;
    if (code === 0 && claudeInstalled()) { readClaudeInfo(); return; }
    const last = claudeJob.log[claudeJob.log.length - 1] || '';
    claudeJob.installError = code === 0
      ? `설치는 끝났는데 Claude Code를 찾지 못했어요 (${CLAUDE_BIN}).`
      : `설치가 끝까지 되지 않았어요 (종료 코드 ${code})${last ? `: ${last}` : ''}. 인터넷 연결과 저장 공간을 확인한 뒤 다시 눌러 주세요.`;
  });
}
const CLAUDE_MISSING = 'Claude가 연결되어 있지 않아요. 더보기 → AI → Claude에서 설치하고 로그인해 주세요.';
// 사용자가 연결한 AI만 쓴다: Claude는 설치돼 있고 로그인까지 돼 있어야 '연결됨'
const claudeAvailable = () => claudeInstalled() && claudeReady();
// Claude 계정이 연결돼 있는지 (로그인 정보 파일 또는 환경변수의 키). 콘솔은 이걸 보고 "AI 계정을 연결하세요" 안내를 띄운다
function claudeReady() {
  if (process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  try { return !!JSON.parse(fs.readFileSync(CLAUDE_CRED, 'utf8')).claudeAiOauth; } catch { return false; }
}
function maskEmail(email) { const [u, d] = String(email || '').split('@'); return d ? `${u.slice(0, 1)}***@${d}` : '-'; }
function saveCurrentAccount() {
  try {
    const cred = JSON.parse(fs.readFileSync(CLAUDE_CRED, 'utf8'));
    const oa = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')).oauthAccount;
    if (!cred?.claudeAiOauth || !oa?.accountUuid) return null;
    fs.mkdirSync(ACCT_DIR, { recursive: true, mode: 0o700 });
    const f = path.join(ACCT_DIR, oa.accountUuid + '.json');
    // addedAt: 처음 목록에 들어온 시각. 목록 순서는 이걸로 정한다 (savedAt은 저장할 때마다 바뀌어서, 쓰는 계정이 맨 아래로 내려갔다)
    let addedAt = Date.now();
    try { const old = JSON.parse(fs.readFileSync(f, 'utf8')); addedAt = old.addedAt || old.savedAt || addedAt; } catch {}
    fs.writeFileSync(f + '.tmp', JSON.stringify({ cred, oauthAccount: oa, savedAt: Date.now(), addedAt }), { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);
    return oa.accountUuid;
  } catch { return null; }
}
function listClaudeAccounts() {
  const active = saveCurrentAccount();
  let out = [];
  try {
    out = fs.readdirSync(ACCT_DIR).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n)).map((n) => {
      const d = JSON.parse(fs.readFileSync(path.join(ACCT_DIR, n), 'utf8'));
      return { id: n.slice(0, -5), email: maskEmail(d.oauthAccount?.emailAddress), plan: d.cred?.claudeAiOauth?.subscriptionType || '', active: n.slice(0, -5) === active, addedAt: d.addedAt || d.savedAt || 0 };
    });
  } catch {}
  return out.sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));
}
// 계정별 구독 사용량 (Claude Code의 /usage와 같은 곳에서 받는다. 공식 문서에 없는 주소라 실패하면 그 계정은 빈 값)
// 저장된 로그인 정보가 만료된 계정은 묻지 않는다 — 여기서 토큰을 새로 받으면 그 계정의 로그인이 풀릴 수 있다
async function claudeAccountsUsage() {
  const out = {};
  let names = [];
  try { names = fs.readdirSync(ACCT_DIR).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n)); } catch {}
  await Promise.all(names.map(async (n) => {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(ACCT_DIR, n), 'utf8')).cred?.claudeAiOauth;
      if (!o?.accessToken || (o.expiresAt && o.expiresAt < Date.now() + 60000)) return;
      const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: { Authorization: 'Bearer ' + o.accessToken, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return;
      const j = await r.json();
      const pick = (x) => (x && typeof x.utilization === 'number' ? (x.resets_at ? { pct: Math.round(x.utilization), resetsAt: x.resets_at } : { pct: 0, resetsAt: '', idle: true }) : null);
      const id = n.slice(0, -5), u = { d: pick(j.five_hour), w: pick(j.seven_day) };
      out[id] = u;
      if (u.d || u.w) rememberUsage(id, { ...(u.d || { pct: 0, resetsAt: '', idle: true }), ...(u.w ? { w: u.w } : {}) });
    } catch {}
  }));
  // 열쇠가 만료돼 묻지 못한 계정: 마지막으로 잰 값을 stale로 (언제 잰 값인지 at과 함께). 초기화 시각이 지난 칸은 0%
  for (const n of names) {
    const id = n.slice(0, -5), L = usageRec[id];
    if (out[id] || !L) continue;
    const past = (x) => x && x.resetsAt && Date.parse(x.resetsAt) <= Date.now();
    const zero = { pct: 0, resetsAt: '', idle: true };
    out[id] = { d: past(L) || L.idle ? zero : { pct: L.pct, resetsAt: L.resetsAt }, w: L.w ? (past(L.w) ? zero : L.w) : null, stale: true, at: L.at || 0 };
  }
  return out;
}
// 계정별 마지막 사용량을 data/usage-now.json에 남긴다 (최근 계정 20개만)
function rememberUsage(acct, d) {
  usageRec[acct] = { ...d, at: Date.now() };
  usageRec = Object.fromEntries(Object.entries(usageRec).sort((a, b) => b[1].at - a[1].at).slice(0, 20));
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(USAGE_NOW_FILE, JSON.stringify(usageRec)); } catch {}
}
// 입력창 뒤 5시간 사용량: 지금 쓰는 Claude 계정의 5시간 한도만, 1분 동안은 받아 둔 값을 쓴다 (화면이 여러 개여도 1분에 한 번만 묻는다)
// 계정별 마지막 값은 data/usage-now.json에 남긴다. 같은 계정이면 채팅방에 들어오자마자 그 값을 먼저 보여 주고, 뒤에서 새로 받는다
const USAGE_NOW_FILE = path.join(DATA_DIR, 'usage-now.json');
let usageRec = {};
try { usageRec = JSON.parse(fs.readFileSync(USAGE_NOW_FILE, 'utf8')) || {}; } catch {}
function currentClaudeAcct() { try { return JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8')).oauthAccount?.accountUuid || ''; } catch { return ''; } }
function lastClaudeUsage() {
  const d = usageRec[currentClaudeAcct()];
  if (!d) return null; // 처음 보는 계정 (또는 계정을 바꿈) → 화면은 불러오는 중 표시
  if (d.resetsAt && Date.parse(d.resetsAt) <= Date.now()) return { pct: 0, resetsAt: '', idle: true, w: d.w && d.w.resetsAt && Date.parse(d.w.resetsAt) > Date.now() ? d.w : null }; // 초기화 시각이 지났으면 0%부터
  const w = d.w && d.w.resetsAt && Date.parse(d.w.resetsAt) <= Date.now() ? { pct: 0, resetsAt: '', idle: true } : d.w || null;
  return { pct: d.pct, resetsAt: d.resetsAt, idle: !!d.idle, w };
}
let nowUsage = { acct: '', at: 0, d: null, p: null };
function claudeNowUsage() {
  const acct = currentClaudeAcct();
  if (nowUsage.acct === acct && Date.now() - nowUsage.at < 60000) return Promise.resolve(nowUsage.d);
  if (nowUsage.p && nowUsage.acct === acct) return nowUsage.p;
  nowUsage.acct = acct;
  nowUsage.p = (async () => {
    let d = null;
    try {
      const o = JSON.parse(fs.readFileSync(CLAUDE_CRED, 'utf8')).claudeAiOauth;
      if (o?.accessToken && !(o.expiresAt && o.expiresAt < Date.now() + 60000)) {
        const r = await fetch('https://api.anthropic.com/api/oauth/usage', {
          headers: { Authorization: 'Bearer ' + o.accessToken, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10000),
        });
        if (r.ok) {
          const j = await r.json(), x = j.five_hour, y = j.seven_day;
          const w = y && typeof y.utilization === 'number' ? (y.resets_at ? { pct: Math.round(y.utilization), resetsAt: y.resets_at } : { pct: 0, resetsAt: '', idle: true }) : null;
          // 5시간 창이 아직 시작 전이면(값이 없거나 초기화 시각이 없음) 0% · idle. 그래도 주간 값은 같이 넘긴다 (입력창 위 말풍선)
          if (x && typeof x.utilization === 'number' && x.resets_at) d = { pct: Math.round(x.utilization), resetsAt: x.resets_at };
          else if (x || w) d = { pct: 0, resetsAt: '', idle: true };
          if (d && w) d.w = w;
        }
      }
    } catch {}
    // 받아 오지 못하면(열쇠 만료·거절·시간 초과) 이 계정의 마지막 값을 stale로 넘긴다. 화면은 회색으로 보여 준다.
    // 초기화 시각이 이미 지난 칸은 0%·idle로 (그 사이 사용량이 비워졌다)
    if (!d && acct && usageRec[acct]) {
      const L = usageRec[acct], past = (x) => x && x.resetsAt && new Date(x.resetsAt) <= Date.now();
      d = past(L) || L.idle ? { pct: 0, resetsAt: '', idle: true } : { pct: L.pct, resetsAt: L.resetsAt };
      if (L.w) d.w = past(L.w) ? { pct: 0, resetsAt: '', idle: true } : L.w;
      d.stale = true;
    }
    if (d && acct && !d.stale) rememberUsage(acct, d);
    if (nowUsage.acct === acct) nowUsage = { acct, at: Date.now(), d, p: null };
    return d;
  })();
  return nowUsage.p;
}
// 마지막 Claude 계정을 지울 때: 로그인 정보를 지워 로그아웃 상태로 만든다 (다시 쓰려면 더보기 › AI에서 로그인)
function claudeSignOut() {
  nowUsage.at = 0;
  fs.rmSync(CLAUDE_CRED, { force: true });
  try {
    const cj = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8'));
    delete cj.oauthAccount;
    fs.writeFileSync(CLAUDE_JSON + '.tmp', JSON.stringify(cj, null, 2), { mode: 0o600 });
    fs.renameSync(CLAUDE_JSON + '.tmp', CLAUDE_JSON);
  } catch { /* 설정 파일이 없으면 지울 것도 없다 */ }
}
function switchClaudeAccount(id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('알 수 없는 계정');
  const f = path.join(ACCT_DIR, id + '.json');
  if (!fs.existsSync(f)) throw new Error('저장된 계정이 아니에요');
  saveCurrentAccount(); // 지금 계정의 최신 로그인 정보부터 보관
  nowUsage.at = 0; // 입력창 뒤 사용량은 새 계정 것으로 다시 받는다
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(CLAUDE_CRED + '.tmp', JSON.stringify(d.cred), { mode: 0o600 });
  fs.renameSync(CLAUDE_CRED + '.tmp', CLAUDE_CRED);
  const cj = JSON.parse(fs.readFileSync(CLAUDE_JSON, 'utf8'));
  cj.oauthAccount = d.oauthAccount;
  fs.writeFileSync(CLAUDE_JSON + '.tmp', JSON.stringify(cj, null, 2), { mode: 0o600 });
  fs.renameSync(CLAUDE_JSON + '.tmp', CLAUDE_JSON);
}

function addNotice(project, text, extra = {}) {
  const c = peekConv(project);
  if (!c) return; // 읽지 못한 대화에는 알림을 덧붙이지 않는다 (원본 보존)
  c.messages.push({ role: 'notice', text, ts: Date.now(), ...extra });
  saveConv(project);
}

// ---------- 채팅만으로 코드 수정 → 검사 → 재시작 (콘솔 접속 없이) ----------
// Claude가 data/restart-request 파일을 만들면, 응답이 끝난 뒤 서버가 새 코드를 검사하고
// 통과하면 스스로 종료 → start.sh의 루프가 새 코드로 다시 띄운다. 결과는 채팅에 알림으로 남긴다.
const BOOT_ID = Date.now(); // 감자알이 켜진 시각. 화면이 이 값이 바뀐 걸 보면 새로고침해서 새 화면 코드를 받는다
const SUPERVISED = process.env.GAMJA_SUPERVISED === '1'; // start.sh 루프 아래에서만 자가 재시작 허용
const RESTART_FLAG = path.join(DATA_DIR, 'restart-request');
const PENDING_FILE = path.join(DATA_DIR, 'restart-pending.json'); // 재시작 후 알릴 내용
const ROLLBACK_NOTE = path.join(DATA_DIR, 'rollback-note'); // start.sh가 자동 복구했을 때 남기는 표시
const VERSIONS_DIR = path.join(DATA_DIR, 'versions'); // 안정적으로 돌았던 코드 스냅샷
const MAX_VERSIONS = 10;
const SKIP_TOP = new Set(['data', '.env', 'node_modules', '.git']);
// 코드 폴더를 dest로 복사한다. 최상위 항목을 하나씩 복사한다 — dest가 코드 폴더 안(예: data/versions)이면
// 폴더 전체를 한 번에 cpSync 할 때 Node가 "자기 하위 폴더로 복사"라며 거절해서(ERR_FS_CP_EINVAL) 안정 버전이 저장되지 않았다
function copyCodeTree(dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(__dirname)) {
    if (SKIP_TOP.has(name)) continue;
    fs.cpSync(path.join(__dirname, name), path.join(dest, name), { recursive: true });
  }
}

function codeHash() {
  const h = crypto.createHash('sha256');
  (function walk(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!rel && SKIP_TOP.has(name)) continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full, rel + name + '/');
      else h.update(rel + name).update('\0').update(fs.readFileSync(full));
    }
  })(__dirname, '');
  return h.digest('hex').slice(0, 12);
}
const RUNNING_HASH = codeHash(); // 지금 실행 중인 코드

function listVersions() {
  try { return fs.readdirSync(VERSIONS_DIR).filter((n) => /^\d+-[0-9a-f]+$/.test(n)).sort(); } catch { return []; }
}
// 30초 동안 문제없이 돌면 "안정 버전"으로 저장 (시작하자마자 죽는 코드는 저장되지 않음)
function saveStableVersion() {
  const versions = listVersions();
  if (versions.length && versions[versions.length - 1].endsWith('-' + RUNNING_HASH)) return;
  // 안정 버전 = 지금 돌고 있는 코드여야 한다. 시작한 뒤 디스크의 코드가 바뀌었으면(교체 중이거나 교체 직후) 저장하지 않는다
  try {
    const disk = codeHash();
    if (disk !== RUNNING_HASH) { console.error(`안정 버전 저장 건너뜀: 디스크의 코드(${disk})가 실행 중인 코드(${RUNNING_HASH})와 달라요`); return; }
  } catch (e) { console.error('안정 버전 저장 건너뜀: 코드 확인 실패:', e.message); return; }
  try {
    const dest = path.join(VERSIONS_DIR, `${Date.now()}-${RUNNING_HASH}`);
    // 숨김 임시 폴더(.tmp-…)에 다 복사한 뒤 이름을 바꿔서 나타낸다. 복사 도중 끊기거나 디스크가 차도 반쪽 폴더가 안정 버전처럼 보이지 않는다
    // (start.sh 자동 복구는 data/versions 의 가장 새 폴더를 그대로 되돌리므로, 반쪽이 있으면 반쪽으로 복구된다)
    const tmp = path.join(VERSIONS_DIR, `.tmp-${path.basename(dest)}`);
    try { copyCodeTree(tmp); fs.renameSync(tmp, dest); } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    try { for (const n of fs.readdirSync(VERSIONS_DIR)) if (n.startsWith('.tmp-') && path.join(VERSIONS_DIR, n) !== tmp) fs.rmSync(path.join(VERSIONS_DIR, n), { recursive: true, force: true }); } catch { /* 폴더 없음 */ }
    for (const old of listVersions().slice(0, -MAX_VERSIONS)) fs.rmSync(path.join(VERSIONS_DIR, old), { recursive: true, force: true });
  } catch (e) {
    console.error('버전 저장 실패:', e.message);
  }
}

// 새 코드 검사: 문법 검사 + 임시 포트에 실제로 띄워서 응답하는지 확인
// 문법 검사는 감자알을 멈추지 않게 따로 띄운 프로그램으로 (한 번에 3개씩). 예전에는 하나씩 기다리며 돌려서, 폰에서는 검사하는 내내
// 감자알이 아무 요청에도 답하지 못하고 화면이 멈춘 것처럼 보였다
async function checkSyntax(files) {
  const { execFile } = require('child_process');
  const checkOne = (f) => new Promise((ok) => {
    execFile(process.execPath, ['--check', f], { cwd: __dirname }, (err, stdout, stderr) => ok(err ? { f, error: String(stderr || err.message).trim().slice(0, 1500) } : null));
  });
  const queue = files.slice();
  let bad = null;
  const worker = async () => {
    while (queue.length && !bad) {
      const e = await checkOne(queue.shift());
      if (e && !bad) bad = e;
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return bad;
}
async function checkNewCode() {
  const jsFiles = ['server.js', ...fs.readdirSync(PUBLIC_DIR).filter((f) => f.endsWith('.js')).map((f) => 'public/' + f)];
  const bad = await checkSyntax(jsFiles);
  if (bad) return { ok: false, error: `${bad.f} 문법 오류:\n${bad.error}` };
  return new Promise((resolve) => {
    const port = 40000 + Math.floor(Math.random() * 20000);
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'gamja-check-'));
    const child = spawn(process.execPath, ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmpData, GAMJA_SUPERVISED: '' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    child.stderr.on('data', (c) => { stderr += c; });
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(timeout);
      child.kill('SIGKILL');
      fs.rmSync(tmpData, { recursive: true, force: true });
      resolve(result);
    };
    const get = (p) => new Promise((ok) => {
      http.get({ host: '127.0.0.1', port, path: p, timeout: 1000 }, (r) => { r.resume(); ok(r.statusCode); }).on('error', () => ok(0));
    });
    const timer = setInterval(async () => {
      if ((await get('/api/me')) === 200 && (await get('/')) === 200) done({ ok: true });
    }, 400);
    const timeout = setTimeout(() => done({ ok: false, error: `새 서버가 10초 안에 응답하지 않았어요.\n${stderr.trim().slice(-1500)}` }), 10000);
    child.on('exit', (code) => { if (code !== null) done({ ok: false, error: `새 서버가 시작하자마자 종료됐어요 (코드 ${code}).\n${stderr.trim().slice(-1500)}` }); });
  });
}

let restarting = false;
// followUp: 재시작 후 Claude에게 결과를 알려 사용자에게 직접 보고하게 할지. depth: 자동 후속 실행 단계
function exitForRestart(project, doneText, { followUp = false, depth = 0, extra = {} } = {}) {
  fs.writeFileSync(PENDING_FILE, JSON.stringify({ project, text: doneText, followUp, depth, ...extra }));
  restarting = true;
  setTimeout(() => process.exit(0), 300); // start.sh 루프가 3초 뒤 다시 띄움
}

// ---------- 자동 후속 실행: 재시작 결과를 Claude에게 전달 → Claude가 사용자에게 보고하거나 스스로 고친다 ----------
// 무한 반복을 막기 위해 사용자 메시지 없이 이어지는 자동 실행은 MAX_AUTO 단계까지만
const MAX_AUTO = 3;
const AUTO_PREFIX = '[감자 자동 메시지]';
const nullRes = () => ({ writeHead() {}, write() {}, end() {}, on() {}, headersSent: false });
function runAuto(project, message, depth, label) {
  if (depth > MAX_AUTO) {
    addNotice(project, '⚠️ 자동 수정·재시작이 여러 번 반복돼서 멈췄어요. 상황을 확인하고 다시 말씀해 주세요.');
    return;
  }
  if (projectRuns.has(project) || restarting) return; // 사용자가 이미 다른 요청을 보냄
  handleChat(null, nullRes(), { message: `${AUTO_PREFIX} ${message}`, project }, { label, depth });
}
const AUTO_MSG = {
  restarted: (hash) => `네가 요청한 재시작이 끝났고 서버가 새 코드(${hash})로 정상 실행 중이야. ` +
    '사용자에게 무엇이 반영됐는지, 어떻게 확인하면 되는지 짧게 알려 줘. 추가 수정이 필요 없으면 data/restart-request를 다시 만들지 마.',
  checkFailed: (error) => '재시작 전 검사에서 새 코드가 실패해서 재시작하지 않았어. 서버는 이전 코드로 돌고 있어. 오류:\n' +
    `${error}\n아직 코드를 고치지 말고, 사용자에게 원인과 수정안을 쉽게 설명한 뒤 반영해도 될지 승인을 기다려 줘.`,
  rolledBack: () => '새 코드로 띄운 서버가 시작 직후 계속 죽어서, start.sh가 마지막 안정 버전으로 코드를 되돌렸어 ' +
    '(네 마지막 수정은 디스크에서 사라졌어). 아직 코드를 고치지 말고, 사용자에게 추정 원인과 수정안을 설명한 뒤 승인을 기다려 줘.',
};

// 재시작 요청이 있으면 검사 후 재시작. 반환: { status: 'none' | 'failed' | 'restart', error? }
// 재시작 전에: 답변 말고 다른 일(가져오기·내보내기·업로드·기타 변경)이 모두 끝날 때까지 기다린다.
// 제한 시간이 지나도 끝나지 않으면 재시작하지 않고(기다리던 요청 파일은 지운다) 어떤 일이 남았는지 알린다. 일을 강제로 끊지 않는다.
const DRAIN_MAX_MS = Number(TM.env('DRAIN_MAX_MS')) || 60 * 1000;
async function drainBeforeRestart() {
  const t0 = Date.now();
  let snap = activity.snapshot();
  while (snap.total > 0 && Date.now() - t0 < DRAIN_MAX_MS) { await new Promise((r) => setTimeout(r, 250)); snap = activity.snapshot(); }
  return { ok: snap.total === 0, snap, waitedMs: Date.now() - t0 };
}
function drainReport(snap) {
  const names = { chat: '답변', 'group-chat': '그룹 답변', import: '가져오기', export: '내보내기', upload: '사진 올리기', mutate: '기타 저장' };
  return Object.entries(snap.by).filter(([, n]) => n > 0).map(([k, n]) => `${names[k] || k} ${n}건`).join(', ') || '없음';
}
async function restartIfRequested(project, emit, depth = 0) {
  if (restarting || projectRuns.size || !fs.existsSync(RESTART_FLAG)) return { status: 'none' };
  if (activity.snapshot().total > 0) {
    emit('status', { text: '⏳ 진행 중인 일이 끝나길 기다리는 중...' });
    const d = await drainBeforeRestart();
    if (restarting || projectRuns.size || !fs.existsSync(RESTART_FLAG)) return { status: 'none' };
    if (!d.ok) {
      fs.rmSync(RESTART_FLAG, { force: true });
      console.error(`재시작 보류: ${Math.round(d.waitedMs / 1000)}초를 기다렸지만 일이 끝나지 않았어요 (${drainReport(d.snap)})`);
      addNotice(project, `⚠️ 진행 중인 일이 끝나지 않아서 재시작하지 않았어요 (${drainReport(d.snap)}, ${Math.round(d.waitedMs / 1000)}초 기다림). 일이 끝난 뒤 다시 요청해 주세요.`);
      return { status: 'none', drain: 'timeout' };
    }
  }
  let reason = '';
  try { reason = fs.readFileSync(RESTART_FLAG, 'utf8').trim().slice(0, 300); } catch {}
  fs.rmSync(RESTART_FLAG, { force: true });
  if (!SUPERVISED) {
    addNotice(project, '⚠️ 재시작 요청이 있었지만, 서버가 start.sh로 실행되지 않아서 스스로 재시작할 수 없어요.');
    return { status: 'none' };
  }
  emit('status', { text: '🔍 새 코드 검사 중...' });
  const r = await checkNewCode();
  if (!r.ok) {
    addNotice(project, `❌ 새 코드 검사에 실패해서 재시작하지 않았어요. 서버는 이전 코드로 계속 돌아갑니다.\n\n${r.error}`);
    return { status: 'failed', error: r.error };
  }
  addNotice(project, `🔄 검사 통과! 서버를 재시작합니다... (몇 초 걸려요)${reason ? `\n변경: ${reason}` : ''}`, { restartPending: true });
  exitForRestart(project, '✅ 재시작 완료! 새 코드가 적용됐어요.', { followUp: true, depth });
  return { status: 'restart' };
}

// 실행 중인 버전 바로 이전의 안정 버전으로 되돌리기
function rollback(project) {
  const target = listVersions().reverse().find((v) => !v.endsWith('-' + RUNNING_HASH));
  if (!target) return false;
  fs.cpSync(path.join(VERSIONS_DIR, target), __dirname, { recursive: true, force: true });
  addNotice(project, `⏪ 이전 버전(${new Date(Number(target.split('-')[0])).toLocaleString('ko-KR')})으로 되돌리고 재시작합니다...`, { restartPending: true });
  exitForRestart(project, '✅ 이전 버전으로 되돌렸어요.');
  return true;
}

// ---------- 🆕 감자알 자동 업데이트 ----------
// 감자 앱 안의 감자알은 gamja-release의 최신 코드 묶음을 켤 때와 3시간마다 확인해 스스로 업데이트한다.
// 코드 묶음에 BUILD 파일이 들어 있는 감자 앱 설치본에서만 켜진다 (개발용 폰에는 BUILD가 없어 꺼져 있다).
// 순서: 내려받기 → 체크섬 확인 → 지금 코드 백업 → 교체 → 새 코드 검사(checkNewCode) → 재시작.
// 검사에 실패하면 원래 코드로 되돌린다. 재시작 뒤 시작하자마자 죽으면 start.sh의 자동 복구가 이어받는다.
// start.sh(감시 루프)는 안전장치라서 자동으로 바꾸지 않는다.
const UPDATE_BASE = process.env.GAMJA_UPDATE_URL || 'https://github.com/webgamja/gamja-release/releases/latest/download';
const BUILD_FILE = path.join(__dirname, 'BUILD');
const readBuild = () => { try { return parseInt(fs.readFileSync(BUILD_FILE, 'utf8'), 10) || 0; } catch { return 0; } };
const RUNNING_BUILD = readBuild();
let checkingUpdate = false; // "지금 확인" 버튼이 겹쳐서 눌리는 것을 막는다
let stagedVersion = null; // 코드는 교체했지만 응답 중이라 아직 재시작하지 못한 버전

async function updateOnce() {
  if (restarting) return 'skip';
  if (projectRuns.size) return 'busy'; // 답변 중에는 재시작하지 않는다
  if (stagedVersion) return finishUpdate(stagedVersion);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gamja-update-'));
  try {
    const metaFile = path.join(tmp, 'latest.json');
    await download(`${UPDATE_BASE}/latest.json`, metaFile);
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!(meta.build > RUNNING_BUILD)) return 'latest';
    const pack = path.join(tmp, 'gamja-egg.pack');
    await download(`${UPDATE_BASE}/gamja-egg.pack`, pack);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(pack)).digest('hex');
    if (sha !== meta.packSha256) throw new Error('내려받은 파일이 손상됐어요 (체크섬이 달라요)');
    if (projectRuns.size) return 'busy';

    saveStableVersion(); // 복구용: 지금 돌고 있는 코드를 안정 버전으로 남긴다
    const backup = path.join(tmp, 'backup');
    copyCodeTree(backup);
    require('child_process').execFileSync('tar', ['-xzf', pack, '-C', __dirname, '--exclude=./start.sh'], { stdio: 'pipe' });
    const r = await checkNewCode();
    if (!r.ok) {
      fs.cpSync(backup, __dirname, { recursive: true, force: true });
      throw new Error(`새 버전 검사에 실패해서 이전 코드로 되돌렸어요: ${r.error}`);
    }
    console.log(`자동 업데이트: ${RUNNING_BUILD} → ${meta.build} 적용`);
    if (projectRuns.size) { stagedVersion = meta.version; return 'busy'; }
    return finishUpdate(meta.version);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
function finishUpdate(version) {
  exitForRestart('', '', { extra: { update: version } });
  return 'restart';
}
// 업데이트 기록 (최근 20개). 대화에 쌓지 않고 여기에 남긴다
const UPDATES_FILE = path.join(DATA_DIR, 'updates.json');
function recentUpdates() {
  try { return JSON.parse(fs.readFileSync(UPDATES_FILE, 'utf8')); } catch { return []; }
}
function recordUpdate(version, notes = []) {
  const list = [...recentUpdates(), { version, ts: Date.now(), ...(notes.length ? { notes } : {}) }].slice(-20);
  try { fs.writeFileSync(UPDATES_FILE, JSON.stringify(list)); } catch {}
}

// 바뀐 내용 (public/whatsnew.json · 새것이 먼저). 이 폰이 처음 보는 항목 = 방금 업데이트로 들어온 내용이라서, 그 업데이트 기록에 붙여 둔다
const WHATSNEW_SEEN = path.join(DATA_DIR, 'whatsnew-seen.json');
function readWhatsNew() {
  try { const d = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'whatsnew.json'), 'utf8')); return Array.isArray(d.entries) ? d.entries.filter((e) => e && e.id) : []; } catch { return []; }
}
// 켤 때 한 번: 처음 보는 항목 id들을 돌려주고 "본 것"에 더한다. 기록이 없으면(첫 설치) 업데이트로 켜진 때만 전부 새것으로 본다
function syncWhatsNew(isUpdate) {
  const ids = readWhatsNew().map((e) => e.id);
  let seen = null;
  try { seen = JSON.parse(fs.readFileSync(WHATSNEW_SEEN, 'utf8')); } catch {}
  if (!Array.isArray(seen)) seen = null;
  const fresh = seen ? ids.filter((id) => !seen.includes(id)) : (isUpdate ? ids : []);
  if (!seen || fresh.length) { try { fs.writeFileSync(WHATSNEW_SEEN, JSON.stringify([...new Set([...(seen || []), ...ids])].slice(-500))); } catch {} }
  return fresh;
}
// 화면에 보낼 업데이트 기록: 붙여 둔 항목 id를 실제 내용(ko/en 목록)으로 바꾼다
function updatesWithNotes() {
  const byId = Object.fromEntries(readWhatsNew().map((e) => [e.id, e]));
  return recentUpdates().slice(-8).reverse().map((u) => ({ version: u.version, ts: u.ts, notes: (u.notes || []).map((id) => byId[id]).filter(Boolean).map((e) => ({ ko: e.ko || [], en: e.en || [] })) }));
}

const AUTO_UPDATE_OFF = process.env.GAMJA_AUTO_UPDATE === 'off'; // 개발판 감자 앱의 감자알: 운영 코드로 바뀌지 않게 자동 업데이트를 끈다
function startAutoUpdate() {
  if (!SUPERVISED || !fs.existsSync(BUILD_FILE) || AUTO_UPDATE_OFF) return;
  const tick = async () => {
    let wait = 3 * 3600 * 1000; // 켤 때 한 번(2분 뒤), 이후 3시간마다
    try { if (settings.autoUpdate !== false && (await updateOnce()) === 'busy') wait = 10 * 60 * 1000; }
    catch (e) { console.error('자동 업데이트 실패:', e.message); wait = 3600 * 1000; }
    setTimeout(tick, wait).unref();
  };
  setTimeout(tick, 2 * 60 * 1000).unref(); // 켜진 지 2분 뒤 첫 확인 (그 전에는 30초 안정 버전 저장 등이 먼저)
}

// ---------- ⬆️ Node 24로 올리기 ----------
// 감자 앱 설치본은 처음에 우분투 apt의 Node 18(지원 종료)로 깔린다. 감자알 업데이트로 새 코드가 들어오면
// 켜질 때 nodejs.org의 Node 24 LTS 공식 파일을 받아 /usr/local/bin/node에 놓고 재시작한다.
// start.sh는 PATH에서 node를 찾고 /usr/local/bin이 /usr/bin보다 앞이라 start.sh를 바꾸지 않아도 다음 시작부터 24로 뜬다.
// 실패하면 지금 Node로 계속 돌고 하루 뒤 다시 시도한다. 되돌리려면 /usr/local/bin/node 파일 하나만 지운다.
const NODE_WANT = 24;
const NODE_DIST = process.env.GAMJA_NODE_DIST_URL || `https://nodejs.org/dist/latest-v${NODE_WANT}.x`;
const NODE_TARGET = process.env.GAMJA_NODE_TARGET || '/usr/local/bin/node';
const NODE_TRY_FILE = path.join(DATA_DIR, 'node-upgrade-try');
async function upgradeNodeOnce() {
  const cp = require('child_process');
  const plat = process.platform === 'linux' && { arm64: 'linux-arm64', x64: 'linux-x64' }[process.arch];
  if (!plat) return 'skip';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gamja-node-'));
  try {
    const sums = path.join(tmp, 'SHASUMS256.txt');
    await download(`${NODE_DIST}/SHASUMS256.txt`, sums);
    const line = fs.readFileSync(sums, 'utf8').split('\n').map((l) => l.trim().split(/\s+/)).find((x) => x[1] && x[1].endsWith(`-${plat}.tar.gz`));
    if (!line) throw new Error(`${plat} 파일을 찾지 못했어요`);
    const [sha, name] = line;
    if (!/^node-v\d+\.\d+\.\d+-linux-[a-z0-9]+\.tar\.gz$/.test(name)) throw new Error('파일 이름이 이상해요');
    const tgz = path.join(tmp, name);
    await download(`${NODE_DIST}/${name}`, tgz);
    const got = await new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      fs.createReadStream(tgz).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
    });
    if (got !== sha) throw new Error('내려받은 Node 파일이 손상됐어요 (체크섬이 달라요)');
    const dir = name.replace(/\.tar\.gz$/, '');
    cp.execFileSync('tar', ['-xzf', tgz, '-C', tmp, `${dir}/bin/node`], { stdio: 'pipe' });
    const bin = path.join(tmp, dir, 'bin', 'node');
    const ver = cp.execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000 }).trim();
    if (parseInt(ver.slice(1), 10) < NODE_WANT) throw new Error(`받은 Node가 ${ver}라서 쓰지 않아요`);
    // 임시 파일에 복사한 뒤 이름을 바꿔서, 중간에 끊겨도 반쯤 쓰인 node가 남지 않게 한다
    fs.mkdirSync(path.dirname(NODE_TARGET), { recursive: true });
    const part = `${NODE_TARGET}.part`;
    fs.copyFileSync(bin, part);
    fs.chmodSync(part, 0o755);
    fs.renameSync(part, NODE_TARGET);
    console.log(`Node ${process.version} → ${ver} 설치 (${NODE_TARGET})`);
    return 'installed';
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
function startNodeUpgrade() {
  if (!SUPERVISED || !fs.existsSync(BUILD_FILE)) return; // 감자 앱 안에서만 (개발폰은 이미 최신 Node)
  if (parseInt(process.versions.node, 10) >= NODE_WANT) return;
  let ready = false; // 설치는 끝났고 답변이 끝나기를 기다리는 중
  const tick = async () => {
    let wait = 24 * 3600 * 1000;
    try {
      if (ready) {
        if (projectRuns.size || restarting) return setTimeout(tick, 10 * 60 * 1000).unref();
        exitForRestart('', '', { extra: { update: `Node ${NODE_WANT}` } }); return;
      }
      const last = parseInt(fs.readFileSync(NODE_TRY_FILE, 'utf8'), 10) || 0;
      if (Date.now() - last < 20 * 3600 * 1000) return setTimeout(tick, 3600 * 1000).unref();
      if (projectRuns.size || restarting) return setTimeout(tick, 10 * 60 * 1000).unref();
      fs.writeFileSync(NODE_TRY_FILE, String(Date.now()));
      if ((await upgradeNodeOnce()) === 'installed') {
        if (projectRuns.size) { ready = true; wait = 10 * 60 * 1000; } // 답변이 끝나면 재시작
        else { exitForRestart('', '', { extra: { update: `Node ${NODE_WANT}` } }); return; }
      }
    } catch (e) { console.error('Node 24 올리기 실패:', e.message); crashLog(`node-upgrade-failed ${e.message}`); }
    setTimeout(tick, wait).unref();
  };
  setTimeout(tick, 5 * 60 * 1000).unref(); // 켜진 지 5분 뒤 (자동 업데이트 첫 확인 뒤)
}

// ---------- 🌐 외부 접속 주소 (Cloudflare 무료 빠른 터널) ----------
// https://무작위.trycloudflare.com 주소를 만들어 아이폰 Safari 등에서도 https로 접속(마이크 사용 가능)하게 한다.
// 터널 프로그램은 서버와 따로 떠 있게 해서(detached) 서버가 재시작해도 주소가 바뀌지 않는다.
const TUNNEL_BIN = path.join(DATA_DIR, 'bin', 'cloudflared');
const TUNNEL_STATE = path.join(DATA_DIR, 'tunnel.json'); // { pid, url }
const TUNNEL_LOG = path.join(DATA_DIR, 'tunnel.log');
const tunnel = { status: 'off', url: null, pid: null, error: null };
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function loadTunnelState() {
  try {
    const s = JSON.parse(fs.readFileSync(TUNNEL_STATE, 'utf8'));
    if (s.pid && pidAlive(s.pid)) Object.assign(tunnel, { status: 'on', url: s.url, pid: s.pid });
    else fs.rmSync(TUNNEL_STATE, { force: true });
  } catch {}
}
function download(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    require('https').get(url, { headers: { 'User-Agent': 'gamja' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).toString(), dest, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`내려받기 실패 (HTTP ${res.statusCode})`)); }
      const tmp = dest + '.part';
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => out.close(() => { fs.renameSync(tmp, dest); fs.chmodSync(dest, 0o755); resolve(); }));
      out.on('error', reject);
    }).on('error', reject);
  });
}
// 개발자·Pro 모드: 외부 접속 주소(인터넷 터널)는 Pro에서 우리 서버로 제공할 예정이라, 무료 감자에서는 막아 둔다.
// 개발 중인 폰에서만 data/pro-mode 파일을 두거나 .env에 GAMJA_PRO=1을 적으면 켜진다
let tunnelPinFails = 0, tunnelPinLockUntil = 0, tunnelUnlockUntil = 0; // SSL Connect 암호 시도 제한, 통과 뒤 10분 동안 켤 수 있다
const PRO_MODE = process.env.GAMJA_PRO === '1' || fs.existsSync(path.join(DATA_DIR, 'pro-mode'));
async function startTunnel() {
  if (tunnel.status === 'on' || tunnel.status === 'starting') return;
  Object.assign(tunnel, { status: 'starting', url: null, error: null });
  try {
    if (!fs.existsSync(TUNNEL_BIN)) {
      const arch = { arm64: 'arm64', x64: 'amd64', arm: 'arm' }[os.arch()];
      if (!arch) throw new Error(`지원하지 않는 기기 종류예요 (${os.arch()})`);
      fs.mkdirSync(path.dirname(TUNNEL_BIN), { recursive: true });
      await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`, TUNNEL_BIN);
    }
    fs.writeFileSync(TUNNEL_LOG, '');
    const log = fs.openSync(TUNNEL_LOG, 'a');
    // 로그는 파일로 (서버가 재시작해도 터널이 끊기지 않도록 서버와 연결을 끊어 둔다)
    const child = spawn(TUNNEL_BIN, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${PORT}`],
      { env: childEnv(), detached: true, stdio: ['ignore', log, log] });
    child.unref();
    fs.closeSync(log);
    tunnel.pid = child.pid;
    // 로그에서 주소가 나올 때까지 최대 40초 기다린다
    for (let i = 0; i < 80; i++) {
      await new Promise((ok) => setTimeout(ok, 500));
      if (!pidAlive(child.pid)) throw new Error('터널 프로그램이 바로 종료됐어요.\n' + fs.readFileSync(TUNNEL_LOG, 'utf8').slice(-800));
      const m = fs.readFileSync(TUNNEL_LOG, 'utf8').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        Object.assign(tunnel, { status: 'on', url: m[0] });
        fs.writeFileSync(TUNNEL_STATE, JSON.stringify({ pid: child.pid, url: m[0] }));
        return;
      }
    }
    throw new Error('40초 안에 주소를 받지 못했어요. 네트워크를 확인해 주세요.');
  } catch (e) {
    if (tunnel.pid && pidAlive(tunnel.pid)) { try { process.kill(tunnel.pid); } catch {} }
    Object.assign(tunnel, { status: 'error', url: null, pid: null, error: e.message });
  }
}
function stopTunnel() {
  if (tunnel.pid && pidAlive(tunnel.pid)) { try { process.kill(tunnel.pid); } catch {} }
  fs.rmSync(TUNNEL_STATE, { force: true });
  Object.assign(tunnel, { status: 'off', url: null, pid: null, error: null });
}

// ---------- 다른 폰에 설치: 로그인한 사용자가 만든 30분짜리 링크로만 동작 ----------
// 새 폰의 Termux에서 `curl .../install/<토큰> | bash` → 코드 묶음을 받아 scripts/install.sh 실행.
// 묶음에는 코드만 들어간다 (.env 비밀번호·대화 기록·버전 백업 제외).
const INSTALL_TTL = 30 * 60e3;
function makeInstallToken() {
  const exp = Date.now() + INSTALL_TTL;
  return `${exp}.${sign('install.' + exp)}`;
}
function verifyInstallToken(token) {
  const [exp, sig] = String(token).split('.');
  return Number(exp) > Date.now() && !!sig && safeEqual(sign('install.' + exp), sig);
}
function installScript(base, token) {
  // bash가 스크립트 전체를 읽은 뒤 실행하도록 main 함수로 감싼다 (curl | bash 로 실행되므로)
  return `#!/data/data/com.termux/files/usr/bin/bash
main() {
  set -euo pipefail
  echo "🥔 감자 내려받는 중..."
  local dir="$HOME/gamja-src"
  rm -rf "$dir" && mkdir -p "$dir"
  curl -fsSL "${base}/bundle/${token}" | tar -xzf - -C "$dir"
  bash "$dir/scripts/install.sh" </dev/tty
}
main
`;
}
function sendBundle(res) {
  res.writeHead(200, { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' });
  const tar = spawn('tar', ['-czf', '-', '--exclude=./data', '--exclude=./.env', '--exclude=./.git', '--exclude=./node_modules', '-C', __dirname, '.'],
    { env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  tar.stdout.pipe(res);
  tar.on('error', () => res.end());
}

// ---------- Claude 실행 & SSE 스트리밍 ----------
const running = new Map(); // runId -> child
const projectRuns = new Map(); // project -> { runId, live: { text, tools, status } } (프로젝트당 1개만 실행)

// Termux(tmux 등)에서 상속된 LD_PRELOAD(bionic용 .so)는 glibc 바이너리인 claude를 깨뜨린다
// ("error while loading shared libraries: libc.so") → 자식 프로세스 환경에서 제거
// ---- 웹 로그인용 가상 터미널 ----
class MiniScreen { // 화면 글자만 필요한 아주 작은 터미널 (색은 버린다)
  constructor() { this.lines = ['']; this.r = 0; this.c = 0; this.esc = ''; this.rows = 36; }
  _line(r) { while (this.lines.length <= r) this.lines.push(''); return r; }
  _put(ch) { this._line(this.r); let l = this.lines[this.r]; if (l.length < this.c) l = l.padEnd(this.c); this.lines[this.r] = l.slice(0, this.c) + ch + l.slice(this.c + 1); this.c++; }
  feed(str) {
    for (const ch of str) {
      if (this.esc) {
        this.esc += ch;
        const e = this.esc;
        if (e.length === 2 && ch !== '[' && ch !== ']' && ch !== 'P') { this.esc = ''; continue; }
        if (e[1] === 'P') { if (e.endsWith('\x1b\\')) this.esc = ''; continue; }
        if (e[1] === ']') { if (ch === '\x07' || e.endsWith('\x1b\\')) this.esc = ''; continue; }
        if (e[1] === '[' && /[@-~]/.test(ch) && e.length > 2) { this._csi(e.slice(2, -1), ch); this.esc = ''; }
        continue;
      }
      if (ch === '\x1b') this.esc = ch;
      else if (ch === '\r') this.c = 0;
      else if (ch === '\n') { this.r++; this._line(this.r); }
      else if (ch === '\b') this.c = Math.max(0, this.c - 1);
      else if (ch === '\t') this.c = (this.c + 8) & ~7;
      else if (ch >= ' ') this._put(ch);
    }
    if (this.lines.length > 600) { const cut = this.lines.length - 600; this.lines.splice(0, cut); this.r = Math.max(0, this.r - cut); }
  }
  _csi(args, f) {
    const n = parseInt(args.replace(/[^0-9;]/g, '').split(';')[0], 10) || 0;
    const top = Math.max(0, this.lines.length - this.rows);
    if (f === 'A') this.r = Math.max(0, this.r - (n || 1));
    else if (f === 'B') { this.r += n || 1; this._line(this.r); }
    else if (f === 'C') this.c += n || 1;
    else if (f === 'D') this.c = Math.max(0, this.c - (n || 1));
    else if (f === 'G') this.c = Math.max(0, (n || 1) - 1);
    else if (f === 'H' || f === 'f') { const [rr, cc] = args.split(';').map((x) => parseInt(x, 10) || 1); this.r = top + rr - 1; this._line(this.r); this.c = cc - 1; }
    else if (f === 'K') { this._line(this.r); const l = this.lines[this.r]; this.lines[this.r] = n === 2 ? '' : n === 1 ? ' '.repeat(Math.min(this.c + 1, l.length)) + l.slice(this.c + 1) : l.slice(0, this.c); }
    else if (f === 'J') { if (n === 0) { this.lines.length = this.r + 1; this.lines[this.r] = (this.lines[this.r] || '').slice(0, this.c); } else if (n >= 2) { this.lines = ['']; this.r = 0; } }
  }
  text() { return this.lines.map((l) => l.replace(/\s+$/, '')).join('\n'); }
}
const cliLogin = { child: null, screen: null, relogin: false, sentLogin: false, timer: null };
function cliLoginStop() {
  const c = cliLogin.child;
  cliLogin.child = null;
  clearTimeout(cliLogin.timer);
  clearTimeout(cliLogin.fallback);
  if (c) { try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch {} } }
}
function cliLoginStart(relogin, full) {
  cliLoginStop();
  const screen = new MiniScreen();
  Object.assign(cliLogin, { screen, relogin, sentLogin: false, readyAt: 0, stage: 'STARTING' });
  // 처음 로그인이든 다시 로그인·계정 추가든 구독 계정 로그인 명령으로 바로 브라우저 단계부터 (감자는 -p 로만 Claude를 써서 글자 스타일 선택은 필요 없다)
  // 이 명령이 15초 안에 로그인 주소를 못 띄우면 예전처럼 공식 첫 화면(글자 스타일 → 로그인 방법 → 브라우저)으로 넘어간다
  const bin = JSON.stringify(CLAUDE_BIN);
  const cmd = full ? bin : `${bin} auth login --claudeai`;
  const env = { ...childEnv(), TERM: 'xterm-256color', BROWSER: 'true' };
  delete env.TMUX; delete env.TMUX_PANE; // tmux 안에서 돌고 있어도 Claude Code가 tmux 전용 신호를 쓰지 않게
  cliLogin.startedAt = Date.now(); cliLogin.auth = !full;
  const child = spawn('script', ['-qfc', `stty cols 100 rows 36; exec ${cmd}`, '/dev/null'], { cwd: __dirname, detached: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
  cliLogin.child = child;
  const eat = (d) => screen.feed(d.toString());
  child.stdout.on('data', eat); child.stderr.on('data', eat);
  child.on('error', () => {});
  const t0 = cliLogin.startedAt;
  const noUrl = () => cliLogin.screen === screen && !full && !credChangedSince(t0) && !screen.text().includes('oauth/authorize');
  child.on('close', () => {
    if (cliLogin.child !== child) return; // 나가기·다시 시작으로 감자알이 끈 것
    cliLogin.child = null;
    if (noUrl()) cliLoginStart(relogin, true); // 주소도 없이 바로 끝났다 (명령을 모르는 옛 버전 등)
  });
  if (!full) { cliLogin.fallback = setTimeout(() => { if (noUrl() && cliLogin.child === child) cliLoginStart(relogin, true); }, 15000); cliLogin.fallback.unref(); }
  cliLogin.timer = setTimeout(cliLoginStop, 15 * 60 * 1000);
  cliLogin.timer.unref();
}
function cliLoginKey(k, text, submit) {
  const c = cliLogin.child;
  if (!c) return;
  const KEYS = { up: '\x1b[A', down: '\x1b[B', enter: '\r', esc: '\x1b' };
  if (KEYS[k]) c.stdin.write(KEYS[k]);
  else if (k === 'text' && text && text.length <= 2000 && !/[\x00-\x1f\x7f]/.test(text)) {
    c.stdin.write(text);
    // 붙여 넣은 글과 Enter를 한꺼번에 보내면 Enter가 글의 일부로 들어가 완료가 안 될 수 있다 → 잠깐 뒤에 따로 보낸다
    if (submit) setTimeout(() => { if (cliLogin.child === c) c.stdin.write('\r'); }, 500);
  }
}
function credChangedSince(t) { try { return fs.statSync(CLAUDE_CRED).mtimeMs > t; } catch { return false; } }
function claudeLoggedIn() { try { return !!JSON.parse(fs.readFileSync(CLAUDE_CRED, 'utf8')).claudeAiOauth; } catch { return false; } }
// ---------- Codex (OpenAI) 설치·로그인: 더보기 → AI → Codex → 계정 설정 ----------
// 로그인은 Codex CLI의 "기기 코드" 방식(codex login --device-auth): 화면에 주소와 코드를 보여 주고, 사용자가 브라우저에서 넣으면 끝난다
// 아직 대화에는 쓰지 않는다 (/api/me 의 ai.codex는 false 그대로 — 콘솔이 "AI 연결됨"으로 오해하지 않게). 로그인 상태는 codexLogin으로 따로 알린다
const CODEX_HOME = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex');
const codexJob = { installing: false, installError: '', log: [], login: null };
// codex 명령이 있어도 실행 파일이 빠져 있을 수 있어서(위 설치 설명) 실제로 --version이 되는지 본다. 한 번 되면 기억해 둔다
// 감자알 환경(Termux LD_PRELOAD)에서는 codex 명령의 첫 줄(#!/usr/bin/env node)이 Ubuntu 쪽 env로 풀려 libc.so 오류로 못 켠다
// → PATH에서 찾은 codex의 실제 파일(codex.js)을 지금 쓰는 node로 바로 실행한다
function codexCmd(args) {
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    try { const f = fs.realpathSync(path.join(dir, 'codex')); if (/\.js$/.test(f)) return [process.execPath, [f, ...args]]; return [f, args]; } catch { /* 다음 폴더 */ }
  }
  return ['codex', args];
}
let codexOk = false;
function codexInstalled() {
  if (codexOk) return true;
  if (codexJob.installing || !hasCmd('codex')) return false;
  try { require('child_process').execFileSync(...codexCmd(['--version']), { stdio: 'ignore', timeout: 8000 }); codexOk = true; } catch {}
  return codexOk;
}
function codexAccount() {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(CODEX_HOME, 'auth.json'), 'utf8'));
    if (a.OPENAI_API_KEY) return { ok: true, email: 'API key' };
    const idt = a.tokens?.id_token;
    if (!idt) return { ok: false };
    let email = '';
    try { email = JSON.parse(Buffer.from(String(idt).split('.')[1], 'base64url').toString()).email || ''; } catch {}
    return { ok: true, email: email ? maskEmail(email) : '' };
  } catch { return { ok: false }; }
}
function codexState() {
  const acc = codexAccount(), l = codexJob.login;
  return {
    installed: codexInstalled(), installing: codexJob.installing, installError: codexJob.installError, log: codexJob.log.slice(-3),
    loggedIn: acc.ok, account: acc.email || '',
    login: l ? { stage: l.stage, url: l.url, code: l.code, error: l.error, expiresAt: l.expiresAt } : null,
    accounts: listCodexAccounts(),
  };
}
function codexInstall() {
  if (codexJob.installing) return;
  codexJob.installing = true; codexJob.installError = ''; codexJob.log = [];
  // npm은 이 폰의 Node를 "android"로 보고 리눅스용 실행 파일을 빼먹는다 → 그때는 같은 버전의 리눅스용 묶음을 받아 vendor 폴더에 넣는다
  // npm·node는 "지금 감자알을 돌리는 node"로 바로 부른다: PATH에 node가 안 잡히거나 npm의 첫 줄(#!/usr/bin/env node)이 못 풀리는 환경에서 종료 코드 127로 멈추던 문제
  const nodeDir = path.dirname(process.execPath);
  const npmCli = [path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((f) => fs.existsSync(f)) || '';
  // 감자 앱이 설치한 Ubuntu에는 npm이 없다(apt nodejs와 감자가 넣는 Node 24 모두 node만 있음) → 그때는 npm 묶음을 받아 data/npm에 두고 쓴다
  // npm 10은 Node 18(Node 24를 못 받은 경우)에서도 돈다
  const script = [
    'set -e -o pipefail',
    'node() { "$GAMJA_NODE" "$@"; }',
    'for c in tar mktemp uname; do command -v $c >/dev/null 2>&1 || { echo "$c 명령을 찾을 수 없어요"; exit 127; }; done',
    'if [ -n "$GAMJA_NPM_CLI" ]; then npm() { "$GAMJA_NODE" "$GAMJA_NPM_CLI" "$@"; }',
    'elif ! command -v npm >/dev/null 2>&1; then',
    '  C="$GAMJA_NPM_HOME/package/bin/npm-cli.js"',
    '  if ! node "$C" --version >/dev/null 2>&1; then',
    '    echo "npm 받는 중..."',
    '    rm -rf "$GAMJA_NPM_HOME"; mkdir -p "$GAMJA_NPM_HOME"',
    '    node -e "fetch(\'https://registry.npmjs.org/npm/next-10\').then(r=>r.json()).then(j=>fetch(j.dist.tarball)).then(r=>{if(!r.ok)throw new Error(\'npm 받기 실패 \'+r.status);return r.arrayBuffer()}).then(b=>process.stdout.write(Buffer.from(b))).catch(e=>{console.error(e.message);process.exit(1)})" | tar xz -C "$GAMJA_NPM_HOME"',
    '  fi',
    '  npm() { "$GAMJA_NODE" "$C" "$@"; }',
    'fi',
    'npm install -g @openai/codex',
    'D="$(npm root -g)/@openai/codex"',
    'if ! node "$D/bin/codex.js" --version >/dev/null 2>&1; then',
    '  V=$(node -p "require(process.argv[1]).version" "$D/package.json")',
    '  case "$(uname -m)" in aarch64|arm64) P=linux-arm64;; x86_64) P=linux-x64;; *) echo "지원하지 않는 기기예요"; exit 3;; esac',
    '  T=$(mktemp -d); cd "$T"; npm pack "@openai/codex@$V-$P"; tar xzf ./*.tgz',
    '  rm -rf "$D/vendor"; mv package/vendor "$D/vendor"; cd /; rm -rf "$T"',
    'fi',
    'node "$D/bin/codex.js" --version',
  ].join('\n');
  const env = { ...process.env, GAMJA_NODE: process.execPath, GAMJA_NPM_CLI: npmCli, GAMJA_NPM_HOME: path.join(DATA_DIR, 'npm'), PATH: `${nodeDir}:${process.env.PATH || ''}` };
  const p = spawn('bash', ['-c', script], { env });
  const feed = (b) => { for (const ln of String(b).split('\n')) if (ln.trim()) codexJob.log.push(ln.slice(0, 200)); codexJob.log = codexJob.log.slice(-20); };
  p.stdout.on('data', feed); p.stderr.on('data', feed);
  p.on('error', (e) => { codexJob.installing = false; codexJob.installError = e.message; });
  p.on('close', (code) => {
    codexJob.installing = false;
    if (code === 0) return;
    // 원인을 알 수 있게 설치 기록의 마지막 줄을 같이 보여 준다
    const last = codexJob.log[codexJob.log.length - 1] || '';
    codexJob.installError = code === 127
      ? `설치에 필요한 명령을 찾지 못했어요 (종료 코드 127)${last ? `: ${last}` : ''}`
      : `설치가 끝까지 되지 않았어요 (종료 코드 ${code})${last ? `: ${last}` : ''}. 인터넷 연결과 저장 공간을 확인한 뒤 다시 눌러 주세요.`;
  });
}
function codexLoginStop() {
  const l = codexJob.login;
  if (l?.child) { try { l.child.kill(); } catch {} }
  codexJob.login = null;
}
function codexLoginStart() {
  codexLoginStop();
  saveCodexAccount(); // 다른 계정으로 로그인하기 전에 지금 계정을 보관해 둔다
  const l = { stage: 'STARTING', url: '', code: '', error: '', expiresAt: 0, out: '', child: null };
  codexJob.login = l;
  const child = spawn(...codexCmd(['login', '--device-auth']), { env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  l.child = child;
  const feed = (b) => {
    l.out = (l.out + String(b).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')).slice(-8000);
    const u = l.out.match(/https:\/\/auth\.openai\.com\/\S+/), c = l.out.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/);
    if (u && c && l.stage === 'STARTING') { l.url = u[0]; l.code = c[1]; l.stage = 'CODE'; l.expiresAt = Date.now() + 15 * 60 * 1000; }
  };
  child.stdout.on('data', feed); child.stderr.on('data', feed);
  child.on('error', (e) => { l.stage = 'ERROR'; l.error = e.message; l.child = null; });
  child.on('close', (code) => {
    l.child = null;
    if (codexJob.login !== l) return;
    if (code === 0 && codexAccount().ok) { l.stage = 'SUCCESS'; saveCodexAccount(); return; }
    l.stage = 'ERROR';
    l.error = /timed out/i.test(l.out) ? '코드 시간이 지났어요. 다시 눌러 새 코드를 받아 주세요.' : ((l.out.match(/Error[^\n]*/) || [])[0] || `로그인이 끝나지 않았어요 (종료 코드 ${code})`);
  });
}
function codexLogout(done) {
  const p = spawn(...codexCmd(['logout']), { env: process.env, stdio: 'ignore' });
  p.on('error', () => done()); p.on('close', () => done());
}
// Codex 계정 여러 개 저장·전환 (Claude 계정과 같은 방식): auth.json을 계정별로 보관해 두고 바꿔 끼운다
const CODEX_AUTH = path.join(CODEX_HOME, 'auth.json');
const CX_ACCT_DIR = path.join(DATA_DIR, 'codex-accounts');
function cxClaims(auth) {
  try { return JSON.parse(Buffer.from(String(auth.tokens.id_token).split('.')[1], 'base64url').toString()); } catch { return null; }
}
function cxAcctId(auth) {
  if (!auth) return '';
  if (auth.OPENAI_API_KEY && !auth.tokens) return 'apikey';
  const c = cxClaims(auth);
  if (!c) return '';
  const o = c['https://api.openai.com/auth'] || {};
  return crypto.createHash('sha1').update(`${o.chatgpt_user_id || c.sub || ''}:${o.chatgpt_account_id || auth.tokens?.account_id || ''}`).digest('hex').slice(0, 16);
}
function cxWriteSecret(f, data) {
  fs.writeFileSync(f + '.tmp', JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}
function saveCodexAccount() {
  try {
    const auth = JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8'));
    const id = cxAcctId(auth);
    if (!id) return null;
    fs.mkdirSync(CX_ACCT_DIR, { recursive: true, mode: 0o700 });
    const f = path.join(CX_ACCT_DIR, id + '.json');
    let old = {};
    try { old = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
    if (JSON.stringify(old.auth) !== JSON.stringify(auth)) cxWriteSecret(f, { ...old, auth, savedAt: Date.now(), addedAt: old.addedAt || Date.now() });
    return id;
  } catch { return null; }
}
function cxAcctFiles() {
  try { return fs.readdirSync(CX_ACCT_DIR).filter((n) => /^\w{1,40}\.json$/.test(n)); } catch { return []; }
}
function listCodexAccounts() {
  const active = saveCodexAccount();
  const out = [];
  for (const n of cxAcctFiles()) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(CX_ACCT_DIR, n), 'utf8'));
      const id = n.slice(0, -5), c = cxClaims(d.auth) || {}, o = c['https://api.openai.com/auth'] || {};
      out.push({ id, email: id === 'apikey' ? 'API key' : maskEmail(c.email), plan: o.chatgpt_plan_type || '', active: id === active, addedAt: d.addedAt || 0 });
    } catch {}
  }
  return out.sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));
}
function switchCodexAccount(id) {
  if (!/^\w{1,40}$/.test(id)) throw new Error('알 수 없는 계정');
  const f = path.join(CX_ACCT_DIR, id + '.json');
  if (!fs.existsSync(f)) throw new Error('저장된 계정이 아니에요');
  saveCodexAccount(); // 지금 계정의 최신 로그인 정보부터 보관
  cxWriteSecret(CODEX_AUTH, JSON.parse(fs.readFileSync(f, 'utf8')).auth);
}
// Codex 대화 기록 파일(rollout)들. 이름에 시각이 들어 있어 이름순 = 시간순
function codexRollouts(limit) {
  const root = path.join(CODEX_HOME, 'sessions'), out = [];
  const desc = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
  for (const y of desc(root)) for (const m of desc(path.join(root, y))) for (const dd of desc(path.join(root, y, m))) {
    for (const f of desc(path.join(root, y, m, dd))) {
      if (/^rollout-.*\.jsonl$/.test(f)) out.push(path.join(root, y, m, dd, f));
      if (out.length >= limit) return out;
    }
  }
  return out;
}
function lastTokenCount(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    try { const p = JSON.parse(lines[i]).payload; if (p && p.type === 'token_count') return p; } catch {}
  }
  return null;
}
// 계정별 사용량(D: 5시간 한도, W: 주간 한도): Codex가 대화마다 기록하는 한도 정보 중 가장 최근 것. 마지막으로 Codex를 쓴 때 기준이다
function codexAccountsUsage() {
  const latest = {}; // chatgpt_user_id → rate_limits
  for (const f of codexRollouts(20)) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      const uid = JSON.parse(text.slice(0, text.indexOf('\n'))).payload?.creator_user_id;
      if (!uid || latest[uid]) continue;
      const rl = lastTokenCount(text)?.rate_limits;
      if (rl) latest[uid] = rl;
    } catch {}
  }
  const pick = (x) => {
    if (!x || typeof x.used_percent !== 'number') return null;
    const at = Number(x.resets_at) * 1000;
    if (!at || at < Date.now()) return { pct: 0, resetsAt: '', idle: true }; // 초기화가 지났으면 새 창은 아직 시작 전
    return { pct: Math.round(x.used_percent), resetsAt: new Date(at).toISOString() };
  };
  const out = {};
  for (const n of cxAcctFiles()) {
    try {
      const f = path.join(CX_ACCT_DIR, n), d = JSON.parse(fs.readFileSync(f, 'utf8'));
      const uid = (cxClaims(d.auth) || {})['https://api.openai.com/auth']?.chatgpt_user_id;
      const rl = uid && latest[uid];
      if (rl) { d.usage = { d: rl.primary || null, w: rl.secondary || null }; cxWriteSecret(f, d); }
      if (d.usage) out[n.slice(0, -5)] = { d: pick(d.usage.d), w: pick(d.usage.w) };
    } catch {}
  }
  return out;
}
// Codex 자체 설정(config.toml)에서 기본 모델·생각 깊이를 읽는다. 없으면 모델 목록의 첫 모델과 그 모델의 기본 깊이
function codexDefaults() {
  let model = '', effort = '';
  try {
    const top = fs.readFileSync(path.join(CODEX_HOME, 'config.toml'), 'utf8').split(/^\s*\[/m)[0];
    model = (/^\s*model\s*=\s*"([^"]+)"/m.exec(top) || [])[1] || '';
    effort = (/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(top) || [])[1] || '';
  } catch {}
  const list = codexModels();
  const m = list.find((x) => x.id === model) || (!model && list[0]) || null;
  return { model: model || (m ? m.id : ''), name: m ? m.name : model, effort: effort || (m ? m.defEffort : ''), fromConfig: { model: !!model, effort: !!effort } };
}
// 이 방의 Codex 대화 길이: 그 대화 기록의 마지막 한도 정보에서 읽는다
function codexContext(threadId) {
  if (!threadId || !/^[\w-]{8,80}$/.test(threadId)) return null;
  const f = codexRollouts(400).find((x) => x.endsWith(`-${threadId}.jsonl`));
  if (!f) return null;
  try {
    const info = lastTokenCount(fs.readFileSync(f, 'utf8'))?.info;
    return info?.last_token_usage ? { tokens: info.last_token_usage.input_tokens || 0, window: info.model_context_window || 0 } : null;
  } catch { return null; }
}
const CX_COMPACT = { '100k': 100000, '150k': 150000, '200k': 200000, '400k': 400000 };

function cliLoginState() {
  const sc = cliLogin.screen;
  const all = sc ? sc.text() : '';
  const text = all.slice(-4000);
  const prev = cliLogin.stage || 'STARTING';
  let stage = prev;
  if (!sc) stage = 'STARTING';
  else if (/Login successful/i.test(text)) stage = 'SUCCESS';
  else if (/Paste code here/i.test(text)) stage = 'CODE';
  else if (/Yes, I trust this folder|Quick safety check/i.test(text) && prev !== 'METHOD') stage = 'TRUST';
  else if (text.includes('oauth/authorize')) stage = 'BROWSER';
  else if (/login method/i.test(text)) stage = 'METHOD';
  else if (/text style/i.test(text) || /Dark mode/i.test(text)) stage = 'THEME';
  else if (!cliLogin.auth && claudeLoggedIn() && (prev === 'STARTING' || prev === 'TRUST') && text.trim()) stage = 'READY';
  if (stage !== 'SUCCESS' && sc && !cliLogin.child && credChangedSince(cliLogin.startedAt)) stage = 'SUCCESS';
  cliLogin.stage = stage;
  // 다른 계정으로 로그인(다시 로그인·계정 추가)이면 READY에서 /login 을 대신 입력한다
  let url = '';
  if (stage === 'BROWSER' || stage === 'CODE') {
    const st = all.lastIndexOf('https://claude.');
    if (st >= 0) {
      let end = all.indexOf('Paste code', st);
      if (end < 0) end = all.indexOf('\n\n', st);
      if (end < 0) end = all.length;
      const m = all.slice(st, end).replace(/\s/g, '').match(/^https:\/\/[\w\-._~:/?#\[\]@!$&'()*+,;=%]+/);
      if (m) url = m[0];
    }
  }
  if (stage === 'SUCCESS') saveCurrentAccount();
  if (stage === 'SUCCESS' && cliLogin.child && claudeLoggedIn()) setTimeout(cliLoginStop, 1500);
  const view = all.split('\n').filter((l, i, a) => l.trim() || i > a.length - 3).slice(-30).join('\n');
  return { stage: sc ? stage : 'STARTING', url, screen: view, running: !!cliLogin.child, loggedIn: claudeLoggedIn(), flow: cliLogin.auth ? 'short' : 'full' };
}
function childEnv() {
  const env = { ...process.env };
  if (env.LD_PRELOAD && /termux/.test(env.LD_PRELOAD)) delete env.LD_PRELOAD;
  // 로그인 비밀번호는 Claude와 그가 실행하는 명령에게 넘기지 않는다. 넘기면 env·printenv 한 번으로 화면과 대화 기록에 비밀번호가 남는다
  delete env.APP_PASSWORD;
  return env;
}

// ---------- 👥 한 번만 묻기 (읽기 전용): 그룹 채팅의 의견·인계 노트 요약 등 ----------
// 그룹 채팅 규칙: ① 참여자끼리 알아서 대화하지 않는다 (사용자가 말할 때마다 각자 한 번씩) ② 방장 말고는 의견만 낸다
// ③ 한 번에 한 명씩 차례로 (폰이 버티도록). 참여자는 방의 최근 대화를 글로 받아서 맥락을 안다
const GROUP_HISTORY = 14; // 크루에게 알려 주는 방의 최근 말 수
const GROUP_READONLY = ['--permission-mode', 'default', '--allowedTools', 'Read Grep Glob',
  '--disallowedTools', 'Edit Write MultiEdit NotebookEdit Bash WebFetch WebSearch'];
// 일을 맡은 참여자: 자기 작업 폴더에서 파일 읽기·고치기만 (명령 실행·인터넷은 방장 몫)
const GROUP_WRITE = ['--permission-mode', 'acceptEdits', '--allowedTools', 'Read Grep Glob Edit Write MultiEdit',
  '--disallowedTools', 'NotebookEdit Bash WebFetch WebSearch'];
function askOnce({ cwd, prompt, system, model, effort, runId, noTools, addDirs, write }) {
  return new Promise((resolve) => {
    // noTools: 가져온 자료를 요약할 때처럼 읽기도 필요 없는 호출. 도구를 모두 끈다(--tools "")
    const args = ['-p', '--output-format', 'json', ...(noTools ? ['--tools', ''] : write ? GROUP_WRITE : GROUP_READONLY)];
    for (const d of addDirs || []) args.push('--add-dir', d); // 읽기만 하는 폴더 (참여자의 크루 폴더)
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (system) args.push('--append-system-prompt', system);
    let child;
    try { child = spawn(CLAUDE_BIN, args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return resolve({ error: 'claude 실행 실패: ' + e.message }); }
    running.set(runId, child); // 중지 버튼이 지금 돌고 있는 크루를 끊는다
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), (write ? 15 : 5) * 60 * 1000);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { err = (err + c.toString('utf8')).slice(-3000); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: `claude 실행 실패 (${e.code || e.message})` }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (child.stoppedByUser) return resolve({ stopped: true });
      let j = null;
      try { j = JSON.parse(out); } catch { /* 아래에서 오류로 처리 */ }
      if (j && !j.is_error && typeof j.result === 'string') {
        return resolve({ text: j.result.trim(), cost: j.total_cost_usd || 0, usage: j.usage || {}, ms: j.duration_ms || 0 });
      }
      resolve({ error: (j && j.result) || (signal ? `강제로 끝났어요 (${signal})` : `claude 종료 코드 ${code}\n${err.trim().slice(-500)}`) });
    });
  });
}
// 감자알이 혼자 쓰는 요약(인계 노트 등): Claude가 연결돼 있으면 Claude, 아니면 연결된 Codex로 (읽기만)
function askSummary(o) {
  if (claudeAvailable()) return askOnce(o);
  if (codexReady()) return askCodexOnce({ cwd: o.cwd, prompt: o.prompt, system: o.system, runId: o.runId, model: settings.cxModel || '', effort: settings.cxEffort || '' });
  return Promise.resolve({ error: '요약할 AI가 없어요' });
}
// ---------- 👑 방장이 있는 그룹 채팅 ----------
// conv.members = [{ id:'#1', crew, brain, model?, effort?, nick, since? }], conv.leader = 방장 id.
// 방장은 이 방의 원래 주인 자리다: conv.crew·conv.agent는 늘 방장을 그대로 비춘다(syncLeader). 그래서 일하는 길(handleChat)은 혼자 방과 같다.
// 방장만 파일을 고치고 명령을 실행한다. 나머지 참여자는 읽기만 하며 의견을 낸다.
// 부르는 법: @방장만 → 방장이 일한다 / @다른 참여자 → 그 참여자만 의견 / 아무도 안 부르면 → 방장 말고 모두 의견을 낸 뒤 방장이 정리(읽기만)
const MEMBER_AGENT_KEYS = ['brain', 'model', 'effort', 'nick', 'since'];
function agentPart(m) {
  const a = {};
  for (const k of MEMBER_AGENT_KEYS) if (m && m[k] !== undefined && m[k] !== '') a[k] = m[k];
  return a;
}
const isGroup = (conv) => !!conv && Array.isArray(conv.members) && conv.members.length > 1;
function leaderOf(conv) {
  if (!isGroup(conv)) return null;
  return conv.members.find((m) => m.id === conv.leader) || conv.members[0];
}
// 같은 방에서 대화명은 겹치지 않게 (@로 부르므로). 겹치면 뒤에 2, 3…을 붙인다
function uniqueNick(conv, want, selfId) {
  const base = cleanNick(want).slice(0, 26) || 'crew';
  const taken = (n) => (conv.members || []).some((m) => m.id !== selfId && String(m.nick || '').toLowerCase() === n.toLowerCase());
  let n = base, i = 2;
  while (taken(n)) n = `${base}${i++}`;
  return n;
}
// 초대할 때 대화명을 따로 안 정하면 두 글자 이름을 무작위로 준다 (크루 이름은 둘째 줄에 따로 보이니까). 방 안에서 겹치지 않는 것 중에서 고른다
const RANDOM_NICKS = ['하늘', '바다', '구름', '별빛', '햇살', '노을', '이슬', '바람', '새벽', '단비', '보리', '콩이', '두부', '호두', '밤톨', '모래', '솔잎', '들꽃', '나무', '여름', '가을', '겨울', '봄비', '달빛', '은하', '파도', '소라', '포도', '머루', '다래', '자두', '앵두', '하람', '가람', '누리', '한별', '다솜', '라온', '아라', '미르'];
function randomNick(conv) {
  const taken = new Set((conv.members || []).map((m) => String(m.nick || '').toLowerCase()));
  const free = RANDOM_NICKS.filter((n) => !taken.has(n));
  const pool = free.length ? free : RANDOM_NICKS;
  return pool[crypto.randomInt(pool.length)];
}
// 참여자마다 고유 색 번호(0~7, 화면의 색 목록 순서). 말풍선 테두리와 @ 대화명 버튼에 같은 색을 쓴다.
// 초대하거나 채팅을 시작할 때 그 방에서 아직 안 쓴 색 중에서 무작위로 준다. 8명이 넘으면 겹칠 수 있다
const MEMBER_COLORS = 8;
function pickColor(conv) {
  const used = new Set((conv.members || []).map((m) => m.color).filter(Number.isInteger));
  const free = [...Array(MEMBER_COLORS).keys()].filter((c) => !used.has(c));
  const pool = free.length ? free : [...Array(MEMBER_COLORS).keys()];
  return pool[crypto.randomInt(pool.length)];
}
// 색이 없던 예전 참여자는 순서대로 빈 색을 준다 (무작위가 아니라서 저장 전에 여러 번 불려도 같은 색이 나온다)
function fillColors(conv) {
  const used = new Set((conv.members || []).map((m) => m.color).filter(Number.isInteger));
  for (const m of conv.members || []) {
    if (Number.isInteger(m.color)) continue;
    let c = 0;
    while (used.has(c) && c < MEMBER_COLORS) c++;
    m.color = c < MEMBER_COLORS ? c : used.size % MEMBER_COLORS;
    used.add(m.color);
  }
}
// 방장 → 방의 크루·두뇌, 참여자 → 크루 목록(크루 삭제 확인·이름 바꾸기·개수 세기에 쓴다)
function syncLeader(conv) {
  const l = leaderOf(conv);
  if (!l) return;
  conv.leader = l.id;
  conv.agent = agentPart(l);
  conv.crew = l.crew;
  conv.participants = [...new Set(conv.members.map((m) => m.crew))];
}
// 그룹이 아니게 되면(한 명 남음) 그 사람이 다시 혼자 방의 주인이 된다
function ungroup(conv) {
  const m = (conv.members || [])[0];
  if (m) { conv.agent = agentPart(m); conv.crew = m.crew; conv.participants = [m.crew]; } else conv.participants = (conv.participants || []).slice(0, 1);
  delete conv.members; delete conv.leader; delete conv.memberSeq;
}
// 혼자 방(또는 예전 그룹 방)을 참여자 목록 모양으로. 첫 크루가 방장이 된다
function ensureMembers(conv, rid, names = {}) {
  if (Array.isArray(conv.members) && conv.members.length) return;
  const crews = (Array.isArray(conv.participants) && conv.participants.length ? conv.participants : [crewOf(rid)])
    .filter((c) => typeof c === 'string' && c && !c.includes('@'));
  conv.members = [];
  crews.forEach((c, i) => {
    const base = i === 0 && agentOk(conv.agent) ? agentPart(conv.agent) : (i === 0 ? legacyAgent(c) : { brain: 'claude' });
    const m = { id: `#${i + 1}`, crew: c, ...base };
    m.nick = uniqueNick(conv, m.nick || randomNick(conv), m.id); // 대화명이 없던 참여자도 두 글자 이름으로
    m.color = pickColor(conv);
    conv.members.push(m);
  });
  conv.leader = conv.members.length ? conv.members[0].id : undefined;
  conv.memberSeq = conv.members.length;
}
// 방장이 일할 방 폴더. 폴더가 없던 방은 새로 주고, 이어가던 기억은 폴더에 묶여 있어서 새로 시작한다(최근 대화를 붙여 준다)
function ensureRoomDir(conv, rid) {
  if (conv.dir || !rid.startsWith('@')) return;
  conv.dir = `chat-${rid.slice(1)}`;
  if (conv.sessionId || conv.codexThread) conv.recap = 'folder';
  delete conv.sessionId; delete conv.codexThread;
  try { fs.mkdirSync(path.join(ROOMS_DIR, conv.dir), { recursive: true }); } catch (e) { console.error('방 폴더 만들기 실패:', e.message); }
}
// 화면에 보여 줄 참여자 목록
function publicGroup(conv) {
  if (!isGroup(conv)) return null;
  fillColors(conv);
  return conv.members.map((m) => ({ id: m.id, crew: m.crew, brain: m.brain, model: m.model || '', effort: m.effort || '', nick: m.nick || m.crew, leader: m.id === conv.leader, locked: !!m.since, color: m.color }));
}
// 글에서 @대화명으로 부른 참여자 (긴 대화명부터 찾아서 "감자"가 "감자2"를 가로채지 않게. 뒤에 조사가 붙어도 된다)
function mentionedMembers(conv, text) {
  let rest = String(text || '');
  const hit = new Set();
  for (const m of [...conv.members].sort((a, b) => String(b.nick || '').length - String(a.nick || '').length)) {
    if (!m.nick) continue;
    const re = new RegExp('@' + m.nick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    if (re.test(rest)) { hit.add(m.id); rest = rest.replace(re, ' '); }
  }
  return conv.members.filter((m) => hit.has(m.id));
}
// 메시지를 쓴 사람의 이름 (그룹이 끝난 뒤에도 보이도록 byName을 같이 남긴다)
function speakerName(conv, m, fallback) {
  if (m.byName) return m.byName;
  const mem = (conv.members || []).find((x) => x.id === m.by);
  if (mem) return mem.nick || mem.crew;
  return m.by || fallback || '크루';
}
function groupLeaderPrompt(conv) {
  const l = leaderOf(conv);
  if (!l) return '';
  const others = conv.members.filter((m) => m.id !== l.id).map((m) => `${m.nick} (${m.crew}, ${m.brain === 'codex' ? 'Codex' : 'Claude'})`).join(', ');
  const wt = kitInstalled('git') && !!conv.dir;
  return `[그룹 채팅] 이 방에는 여러 참여자가 있고, 당신은 방장 '${l.nick}'이에요. 방 폴더(지금 폴더)를 고치고 명령을 실행하는 건 방장인 당신만 해요. ` +
    `다른 참여자(${others})는 평소에는 의견만 내요. 사용자가 다른 참여자의 의견을 참고하라고 하면 대화 맥락에 있는 그 의견을 반영해요.\n` +
    `다른 참여자에게 조사·검토·의견·초안${wt ? '·파일 작업' : ''}을 맡기려면 답에 "@대화명"을 쓰고 무엇을 해 달라는지 적어요. 답이 끝나면 감자알이 그 참여자에게 전하고, 참여자의 답을 받아 당신에게 다시 넘겨 줘요. ` +
    `참여자끼리도 @로 서로 부를 수 있고, 참여자가 @${l.nick}으로 당신을 부르면 당신에게 넘어와요. ` +
    (wt
      ? `@로 일을 맡은 참여자는 자기 작업 폴더(${CREW_WT_DIR}/m번호, git 브랜치 crew/m번호)에서 파일을 직접 고치고, 감자알이 그 브랜치에 커밋해 둬요. ` +
        '방 폴더는 git 저장소예요. 참여자에게 맡기기 직전에 감자알이 당신 작업을 자동으로 커밋해요. 참여자가 고친 브랜치는 검토한 뒤 방 폴더에서 git merge로 합치고, 충돌은 당신이 해결해요. ' +
        `${CREW_WT_DIR} 폴더 안은 직접 고치지 마세요. `
      : '참여자는 파일을 읽기만 하니 실제 수정은 당신이 해요. ') +
    `이렇게 전하는 건 한 번에 ${MAX_RELAY}번까지예요. 다 차면 감자알이 당신에게 중간 점검을 맡기고, 남은 일이 있으면 다시 ${MAX_RELAY}번을 더 쓸 수 있어요 (사용자 메시지 한 번에 모두 ${MAX_RELAY * MAX_ROUNDS}번까지). ` +
    '일이 끝났으면 더 부르지 말고 사용자에게 보고해요. ' +
    '사용자에게 결과를 보고할 때나 참여자를 다시 부를 게 아닐 때는 "@"를 붙이지 말고 대화명만 써요 (@를 붙이면 그 참여자를 다시 불러요).';
}
// @ 부르기 전달: 누구든(방장·참여자) 답에 @대화명을 쓰면 감자알이 그 참여자에게 전한다
const MAX_RELAY = 10; // 사용자 메시지 한 번에 전하는 횟수 (참여자가 답한 차례 + 방장에게 넘긴 차례를 모두 센다)
const MAX_ROUNDS = 3; // 한도(MAX_RELAY)가 차면 방장이 중간 점검하고 다시 MAX_RELAY번을 더 쓴다. 처음 것을 포함해 이만큼까지 (그 뒤에는 사용자가 "이어서 하기"로)
const RELAY_STOP = `⚠️ 서로 부르기가 ${MAX_RELAY * MAX_ROUNDS}번을 넘어서 멈췄어요. 아래 "이어서 하기"를 누르면 방장이 이어서 해요.`;
const RELAY_NEXT = (round) => `🔁 서로 부르기 ${MAX_RELAY}번이 차서 방장이 중간 점검하고 이어가요 (${round}/${MAX_ROUNDS})`;
const relayStopNotice = (project, conv) => addNotice(project, RELAY_STOP, { relayStop: true, leader: (leaderOf(conv) || {}).nick || '' });
// text에서 @로 부른 참여자 (말한 사람 자신과 크루가 사라진 참여자는 뺀다)
function calledMembers(conv, text, selfId) {
  return mentionedMembers(conv, text).filter((m) => m.id !== selfId && m.crew && listProjects().includes(m.crew));
}
// ---------- 🌿 참여자 작업 폴더 (git worktree) ----------
// @로 일을 맡은 참여자는 방 폴더 저장소의 자기 브랜치(crew/m번호)를 받아 자기 작업 폴더(.crew/m번호)에서 파일을 고친다.
// 끝나면 감자알이 그 브랜치에 커밋해 두고, 방장이 검토해서 방 폴더에 합친다(git merge). git 도구가 없거나 방 폴더가 없는 옛 방은 예전처럼 읽기만 한다
const CREW_WT_DIR = '.crew';
const GIT_ID = ['-c', 'user.name=gamja', '-c', 'user.email=gamja@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.quotepath=false'];
function gitRun(cwd, args) {
  return new Promise((resolve) => {
    require('child_process').execFile('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, out, errOut) => resolve({ ok: !err, out: String(out || '').trim(), err: String(errOut || (err && err.message) || '').trim() }));
  });
}
const memberBranch = (m) => `crew/m${String(m.id).replace(/\D/g, '') || '0'}`;
async function commitWorktree(wt, m, msg) {
  await gitRun(wt, ['add', '-A']);
  if ((await gitRun(wt, ['diff', '--cached', '--quiet'])).ok) return false;
  return (await gitRun(wt, ['commit', '-q', '-m', `${m.nick}: ${msg}`])).ok;
}
// 참여자의 작업 폴더를 준비한다. 실패하면 null (그 차례는 읽기만)
async function memberWorktree(roomDir, m) {
  if (!kitInstalled('git')) return null;
  try {
    if (!fs.existsSync(path.join(roomDir, '.git')) && !(await gitRun(roomDir, ['init', '-q'])).ok) return null;
    if (fs.existsSync(path.join(roomDir, '.git', 'MERGE_HEAD'))) return null; // 방장이 합치다 충돌을 푸는 중이면 건드리지 않는다
    const gi = path.join(roomDir, '.gitignore');
    let cur = '';
    try { cur = fs.readFileSync(gi, 'utf8'); } catch { /* 처음 */ }
    const need = [`/${CREW_WT_DIR}/`, `/${UPLOAD_DIR}/`, 'node_modules/'].filter((l) => !cur.split('\n').includes(l));
    if (need.length) fs.appendFileSync(gi, (cur && !cur.endsWith('\n') ? '\n' : '') + need.join('\n') + '\n');
    // 방장이 지금까지 한 일을 저장(커밋)해 두고 그 위에서 시작한다
    await gitRun(roomDir, ['add', '-A']);
    const hasHead = (await gitRun(roomDir, ['rev-parse', '-q', '--verify', 'HEAD'])).ok;
    if ((!hasHead || !(await gitRun(roomDir, ['diff', '--cached', '--quiet'])).ok) &&
      !(await gitRun(roomDir, ['commit', '-q', '--allow-empty', '-m', '방장 작업 자동 저장 (참여자에게 맡기기 전)'])).ok) return null;
    const head = (await gitRun(roomDir, ['rev-parse', 'HEAD'])).out;
    const branch = memberBranch(m);
    const wt = path.join(roomDir, CREW_WT_DIR, branch.slice(5));
    if (!fs.existsSync(path.join(wt, '.git'))) {
      await gitRun(roomDir, ['worktree', 'prune']);
      const exists = (await gitRun(roomDir, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`])).ok;
      if (!(await gitRun(roomDir, exists ? ['worktree', 'add', '-q', wt, branch] : ['worktree', 'add', '-q', '-b', branch, wt, head])).ok) return null;
    }
    // 지난번에 남은 수정은 저장하고, 방 폴더의 새 내용을 받아 온다 (합친 브랜치는 그대로 따라가고, 아직 안 합친 작업은 살린다. 충돌하면 그만둔다)
    await commitWorktree(wt, m, '지난 작업 저장');
    if (!(await gitRun(wt, ['merge', '-q', '--no-edit', head])).ok) await gitRun(wt, ['merge', '--abort']);
    return { wt, branch, base: (await gitRun(wt, ['rev-parse', 'HEAD'])).out };
  } catch (e) { console.error('참여자 작업 폴더 준비 실패:', e.message); return null; }
}
// 참여자의 차례가 끝난 뒤: 고친 것을 커밋하고, 이번에 바뀐 파일 목록을 돌려준다
async function finishWorktree(w, m, answer) {
  const first = String(answer || '').split('\n').map((s) => s.replace(/[#*`>]/g, '').trim()).find(Boolean) || '작업';
  await commitWorktree(w.wt, m, first.slice(0, 70));
  const r = await gitRun(w.wt, ['diff', '--name-only', w.base, 'HEAD']);
  return r.ok ? r.out.split('\n').filter(Boolean) : [];
}

// Codex에게 한 번만 묻기 (읽기 전용 샌드박스. 기록을 이어가지 않는다). write: 참여자 작업 폴더 안에서만 고칠 수 있게
function askCodexOnce({ cwd, prompt, system, model, effort, runId, write }) {
  return new Promise((resolve) => {
    const a = ['exec', '--json', '--skip-git-repo-check', '-c', `sandbox_mode="${write ? 'workspace-write' : 'read-only'}"`];
    const mInfo = codexModels().find((x) => x.id === (model || codexDefaults().model));
    if (effort && mInfo && mInfo.efforts.length && !mInfo.efforts.includes(effort)) effort = '';
    if (model) a.push('-m', model);
    if (effort) a.push('-c', `model_reasoning_effort="${effort}"`);
    if (system) a.push('-c', `developer_instructions=${JSON.stringify(system)}`);
    a.push('-');
    const [cmd, args] = codexCmd(a);
    let child;
    try { child = spawn(cmd, args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return resolve({ error: 'Codex 실행 실패: ' + e.message }); }
    running.set(runId, child);
    const started = Date.now();
    let buf = '', err = '', cxErr = '';
    const texts = [];
    let usage = null;
    const timer = setTimeout(() => child.kill('SIGKILL'), (write ? 15 : 5) * 60 * 1000);
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && ev.item.text) texts.push(String(ev.item.text));
        else if (ev.type === 'turn.completed') usage = ev.usage || {};
        else if (ev.type === 'turn.failed') cxErr = String((ev.error && ev.error.message) || 'Codex 오류');
        else if (ev.type === 'error' && !/dangerously-bypass-hook-trust/.test(String(ev.message || ''))) cxErr = String(ev.message || '');
      }
    });
    child.stderr.on('data', (c) => { err = (err + c.toString('utf8')).slice(-3000); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: `Codex 실행 실패 (${e.code || e.message})` }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (child.stoppedByUser) return resolve({ stopped: true });
      if (texts.length && usage) {
        const u = usage;
        return resolve({ text: texts.join('\n\n').trim(), cost: 0, usage: { input_tokens: u.input_tokens || 0, output_tokens: (u.output_tokens || 0) + (u.reasoning_output_tokens || 0) }, ms: Date.now() - started });
      }
      resolve({ error: (cxErr || (signal ? `강제로 끝났어요 (${signal})` : `Codex 종료 코드 ${code}\n${err.trim().slice(-500)}`)).slice(0, 1500) });
    });
  });
}
// 참여자의 두뇌로 한 번 묻기 (읽기만). 참여자의 크루 지침을 함께 준다
function askMember(m, o) {
  const crewDir = m.crew && listProjects().includes(m.crew) ? path.join(CREWS_DIR, m.crew) : '';
  let guide = '';
  if (crewDir) { try { guide = fs.readFileSync(path.join(crewDir, 'CLAUDE.md'), 'utf8').slice(0, 12000); } catch { /* 지침 파일이 없는 크루 */ } }
  const system = [o.system, guide ? `[당신 크루(${m.crew})의 지침 — 그대로 따르되, 이 방에서는 ${o.write ? '당신 작업 폴더(지금 폴더) 안의 파일만 고쳐요' : '읽기만 해요'}]\n${guide}` : ''].filter(Boolean).join('\n\n');
  if (m.brain === 'codex') {
    if (!codexReady()) return Promise.resolve({ error: 'Codex가 연결되어 있지 않아요. 더보기 → AI → Codex에서 먼저 연결해 주세요.' });
    return askCodexOnce({ cwd: o.cwd, prompt: o.prompt, system, runId: o.runId, write: !!o.write, model: m.model || settings.cxModel || '', effort: m.effort || settings.cxEffort || '' });
  }
  if (!claudeAvailable()) return Promise.resolve({ error: CLAUDE_MISSING });
  return askOnce({ cwd: o.cwd, prompt: o.prompt, system, runId: o.runId, write: !!o.write, model: m.model || settings.model, effort: m.effort || settings.effort, addDirs: crewDir ? [crewDir] : [] });
}
// 의견 차례: hit(부른 참여자)가 있으면 그들만, 없으면 방장 말고 모두 → 방장이 정리
// relay: 방장이 답에서 @로 부른 참여자에게 전하는 차례 ({ hops: 지금까지 전한 횟수, depth }). 사용자 메시지를 새로 남기지 않고, 끝나면 답을 방장에게 넘긴다
// 어느 차례든 참여자가 답에 @대화명을 쓰면: 다른 참여자는 이어서 답하고, 방장을 부르면 끝난 뒤 방장에게 넘긴다 (방장이 일한다)
async function handleGroupChat(res, body, project, conv, hit, relay = null) {
  const text = String(body.message || '').trim();
  if (!text) return send(res, 400, { error: '메시지가 비어 있습니다' });
  if (projectRuns.has(project)) return send(res, 409, { error: '이 방에서 이미 응답이 진행 중이에요. 끝난 뒤에 보내 주세요.' });
  const leader = leaderOf(conv);
  const alive = (m) => !!m.crew && listProjects().includes(m.crew);
  const speakers = (hit.length ? hit : conv.members.filter((m) => m.id !== leader.id)).filter(alive);
  if (!speakers.length) return send(res, 400, { error: '이 방에 의견을 낼 수 있는 참여자가 없어요.' });
  const cwd = resolveProject(project);
  try { fs.mkdirSync(cwd, { recursive: true }); } catch {}
  const images = (Array.isArray(body.images) ? body.images : []).slice(0, MAX_IMAGES).filter((n) => isUploadName(n) && fs.existsSync(path.join(cwd, UPLOAD_DIR, n)));
  const files = (Array.isArray(body.files) ? body.files : []).slice(0, MAX_IMAGES).filter((n) => isFileUploadName(n) && fs.existsSync(path.join(cwd, UPLOAD_DIR, n)));
  const fallback = leader.nick || crewOf(project);
  const lines = conv.messages.filter((m) => (m.role === 'user' || m.role === 'bot') && m.text).slice(-GROUP_HISTORY)
    .map((m) => `${m.role === 'user' ? '사용자' : speakerName(conv, m, fallback)}: ${String(m.text).slice(0, 1200)}`); // by가 없는 말은 방장(방의 원래 주인)이 한 말
  if (relay && lines.length) lines[lines.length - 1] = `${leader.nick}: ${text.slice(0, 6000)}`; // 방장이 맡긴 말은 잘리지 않게 길게
  if (!relay) { // 방장이 부른 차례는 방장의 말이 이미 기록(lines)의 마지막에 있다
    conv.messages.push({ role: 'user', text, ts: Date.now(), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) });
    const att = [...images, ...files].map((n) => `${UPLOAD_DIR}/${n}`);
    lines.push(`사용자: ${text}${att.length ? `\n(첨부: ${att.join(', ')} — Read로 열어 볼 수 있어요)` : ''}`);
    saveConv(project);
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  let clientGone = false;
  res.on('close', () => { clientGone = true; });
  const runId = crypto.randomUUID();
  const live = { text: '', tools: [], status: '🤔 생각하는 중...', by: '' }; // by: 지금 말하는 참여자 (화면이 진행 중 말풍선에 그 이름을 붙인다)
  projectRuns.set(project, { runId, live, group: true, since: Date.now() });
  const emit = (event, data) => { if (!clientGone) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const heartbeat = setInterval(() => { if (!clientGone) res.write(': ping\n\n'); }, 15000);
  emit('start', { runId });
  const startedAt = Date.now();
  const base = settingsPrompt(body.lang === 'en' ? 'en' : '');
  const roster = conv.members.map((m) => `${m.nick}${m.id === leader.id ? '(방장)' : ''}`).join(', ');
  const header = `[그룹 채팅] 참여자: ${roster}\n\n지금까지의 대화:\n`;
  let stopped = false;
  let errorText = null;
  let lastBot = null;
  let answered = 0;
  const say = (bot) => {
    conv.messages.push(bot);
    saveConv(project);
    lastBot = bot;
    // 화면은 참여자마다 말풍선을 따로 만든다. 끝난 답은 기록에 들어갔으니 진행 중 글(live.text)은 비운다 (따라가는 화면에 두 번 보이지 않게)
    live.text = '';
    emit('delta', { text: bot.text, by: bot.by, turn: true });
  };
  const fail = (who, r) => { errorText = `${who}: ${r.error}`; conv.messages.push({ role: 'error', text: errorText, ts: Date.now() }); saveConv(project); emit('error', { message: errorText }); };
  const record = (r) => { if (r.usage) recordUsage((r.usage.input_tokens || 0) + (r.usage.cache_creation_input_tokens || 0) + (r.usage.cache_read_input_tokens || 0), r.usage.output_tokens || 0, r.cost || 0); };
  const lock = (m) => { if (!m.since) { m.since = Date.now(); if (m.id === leader.id) syncLeader(conv); } };
  const queue = [...speakers];
  const calledBy = new Map(relay ? speakers.map((m) => [m.id, leader.nick]) : []); // 참여자 id → 그를 @로 부른 사람
  let hops = relay ? relay.hops : 0;
  const round = relay ? (relay.round || 1) : 1; // 몇 번째 한도(MAX_RELAY) 묶음인지
  let leaderCalled = false, capHit = false;
  const roomDir = roomDirName(project) ? cwd : ''; // 참여자 작업 폴더는 방 전용 폴더가 있는 방에서만 (크루 폴더를 git 저장소로 만들지 않는다)
  const branches = []; // 이번에 참여자가 고쳐서 커밋한 브랜치
  const callRule = `다른 참여자나 방장에게 일을 맡기거나 물어보려면 답에 "@대화명"을 쓰면 감자알이 전해 줘요 (방장 '${leader.nick}'을 부르면 방장이 이어서 실제 작업을 해요). ` +
    '부를 게 아니면 "@" 없이 대화명만 써요.';
  for (let i = 0; i < queue.length; i++) {
    const m = queue[i];
    live.status = `💬 ${m.nick}이(가) 생각하는 중...`;
    live.by = m.id;
    emit('status', { text: live.status, by: m.id });
    const isLeader = m.id === leader.id;
    const caller = calledBy.get(m.id);
    // 일을 맡은 참여자는 자기 작업 폴더(git 브랜치)에서 파일을 고친다. 준비가 안 되면 읽기만
    let w = null;
    if (caller && roomDir) {
      live.status = `🌿 ${m.nick}의 작업 폴더를 준비하는 중...`;
      emit('status', { text: live.status, by: m.id });
      w = await memberWorktree(roomDir, m);
      live.status = `💬 ${m.nick}이(가) ${w ? '일하는' : '생각하는'} 중...`;
      emit('status', { text: live.status, by: m.id });
    }
    const system = [caller
      ? `당신은 이 그룹 채팅의 참여자 '${m.nick}'(${m.crew} 크루)예요. '${caller}'이(가) 대화에서 당신을 불러 일을 맡겼어요. ` +
        `당신 분야의 관점에서 맡은 일(조사·검토·의견·초안·파일 작업)을 해서 답해요. 핵심부터 쓰되 필요한 만큼 구체적으로 써요. ` +
        (w
          ? `지금 폴더는 당신만의 작업 폴더예요 (방 폴더의 복사본, git 브랜치 ${w.branch}). 맡은 일에 필요하면 이 폴더의 파일을 직접 만들고 고쳐요. ` +
            `${m.brain === 'codex' ? '명령은 이 폴더 안에서만 실행해요. ' : '명령 실행은 안 돼요(필요하면 방장에게 부탁해요). '}` +
            `커밋은 감자알이 대신 해 주니 하지 마세요. 방장 '${leader.nick}'이 검토해서 방 폴더에 합쳐요. 답에는 무엇을 왜 고쳤는지 짧게 적어요. `
          : `파일을 고치거나 명령을 실행하지 말고 읽기만 해요. 파일을 바꿔야 하면 어느 파일의 무엇을 어떻게 바꿀지 적어서 방장 '${leader.nick}'이 적용하게 해요. `) +
        '모르는 것은 지어내지 말고 모른다고 해요. ' + callRule
      : `당신은 이 그룹 채팅의 참여자 '${m.nick}'(${m.crew} 크루)예요. ${isLeader ? '당신은 방장이지만 지금은 의견만 묻고 있어요. ' : `실제 작업은 방장 '${leader.nick}'이 해요. `}` +
      '당신 분야의 관점에서 의견을 말하고, 6문장 이내로 핵심부터 짧게 답해요. 앞서 다른 참여자가 한 말은 되풀이하지 말고 보태거나 다른 점만 말해요. ' +
      '파일을 고치거나 명령을 실행하지 말고 읽기만 해요. 모르는 것은 지어내지 말고 모른다고 해요. ' + (isLeader ? '' : callRule), base].filter(Boolean).join('\n');
    const r = await askMember(m, { cwd: w ? w.wt : cwd, prompt: header + lines.join('\n'), system, runId, write: !!w });
    const changed = w ? await finishWorktree(w, m, r.text) : []; // 멈추거나 실패해도 고친 것은 브랜치에 남겨 둔다
    if (changed.length) branches.push({ nick: m.nick, branch: w.branch, n: changed.length });
    if (r.stopped) { stopped = true; break; }
    if (r.error) { fail(m.nick, r); continue; }
    if (changed.length) r.text += `\n\n📦 파일 ${changed.length}개를 고쳐서 브랜치 \`${w.branch}\`에 커밋했어요: ${changed.slice(0, 8).join(', ')}${changed.length > 8 ? ' …' : ''}`;
    record(r);
    lock(m);
    answered++;
    lines.push(`${m.nick}: ${r.text}`);
    say({ role: 'bot', text: r.text, ts: Date.now(), by: m.id, byName: m.nick, meta: `${(r.ms / 1000).toFixed(1)}초${m.brain === 'codex' ? ' · Codex' : ''}` });
    if (isLeader) continue; // 의견만 낸 방장의 @는 부르기로 치지 않는다
    for (const x of calledMembers(conv, r.text, m.id)) { // 이 참여자가 @로 부른 사람
      if (x.id === leader.id) { leaderCalled = true; continue; } // 방장은 모두 끝난 뒤에 넘긴다
      if (queue.slice(i + 1).some((q) => q.id === x.id)) continue; // 이미 차례를 기다리는 참여자
      if (hops >= MAX_RELAY) { capHit = true; continue; }
      hops++;
      queue.push(x);
      calledBy.set(x.id, m.nick);
    }
  }
  const handoff = !stopped && answered >= 1 && (relay || leaderCalled) && alive(leader) && !restarting;
  if (handoff && hops >= MAX_RELAY) capHit = true;
  // 한도가 찼어도 묶음이 남았으면 멈추지 않고 방장에게 중간 점검을 맡긴다 (방장이 정리하고 필요하면 다시 부른다)
  const checkpoint = capHit && !stopped && answered >= 1 && alive(leader) && !restarting && round < MAX_ROUNDS;
  const opinionOnly = !relay && !leaderCalled && !hit.length;
  const wrap = opinionOnly && alive(leader) && !checkpoint;
  if (!stopped && wrap && answered >= 1) { // 방장이 정리: 의견을 모아 다음 할 일을 제안한다 (읽기만. 실제 작업은 @방장으로 시킬 때)
    live.status = `📝 ${leader.nick}이(가) 정리하는 중...`;
    live.by = leader.id; live.summary = true;
    emit('status', { text: live.status, by: leader.id, summary: true });
    const system = [`당신은 이 그룹 채팅의 방장 '${leader.nick}'(${leader.crew} 크루)예요. 위 참여자들의 의견을 모아 정리해요. ` +
      '"공통 의견", "서로 다른 점", "제가 할 일" 세 부분으로 각 1~3줄 써요. 지금은 파일을 고치거나 명령을 실행하지 말고 읽기만 해요. ' +
      `실제 작업은 사용자가 @${leader.nick}으로 시키면 한다고 마지막에 한 줄 안내해요.`, base].filter(Boolean).join('\n');
    const r = await askMember(leader, { cwd, prompt: header + lines.join('\n') + '\n\n위 의견들을 정리해 주세요.', system, runId });
    if (r.stopped) stopped = true;
    else if (r.error) fail(leader.nick, r);
    else { record(r); lock(leader); say({ role: 'bot', text: r.text, ts: Date.now(), by: leader.id, byName: leader.nick, summary: true, meta: `${(r.ms / 1000).toFixed(1)}초${leader.brain === 'codex' ? ' · Codex' : ''}` }); }
  }
  clearInterval(heartbeat);
  running.delete(runId);
  if (stopped) { errorText = '⏹ 중지했습니다.'; conv.messages.push({ role: 'error', text: errorText, ts: Date.now() }); emit('error', { message: errorText }); }
  saveConv(project);
  projectRuns.delete(project);
  const passOn = handoff && !capHit;
  if (capHit && !checkpoint) relayStopNotice(project, conv);
  if (!passOn && !checkpoint) recordDone(project, lastBot || { text: '' }, stopped || !answered ? errorText : null, Date.now() - startedAt, {});
  emit('result', { isError: false, meta: '' });
  emit('done', {});
  if (!clientGone) res.end();
  // 방장이 부른 차례이거나 참여자가 @방장을 불렀으면: 답을 방장에게 넘긴다. 같은 틱에 바로 시작해서 화면이 "진행 중"을 놓치지 않게 한다
  // (방장이 쉬는 동안 오간 말은 handleChat이 leaderSeen 뒤의 말로 붙여 준다)
  const merge = branches.length ? ` 참여자가 고친 브랜치: ${branches.map((b) => `${b.branch}(${b.nick}, 파일 ${b.n}개)`).join(', ')}. ` +
      `git diff HEAD...브랜치 로 검토하고, 받아들일 것은 당신 작업을 먼저 커밋한 뒤 방 폴더에서 git merge 브랜치 로 합쳐요. 충돌은 당신이 해결해요.` : '';
  if (passOn) {
    const names = [...new Set(queue.map((m) => m.nick))].join(', ');
    const why = relay ? `당신이 부른 참여자(${names})의 답이 위에 있어요.` : `참여자가 당신을 @로 불렀어요. 위 대화를 보고`;
    handleChat(null, nullRes(), { project, lang: body.lang,
      message: `[감자알 안내: ${why}${merge} 이어서 일해요. 더 맡길 게 있으면 "@대화명"으로 부르고, 일이 끝났으면 사용자에게 무엇을 했는지 정리해서 보고해요. 이 안내는 언급하지 마세요.]` },
    { label: `📨 ${names}의 답을 방장 ${leader.nick}에게 전했어요`, depth: relay ? relay.depth : 0, relay: hops + 1, round });
  }
  if (checkpoint) {
    handleChat(null, nullRes(), { project, lang: body.lang,
      message: `[감자알 안내: 서로 부르기가 한 번에 쓸 수 있는 ${MAX_RELAY}번을 다 써서 멈췄어요. 위 대화를 보고 중간 점검해요. 지금까지 한 것과 남은 것을 짧게 정리하고, ` +
        `남은 일이 있으면 "@대화명"으로 다시 불러 이어가요 (다시 ${MAX_RELAY}번까지 쓸 수 있어요). 일이 끝났으면 더 부르지 말고 사용자에게 보고해요.` +
        (opinionOnly ? ' 사용자는 의견만 물었으니 파일을 고치지 말고 의견을 정리해요.' : '') +
        `${merge} 이 안내는 언급하지 마세요.]` },
    { label: RELAY_NEXT(round + 1), depth: relay ? relay.depth : 0, relay: 0, round: round + 1 });
  }
}

// opts (서버 내부 자동 실행 전용): label = 대화에 사용자 메시지 대신 보여 줄 알림, depth = 자동 실행 단계
function handleChat(req, res, body, opts = {}) {
  const depth = opts.depth || 0;
  const project = String(body.project || '');
  const cwd = resolveProject(project);
  if (!cwd) return send(res, 400, { error: '알 수 없는 프로젝트' });
  const inRoomDir = !!roomDirName(project);
  if (inRoomDir) { try { fs.mkdirSync(cwd, { recursive: true }); } catch {} } // 방 폴더가 지워졌어도 다시 만든다
  const gconv = loadConv(project);
  // 예전 그룹 방(참여자 목록만 있고 방장이 없는 방): 첫 크루를 방장으로 정하고 방 폴더를 준다
  if (!isGroup(gconv) && project.startsWith('@') && Array.isArray(gconv.participants) && gconv.participants.length > 1) {
    if (!GROUP_CHAT_ENABLED) return send(res, 403, { error: '그룹 채팅은 준비 중이에요.' });
    if (projectRuns.has(project)) return send(res, 409, { error: '이 방에서 이미 응답이 진행 중이에요. 끝난 뒤에 보내 주세요.' });
    ensureMembers(gconv, project, body.names && typeof body.names === 'object' ? body.names : {});
    if (isGroup(gconv)) { ensureRoomDir(gconv, project); gconv.leaderSeen = Date.now(); syncLeader(gconv); } else ungroup(gconv);
    saveConv(project);
    return handleChat(req, res, body, opts);
  }
  // 그룹 방: @방장만 불렀을 때만 방장이 일한다. 그 밖에는 의견 차례 (자동 실행·압축은 늘 방장의 기억으로)
  if (!opts.label && isGroup(gconv)) {
    if (!GROUP_CHAT_ENABLED) return send(res, 403, { error: '그룹 채팅은 준비 중이에요.' });
    const hit = mentionedMembers(gconv, body.message);
    const lead = leaderOf(gconv);
    if (!(hit.length === 1 && hit[0].id === lead.id)) return handleGroupChat(res, body, project, gconv, hit);
  }
  const images = (Array.isArray(body.images) ? body.images : []).slice(0, MAX_IMAGES)
    .filter((n) => isUploadName(n) && fs.existsSync(path.join(cwd, UPLOAD_DIR, n)));
  const files = (Array.isArray(body.files) ? body.files : []).slice(0, MAX_IMAGES)
    .filter((n) => isFileUploadName(n) && fs.existsSync(path.join(cwd, UPLOAD_DIR, n)));
  const text = String(body.message || '').trim();
  if (!text && !images.length && !files.length) return send(res, 400, { error: '메시지가 비어 있습니다' });
  // Claude에게는 첨부 이미지·파일 경로를 함께 알려 준다 (Read 도구로 열어 보거나 명령으로 처리)
  let message = text || (images.length ? '(이미지를 보냈어요)' : files.length ? '(파일을 보냈어요)' : '');
  if (images.length) message += `\n\n[첨부 이미지 ${images.length}장 — Read 도구로 열어서 확인해 주세요]\n` + images.map((n) => `- ${UPLOAD_DIR}/${n}`).join('\n');
  if (files.length) message += `\n\n[첨부 파일 ${files.length}개 — 사용자가 올린 파일이에요. 이름 앞의 숫자-기호는 감자가 붙인 것이고 원래 이름은 그 뒤예요. Read 도구로 열거나 명령으로 처리해 주세요]\n` + files.map((n) => `- ${UPLOAD_DIR}/${n}`).join('\n');
  if (files.some((n) => VIDEO_FILE_RE.test(n))) message += '\n[영상은 Read 도구로 볼 수 없어요. 영상 도구(ffmpeg)로 장면 몇 장을 사진으로 뽑아 Read로 보세요. 도구가 없으면 더보기 → 도구 상자에서 영상·소리 도구를 설치해 달라고 안내해 주세요]';
  // 🗣 음성 대화 모드: 답을 소리로 읽어 주므로 짧게 말하듯 답해 달라고 덧붙인다 (대화 기록에는 사용자가 한 말만 남음)
  if (body.voice === true && !opts.label) message += `\n\n${VOICE_HINT}`;
  // 같은 세션을 동시에 두 번 돌리면 기록이 갈라지므로 프로젝트당 하나만
  if (projectRuns.has(project)) return send(res, 409, { error: '이 프로젝트에서 이미 응답이 진행 중이에요. 끝난 뒤에 보내 주세요.' });
  // 허용 카드로 감자알이 대신 실행한 명령의 결과가 있으면 이번 메시지에 붙여 크루에게 전한다 (대화 기록에는 사용자가 쓴 글만 남는다)
  const pendingResults = permResults.get(project);
  if (pendingResults && pendingResults.length) { message = `${pendingResults.join('\n\n')}\n\n${message}`; permResults.delete(project); }

  const conv = loadConv(project);
  // 이 방 참여자의 두뇌(Claude/Codex). 아직 정하지 않은 방은 화면에서 고른 두뇌로 정하고, 첫 메시지부터는 바뀌지 않는다
  const agent = agentOk(conv.agent) ? { ...conv.agent } : (BRAINS.includes(body.brain) ? { brain: body.brain } : legacyAgent(crewOf(project)));
  const brain = agent.brain;
  if (opts.compact && brain === 'codex') return send(res, 400, { error: 'Codex 크루는 대화를 스스로 압축해요.' });
  const useCodex = brain === 'codex';
  if (useCodex && !codexReady()) return send(res, 400, { error: 'Codex가 연결되어 있지 않아요. 더보기 → AI → Codex에서 먼저 연결해 주세요.' });
  if (!useCodex && !claudeAvailable()) return send(res, 400, { error: CLAUDE_MISSING });
  if (!opts.label && !agent.since) agent.since = Date.now();
  if (!agent.nick) agent.nick = randomNick(conv); // 대화명이 없던 방도 두 글자 이름으로
  conv.agent = agent;
  const lm = leaderOf(conv); // 그룹 방의 방장 (방장 자리 = 이 방의 원래 주인 자리)
  if (lm) Object.assign(lm, agentPart(agent));
  if ((conv.brain || 'claude') !== brain) {
    if (conv.sessionId || conv.codexThread) conv.recap = 'brain';
    delete conv.sessionId; delete conv.codexThread;
    conv.brain = brain;
  }
  const sessionId = useCodex ? conv.codexThread : conv.sessionId;
  // 폴더를 옮기면서 Claude의 이어가기가 끊긴 방(recap 표시): 첫 메시지에 최근 대화를 붙여서 맥락을 잇는다 (대화 기록에는 사용자가 쓴 글만 남는다)
  let recapped = false;
  if (conv.recap) {
    const why = conv.recap === 'brain' ? '이 크루의 두뇌(AI)를 바꿔서' : conv.recap === 'leader' ? '이 방의 방장이 바뀌어서' : '폴더를 정리하면서';
    delete conv.recap;
    if (!sessionId) {
      const recent = conv.messages.filter((m) => (m.role === 'user' || m.role === 'bot') && m.text).slice(-10)
        .map((m) => `${m.role === 'user' ? '사용자' : speakerName(conv, m, '크루')}: ${m.text.replace(/\s+/g, ' ').slice(0, 400)}`);
      if (recent.length) { recapped = true; message = `[감자알 안내: ${why} 이전 대화의 기억이 새로 시작됐어요. 아래는 이 방의 최근 대화예요. 맥락으로만 참고하고 이 안내는 언급하지 마세요.]\n${recent.join('\n')}\n\n[새 메시지]\n${message}`; }
    }
  }
  // 그룹 방: 방장이 마지막으로 일한 뒤에 오간 말(다른 참여자의 의견 등)은 방장의 기억에 없으므로 붙여 준다
  if (!recapped && conv.leaderSeen && !opts.compact) {
    const unseen = conv.messages.filter((m) => (m.role === 'user' || m.role === 'bot') && m.text && (m.ts || 0) > conv.leaderSeen).slice(-GROUP_HISTORY)
      .map((m) => `${m.role === 'user' ? '사용자' : speakerName(conv, m, '참여자')}: ${String(m.text).replace(/\s+/g, ' ').slice(0, 1200)}`);
    if (unseen.length) message = `[감자알 안내: 당신이 일하지 않는 동안 이 방에서 오간 말이에요. 맥락으로 참고하고 이 안내는 언급하지 마세요.]\n${unseen.join('\n')}\n\n[새 메시지]\n${message}`;
  }
  // 새 채팅으로 이어가기로 만든 방의 첫 메시지: 인계 노트를 붙인다 (대화 기록에는 사용자가 쓴 글만 남는다)
  if (conv.handoff) {
    const note = String(conv.handoff);
    delete conv.handoff;
    if (!sessionId) message = `[감자알 안내: 이 방은 이전 채팅에서 이어 온 방이에요. 아래 인계 노트를 맥락으로만 참고하고 이 안내는 언급하지 마세요.]\n${note}\n\n[새 메시지]\n${message}`;
  }
  conv.messages.push(opts.label
    ? { role: 'notice', text: opts.label, ts: Date.now() }
    : { role: 'user', text, ts: Date.now(), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) });
  saveConv(project);
  // 서버가 직접 답변을 모아 저장 → 클라이언트 연결이 끊겨도 기록이 남는다
  const bot = { role: 'bot', text: '', ts: Date.now(), tools: [], ...(lm ? { by: lm.id, byName: lm.nick } : {}) };
  let lastCtx = 0; // 이번 실행에서 마지막으로 잰 대화 길이(토큰)
  let lastWasTool = false;
  let errorText = null;

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', 'acceptEdits'];
  if (sessionId) args.push('--resume', sessionId);
  // 방 폴더에서 일하는 크루는 자기 크루 폴더(지침·자료)도 함께 열어 둔다. 지침(CLAUDE.md)은 폴더 밖이라 자동으로 읽히지 않으므로 직접 읽어 넣는다
  let crewGuide = '';
  const crewDir = inRoomDir ? crewDirOf(project) : null;
  if (crewDir) {
    args.push('--add-dir', crewDir);
    try { crewGuide = fs.readFileSync(path.join(crewDir, 'CLAUDE.md'), 'utf8').slice(0, 20000); } catch { /* 지침 파일이 없는 크루 */ }
  }
  // 프로젝트 설정이 전체 설정보다 우선. 음성 대화도 글 채팅과 같은 모델·생각 깊이 설정을 따른다
  const model = (!useCodex && agent.model) || settings.model;
  if (model) args.push('--model', model);
  // 생각 깊이: 이 방 참여자의 설정 → 더보기 › AI › Claude 대화 설정 순
  const effort = (!useCodex && agent.effort) || settings.effort;
  if (effort) args.push('--effort', effort);
  const extraPrompt = [settingsPrompt(body.lang === 'en' ? 'en' : ''), toolsPrompt(), githubPrompt(project), PERM_PROMPT, crewOf(project) === '' ? (inRoomDir ? TALK_ROOM_PROMPT : TALK_PROMPT) : '', crewOf(project) !== '' && inRoomDir ? roomDirPrompt(crewDir, crewGuide) : '', groupLeaderPrompt(conv), conv && conv.maker ? MAKER_PROMPT : ''].filter(Boolean).join('\n');
  if (extraPrompt) args.push('--append-system-prompt', extraPrompt);
  // 자동 압축 시점: 기본은 Claude Code가 한계 가까이에서 압축. 더 일찍 압축하면 빠르고 가볍다
  if (settings.autocompact) args.push('--autocompact', settings.autocompact);
  // 도구 상자에서 설치한 도구는 gamja-make 한 가지 명령으로만 허용한다 (.env의 ALLOWED_TOOLS가 있으면 함께)
  const permRules = [`Bash(${MAKE_CMD}:*)`, ...permRulesFor(crewOf(project))];
  const allowed = [ALLOWED_TOOLS, ...permRules].filter(Boolean).join(' ');
  if (allowed) args.push('--allowedTools', allowed);
  // Claude 내장 예약 도구는 한 번 답하고 끝나는 감자 실행에서는 울리지 않는다. 감자 예약(schedule 명령)만 쓰게 막는다
  args.push('--disallowedTools', 'CronCreate CronDelete CronList ScheduleWakeup RemoteTrigger');
  // 명령어 위험 수준: 안전한 명령은 묻지 않고 실행, 위험한 명령은 조용히 차단, 나머지(주의)는 기존처럼 허용 카드로 물어본다
  args.push('--settings', PERM_HOOK_SETTINGS(crewOf(project) === 'gamja')); // 감자를 고치는 gamja 방은 모든 명령을 허용 (사용자 결정)

  // Codex 크루: 같은 지시문을 developer_instructions로 넣고, 이어서 말할 때는 resume. 프롬프트는 stdin('-')으로
  let spawnCmd = CLAUDE_BIN, spawnArgs = args;
  const who = useCodex ? 'Codex' : 'claude';
  if (useCodex) {
    const a = ['exec'];
    if (sessionId) a.push('resume');
    for (const n of images) a.push('-i', path.join(cwd, UPLOAD_DIR, n));
    a.push('--json', '--skip-git-repo-check', '-c', 'sandbox_mode="danger-full-access"', '--dangerously-bypass-hook-trust', '-c', CODEX_HOOK(crewOf(project) === 'gamja'));
    // 이 방 참여자의 설정 → 없으면 더보기 › AI › Codex 대화 설정 → 없으면 Codex 자체 기본값
    const cxModel = agent.model || settings.cxModel || '';
    let cxEffort = agent.effort || settings.cxEffort || '';
    const mInfo = codexModels().find((m) => m.id === (cxModel || codexDefaults().model));
    if (cxEffort && mInfo && mInfo.efforts.length && !mInfo.efforts.includes(cxEffort)) cxEffort = ''; // 그 모델이 못 하는 깊이는 빼고 모델 기본값으로
    if (cxModel) a.push('-m', cxModel);
    if (cxEffort) a.push('-c', `model_reasoning_effort="${cxEffort}"`);
    if (CX_COMPACT[settings.cxCompact]) a.push('-c', `model_auto_compact_token_limit=${CX_COMPACT[settings.cxCompact]}`);
    if (extraPrompt) a.push('-c', `developer_instructions=${JSON.stringify(extraPrompt)}`);
    if (sessionId) a.push(sessionId);
    a.push('-');
    [spawnCmd, spawnArgs] = codexCmd(a);
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let clientGone = false;
  res.on('close', () => { clientGone = true; });
  const runId = crypto.randomUUID();
  const live = { text: '', tools: bot.tools, status: '🤔 생각 중...' };
  const emit = (event, data) => {
    // 다른 기기가 GET /api/history로 진행 상황을 볼 수 있도록 live에도 반영
    if (event === 'delta') {
      if (lastWasTool && bot.text && !bot.text.endsWith('\n\n')) bot.text += '\n\n';
      lastWasTool = false;
      bot.text += data.text;
      live.text = bot.text;
      live.status = '✍️ 답변 작성 중...';
    } else if (event === 'tool') {
      lastWasTool = true;
      bot.tools.push(data.text);
      live.status = data.text;
    } else if (event === 'status') {
      live.status = data.text;
    } else if (event === 'error') {
      errorText = data.message;
    }
    if (clientGone) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  let child;
  try {
    child = spawn(spawnCmd, spawnArgs, { cwd, env: { ...childEnv(), ...appEnv(cwd), ...schedEnv(project), ...gitEnv(project), ...(useCodex ? { GAMJA_PERM_RULES: JSON.stringify(permRules) } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    emit('error', { message: `${who} 실행 실패: ` + e.message });
    conv.messages.push({ role: 'error', text: errorText, ts: Date.now() });
    saveConv(project);
    return res.end();
  }
  running.set(runId, child);
  projectRuns.set(project, { runId, live, since: Date.now() });
  const startedAt = Date.now();
  emit('start', { runId, cwd });
  // 프롬프트는 stdin으로 전달 ('-'로 시작하는 메시지도 안전)
  child.stdin.on('error', () => {});
  child.stdin.end(message);

  const heartbeat = setInterval(() => { if (!clientGone) res.write(': ping\n\n'); }, 15000);
  let buf = '';
  let stderr = '';
  let gotResult = false;
  let streamedText = false; // partial 메시지로 텍스트를 이미 보냈는지 (현재 블록)

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (useCodex) handleCodexEvent(ev); else handleEvent(ev);
    }
  });

  // Codex의 JSONL 이벤트 → 감자 화면의 delta·tool·result
  const cxSeen = new Set();
  let cxThread = sessionId || '';
  let cxErr = '';
  function handleCodexEvent(ev) {
    if (ev.type === 'thread.started' && ev.thread_id) {
      cxThread = String(ev.thread_id);
      if (conv.codexThread !== cxThread) { conv.codexThread = cxThread; saveConv(project); }
      emit('session', { sessionId: cxThread, model: 'codex' });
    } else if (ev.type === 'turn.started') {
      emit('status', { text: '🤔 생각 중...' });
    } else if (ev.type === 'item.started' || ev.type === 'item.completed') {
      const it = ev.item || {};
      const first = it.id ? !cxSeen.has(it.id) : true;
      if (it.id) cxSeen.add(it.id);
      if (it.type === 'agent_message') {
        if (ev.type === 'item.completed' && it.text) emit('delta', { text: (bot.text && !lastWasTool && !bot.text.endsWith('\n\n') ? '\n\n' : '') + it.text });
      } else if (it.type === 'command_execution') {
        if (first) emit('tool', { name: 'Bash', text: toolStatus('Bash', { command: codexShownCmd(it.command) }) });
        if (ev.type === 'item.completed') emit('status', { text: '🤔 생각 중...' });
      } else if (it.type === 'file_change') {
        if (ev.type === 'item.completed') for (const c of (it.changes || []).slice(0, 10)) emit('tool', { name: c.kind === 'add' ? 'Write' : 'Edit', text: toolStatus(c.kind === 'add' ? 'Write' : 'Edit', { file_path: c.path }) });
      } else if (it.type === 'reasoning') {
        emit('status', { text: '🤔 생각 중...' });
      } else if (it.type === 'web_search') {
        if (first) emit('tool', { name: 'WebSearch', text: toolStatus('WebSearch', { query: it.query }) });
      } else if (it.type === 'error') {
        if (!/dangerously-bypass-hook-trust/.test(String(it.message || ''))) cxErr = String(it.message || '').slice(0, 1500);
      }
    } else if (ev.type === 'turn.failed') {
      emit('error', { message: `Codex 오류: ${String((ev.error && ev.error.message) || cxErr || '알 수 없는 오류').slice(0, 1500)}` });
    } else if (ev.type === 'error') {
      cxErr = String(ev.message || '').slice(0, 1500);
    } else if (ev.type === 'turn.completed') {
      gotResult = true;
      // 훅이 "허용 카드로 물어볼 명령"과 "막은 명령"을 기록해 둔다
      const cards = deniedCards(takeHookLog('denied', cxThread).map((x) => ({ tool_name: 'Bash', tool_input: { command: x.cmd } })), cwd);
      if (cards.length) bot.denied = cards;
      const seen = new Set();
      const blocked = takeHookLog('blocked', cxThread).filter((x) => !seen.has(x.cmd) && seen.add(x.cmd)).slice(-3)
        .map((x) => ({ cmd: String(x.cmd).slice(0, 300), why: String(x.why || '').slice(0, 120) }));
      if (blocked.length) bot.blocked = blocked;
      const u = ev.usage || {};
      const input = u.input_tokens || 0; // 캐시로 읽은 양(cached_input_tokens)도 이 안에 들어 있다
      const output = (u.output_tokens || 0) + (u.reasoning_output_tokens || 0);
      const durationMs = Date.now() - startedAt;
      const tokTotal = input + output;
      const parts = [`${(durationMs / 1000).toFixed(1)}초`];
      if (tokTotal) parts.push(`토큰 ${tokTotal >= 10000 ? `${(tokTotal / 10000).toFixed(1)}만` : tokTotal >= 1000 ? `${(tokTotal / 1000).toFixed(1)}천` : tokTotal}`);
      parts.push('Codex');
      bot.meta = parts.join(' · ');
      const cu = conv.usage || {};
      conv.usage = { in: (cu.in || 0) + input, out: (cu.out || 0) + output, cost: cu.cost || 0 };
      recordUsage(input, output, 0);
      conv.context = 0; // Codex는 대화 길이를 스스로 관리한다 (감자의 압축 안내를 띄우지 않는다)
      const needKits = [...bot.text.matchAll(INSTALL_MARK)].map((m) => m[1]);
      if (needKits.length) {
        bot.text = bot.text.replace(INSTALL_MARK, '\n').trim();
        bot.install = [...new Set(needKits)].filter((id) => !kitInstalled(id)).map((id) => ({ id, name: TOOLKITS[id].name, size: TOOLKITS[id].size }));
        live.text = bot.text;
      }
      bot.cards = takeCards(project);
      emit('result', { sessionId: cxThread, isError: false, subtype: 'success', meta: bot.meta, durationMs, numTurns: 1, denials: [], denied: bot.denied, blocked: bot.blocked, install: bot.install, cards: bot.cards });
    }
  }
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); if (stderr.length > 8000) stderr = stderr.slice(-8000); });

  function handleEvent(ev) {
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          if (ev.model) lastModel = ev.model;
          if (ev.session_id && conv.sessionId !== ev.session_id) { conv.sessionId = ev.session_id; saveConv(project); }
          emit('session', { sessionId: ev.session_id, model: ev.model });
        }
        break;
      case 'stream_event': {
        const e = ev.event || {};
        if (ev.parent_tool_use_id) break; // 서브에이전트 내부 텍스트는 생략
        if (e.type === 'message_start') streamedText = false;
        if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
          streamedText = true;
          emit('delta', { text: e.delta.text });
        } else if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'tool_use') {
          emit('status', { text: toolStatus(e.content_block.name) });
        } else if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'thinking') {
          emit('status', { text: '🤔 생각 중...' });
        }
        break;
      }
      case 'assistant': {
        if (ev.parent_tool_use_id) break;
        // 마지막 모델 호출이 읽은 양 ≈ 지금 대화 길이 (압축이 필요한지 보여 주는 데 씀)
        const mu = ev.message && ev.message.usage;
        if (mu) lastCtx = (mu.input_tokens || 0) + (mu.cache_creation_input_tokens || 0) + (mu.cache_read_input_tokens || 0) + (mu.output_tokens || 0);
        for (const block of (ev.message && ev.message.content) || []) {
          if (block.type === 'tool_use') {
            emit('tool', { name: block.name, text: toolStatus(block.name, block.input) });
          } else if (block.type === 'text' && !streamedText && block.text) {
            // partial 메시지가 없는 환경 대비
            emit('delta', { text: block.text });
          }
        }
        break;
      }
      case 'user': {
        // 도구 결과 도착 → 다음 단계 생각 중
        if (!ev.parent_tool_use_id) emit('status', { text: '🤔 생각 중...' });
        break;
      }
      case 'result': {
        gotResult = true;
        // 막힌 Bash 명령은 허용 카드로 물어보고, 그 밖의 도구(웹 가져오기 등)는 예전처럼 글로만 알린다
        const cards = deniedCards(ev.permission_denials, cwd);
        if (cards.length) bot.denied = cards;
        // 위험해서 조용히 막힌 명령(훅이 기록해 둔 것)은 허용 버튼 없는 안내로만 보여 준다
        if (ev.session_id) {
          try {
            const bf = path.join(DATA_DIR, 'blocked', `${String(ev.session_id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)}.jsonl`);
            const seen = new Set();
            const list = fs.readFileSync(bf, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
              .filter((x) => x && x.cmd && !seen.has(x.cmd) && seen.add(x.cmd)).slice(-3).map((x) => ({ cmd: String(x.cmd).slice(0, 300), why: String(x.why || '').slice(0, 120) }));
            fs.unlinkSync(bf);
            if (list.length) bot.blocked = list;
          } catch { /* 막힌 명령이 없으면 파일도 없다 */ }
        }
        const denials = (ev.permission_denials || []).filter((d) => d.tool_name !== 'Bash')
          .map((d) => d.tool_name + (d.tool_input && d.tool_input.command ? `: ${d.tool_input.command}` : ''));
        if (ev.session_id) conv.sessionId = ev.session_id;
        const parts = [];
        if (ev.duration_ms) parts.push(`${(ev.duration_ms / 1000).toFixed(1)}초`);
        // 금액(달러) 대신 이번 답변에 쓴 토큰(입력+출력)을 보여 준다. 환산 금액은 기록만 한다
        const cost = typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : 0;
        const u = ev.usage || {};
        const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        const tokTotal = input + (u.output_tokens || 0);
        if (tokTotal) parts.push(`토큰 ${tokTotal >= 10000 ? `${(tokTotal / 10000).toFixed(1)}만` : tokTotal >= 1000 ? `${(tokTotal / 1000).toFixed(1)}천` : tokTotal}`);
        bot.meta = parts.join(' · ');
        // 사용량 누적: 이 대화 + 오늘 전체
        const cu = conv.usage || {};
        conv.usage = { in: (cu.in || 0) + input, out: (cu.out || 0) + (u.output_tokens || 0), cost: (cu.cost || 0) + cost };
        recordUsage(input, u.output_tokens || 0, cost);
        // 대화 길이: 압축했으면 0(다음 메시지 때 다시 잼), 아니면 마지막으로 잰 값
        if (opts.compact) conv.context = 0;
        else if (lastCtx) conv.context = lastCtx;
        // 크루가 "설치 안 된 도구가 필요해요"라고 표시했으면 글에서 표시를 빼고, 화면이 설치 버튼을 그릴 수 있게 남긴다
        const needKits = [...bot.text.matchAll(INSTALL_MARK)].map((m) => m[1]);
        if (needKits.length) {
          bot.text = bot.text.replace(INSTALL_MARK, '\n').trim();
          bot.install = [...new Set(needKits)].filter((id) => !kitInstalled(id)).map((id) => ({ id, name: TOOLKITS[id].name, size: TOOLKITS[id].size }));
          live.text = bot.text;
        }
        if (denials.length) {
          bot.text += `\n\n> ⚠️ 권한이 거부된 도구: ${[...new Set(denials)].map((x) => '`' + x + '`').join(', ')}`;
        }
        if (ev.is_error) errorText = ev.result || `오류 (${ev.subtype})`;
        bot.cards = takeCards(project);
        emit('result', {
          sessionId: ev.session_id,
          isError: !!ev.is_error,
          subtype: ev.subtype,
          meta: bot.meta,
          durationMs: ev.duration_ms,
          numTurns: ev.num_turns,
          denials,
          denied: bot.denied,
          blocked: bot.blocked,
          install: bot.install,
          cards: bot.cards,
          errorText: ev.is_error ? ev.result : undefined,
        });
        break;
      }
    }
  }

  let finished = false;
  child.on('error', (e) => {
    emit('error', { message: useCodex ? `Codex 실행 실패 (${e.code || e.message}). 더보기 › AI › Codex에서 설치를 확인해 주세요.` : `claude 실행 실패 (${e.code || e.message}). CLAUDE_BIN 경로를 확인하세요.` });
    if (!child.pid) finish(); // 실행 자체가 안 되면 close가 오지 않을 수 있음
  });
  child.on('close', (code, signal) => {
    if (!gotResult && !errorText) {
      if (child.stoppedByUser) emit('error', { message: '⏹ 중지했습니다.' });
      // 사용자가 멈춘 게 아닌데 신호로 끝났다면 폰이 강제로 끝낸 것이다 (메모리 부족 등). 중지한 것처럼 보이면 헷갈린다
      else if (signal) emit('error', { message: `⚠️ 폰이 작업을 강제로 끝냈어요 (${signal}). 폰의 메모리가 부족할 때 생겨요. 잠시 뒤 다시 보내 보고, 계속 그러면 ⋯ → 새 대화를 눌러 주세요.` });
      else if (code !== 0) emit('error', { message: `${who} 종료 코드 ${code}\n${(useCodex && cxErr ? cxErr + '\n' : '') + stderr.trim().slice(-1500)}` });
      else if (useCodex) emit('error', { message: `Codex가 답을 끝내지 못했어요.${cxErr ? '\n' + cxErr : ''}` });
      // 이어가던 Codex 기록을 못 찾으면 다음 메시지는 새 기억으로 시작한다
      if (useCodex && sessionId && /not found|no such|could not find|no rollout|unknown (session|thread)/i.test(stderr + cxErr)) { delete conv.codexThread; conv.recap = 'brain'; }
    }
    finish();
  });
  async function finish() {
    if (finished) return;
    finished = true;
    clearInterval(heartbeat);
    running.delete(runId);
    if (bot.text || bot.tools.length || bot.cards) { bot.ts = Date.now(); conv.messages.push(bot); } // 말풍선 시각 = 답변이 끝난 시각 (시작 시각이 아니라)
    if (conv.leaderSeen) conv.leaderSeen = Date.now(); // 여기까지는 방장의 기억에 있다
    if (errorText) conv.messages.push({ role: 'error', text: errorText, ts: Date.now(), ...(AUTH_ERR.test(errorText) ? { auth: true } : {}) });
    saveConv(project);
    projectRuns.delete(project);
    recordDone(project, bot, errorText, Date.now() - startedAt, opts);
    if (!opts.compact && !opts.label) githubSyncSoon(project, text); // GitHub에 연결했으면 이 크루의 바뀐 파일을 기록
    // Claude가 코드를 고치고 재시작을 요청했으면 여기서 검사 → 재시작 (결과는 알림으로 기록)
    let r = { status: 'none' };
    try { r = await restartIfRequested(project, emit, depth); } catch (e) { addNotice(project, `❌ 재시작 처리 중 오류: ${e.message}`); }
    // 그룹 방: 방장이 답에서 다른 참여자를 @로 불렀으면 감자알이 전해 준다 ('done' 전에 시작해서 화면이 이어서 따라온다)
    if (r.status === 'none' && !restarting && !opts.compact && !errorText && !(child && child.stoppedByUser) && bot.text && isGroup(conv) && !projectRuns.has(project)) {
      let hops = opts.relay || 0, round = opts.round || 1;
      const all = calledMembers(conv, bot.text, (leaderOf(conv) || {}).id);
      // 한도가 찬 뒤에도 방장이 다시 불렀으면 방장이 스스로 중간 점검한 것으로 보고 다음 묶음을 쓴다 (묶음이 남았을 때만)
      if (all.length && hops >= MAX_RELAY && round < MAX_ROUNDS) { hops = 0; round++; addNotice(project, RELAY_NEXT(round)); }
      const calls = all.slice(0, Math.max(0, MAX_RELAY - hops));
      if (all.length && !calls.length) relayStopNotice(project, conv);
      else if (calls.length) handleGroupChat(nullRes(), { message: bot.text, project, lang: body.lang }, project, conv, calls, { hops: hops + calls.length, depth, round })
        .catch((e) => { console.error('참여자 부르기 실패:', e); addNotice(project, `❌ 참여자에게 전하지 못했어요: ${e.message}`); });
    }
    emit('done', {});
    if (!clientGone) res.end();
    // 검사 실패 → Claude에게 오류를 넘겨 스스로 고치게 한다
    if (r.status === 'failed') setImmediate(() => runAuto(project, AUTO_MSG.checkFailed(r.error), depth + 1, '🤖 검사 오류를 Claude에게 전달했어요. 원인을 살피는 중...'));
  }
  // 주의: 클라이언트 연결이 끊겨도(폰 화면 잠금 등) 작업은 계속 진행되고, 답변은 서버 기록에 저장된다
}

// ---------- 🔔 완료 알림 ----------
// 답변이 끝날 때마다 기록해 두면 감자 앱(GamjaService)이 /api/events로 가져가 Android 알림을 띄운다.
// 재시작 직전에 끝난 답변도 놓치지 않도록 파일에 남긴다 (최근 20개)
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');
let doneEvents = [];
try { doneEvents = JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf8')); } catch {}
function recordDone(project, bot, errorText, ms, opts) {
  if (opts.compact) return; // 압축은 알릴 필요 없음
  const plain = (bot.text || '').replace(/[`*#>_~\[\]]/g, '').replace(/\s+/g, ' ').trim();
  const ev = {
    ts: Math.max(Date.now(), (doneEvents.at(-1)?.ts || 0) + 1), // 알림 구분용 id (항상 증가)
    project,
    botTs: bot.ts || 0, // 이 답의 시각: 사용자가 이 답까지 읽었는지(seen)와 견줘서 알림을 지운다
    seconds: Math.round(ms / 1000),
    error: !!errorText,
    preview: (errorText ? `⚠️ ${errorText}` : plain || '(도구 작업만 했어요)').slice(0, 120),
  };
  doneEvents = [...doneEvents, ev].slice(-20);
  try { fs.writeFileSync(EVENTS_FILE, JSON.stringify(doneEvents)); } catch {}
}

// ---------- 🐙 GitHub 연결: 크루가 일한 결과를 내 GitHub의 비공개 저장소에 자동 기록 ----------
// - 사용자가 자기 GitHub 계정으로 한 번 승인한다 (Device Flow: 비밀번호를 감자에 입력하지 않는다)
// - 열쇠(토큰)는 이 폰의 data/github.json에만 저장하고 어디에도 보내지 않는다 (GitHub 주소로만 쓴다)
// - 저장소는 사용자 계정의 비공개 `gamja-workspace`. 공개 저장소면 연결을 거절하고, 기록 때마다 비공개인지 다시 확인한다
// - git 프로그램 없이 GitHub 웹 API만 쓴다. 대화 기록은 올리지 않고, 크루 폴더의 파일만 올린다
const GH_CLIENT_ID = 'Ov23li3FGMq4nDD2A6vl'; // 공개해도 되는 앱 번호. 비밀 값(secret)은 쓰지 않는다
const GH_REPO = 'gamja-workspace';
const GH_FILE = path.join(DATA_DIR, 'github.json');
let gh = null; // { token, login, repo, branch, connectedAt, lastSync, lastCount, lastError }
try { gh = JSON.parse(fs.readFileSync(GH_FILE, 'utf8')); } catch {}
if (gh && !gh.authBad && /\(401\)/.test(gh.lastError || '')) gh.authBad = true; // 예전 버전에서 이미 거절된 열쇠
function saveGh() {
  if (!gh) fs.rmSync(GH_FILE, { force: true });
  else fs.writeFileSync(GH_FILE, JSON.stringify(gh), { mode: 0o600 });
  writeGitAllow();
}
// 권한 훅(tools/perm-hook.js)이 읽는 "묻지 않고 올리고 받아도 되는 저장소" 목록. 열쇠는 넣지 않는다
const GIT_ALLOW_FILE = path.join(DATA_DIR, 'git-allow.json');
function writeGitAllow() {
  try {
    const g = gh && gh.git;
    if (!g || !g.on) { fs.rmSync(GIT_ALLOW_FILE, { force: true }); return; }
    fs.writeFileSync(GIT_ALLOW_FILE, JSON.stringify({ login: gh.login, all: g.mode === 'all', repos: (g.repos || []).map((r) => r.full) }));
  } catch (e) { console.error('git 허용 목록 저장 실패:', e.message); }
}
writeGitAllow();
const ghSleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ghApi(method, p, body, token = gh && gh.token) {
  const r = await fetch(`https://api.github.com${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gamja-egg', 'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  let data = null;
  try { data = await r.json(); } catch {}
  if (gh && token === gh.token) {
    // 401 = GitHub이 열쇠를 모른다 (승인 취소·만료). 화면에서 "다시 연결"을 안내한다
    if (r.status === 401 && !gh.authBad) { gh.authBad = true; saveGh(); }
    else if (r.ok && gh.authBad) { delete gh.authBad; saveGh(); }
  }
  return { status: r.status, data };
}
const GH_AUTH_MSG = 'GitHub 열쇠가 만료됐거나 취소됐어요. 더보기 › GitHub에서 다시 연결해 주세요';
const ghErr = (what, status) => (status === 401 ? GH_AUTH_MSG : `${what} (${status})`);
async function ghForm(url, body) {
  const r = await fetch(url, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'gamja-egg' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
  });
  return r.json();
}

// 승인 받기 (Device Flow). 감자알이 직접 승인을 기다리므로 화면을 닫았다 열어도 이어진다
let ghDevice = null; // { device_code, user_code, verification_uri, expiresAt, interval, error }
async function ghStart() {
  if (ghDevice && !ghDevice.error && ghDevice.expiresAt > Date.now()) return ghDevice;
  const d = await ghForm('https://github.com/login/device/code', { client_id: GH_CLIENT_ID, scope: 'repo' });
  if (!d.device_code) throw new Error(d.error_description || 'GitHub에서 코드를 받지 못했어요');
  ghDevice = {
    device_code: d.device_code, user_code: d.user_code, verification_uri: d.verification_uri,
    expiresAt: Date.now() + d.expires_in * 1000, interval: (d.interval || 5) * 1000, error: null,
  };
  ghPoll(ghDevice);
  return ghDevice;
}
async function ghPoll(dev) {
  while (ghDevice === dev && Date.now() < dev.expiresAt) {
    await ghSleep(dev.interval);
    if (ghDevice !== dev) return;
    try {
      const d = await ghForm('https://github.com/login/oauth/access_token', {
        client_id: GH_CLIENT_ID, device_code: dev.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (d.access_token) {
        try { await ghFinishConnect(d.access_token); if (ghDevice === dev) ghDevice = null; }
        catch (e) { dev.error = e.message; }
        return;
      }
      if (d.error === 'slow_down') dev.interval += 5000;
      else if (d.error && d.error !== 'authorization_pending') {
        dev.error = d.error === 'access_denied' ? '승인이 취소됐어요' : d.error === 'expired_token' ? '코드가 만료됐어요. 다시 시도해 주세요' : (d.error_description || d.error);
        return;
      }
    } catch { /* 일시적인 네트워크 문제는 다음 차례에 다시 */ }
  }
  if (ghDevice === dev && !dev.error) dev.error = '코드가 만료됐어요. 다시 시도해 주세요';
}
async function ghFinishConnect(token) {
  const u = await ghApi('GET', '/user', null, token);
  if (u.status !== 200) throw new Error('GitHub 계정 정보를 읽지 못했어요');
  const login = u.data.login;
  let repo = await ghApi('GET', `/repos/${login}/${GH_REPO}`, null, token);
  if (repo.status === 404) {
    repo = await ghApi('POST', '/user/repos', {
      name: GH_REPO, private: true, auto_init: true, description: 'GAMJA 크루가 일한 결과를 자동으로 기록해 두는 저장소',
    }, token);
    if (repo.status !== 201) throw new Error(`저장소를 만들지 못했어요 (${repo.status})`);
  } else if (repo.status !== 200) {
    throw new Error(`저장소를 확인하지 못했어요 (${repo.status})`);
  } else if (repo.data.private !== true) {
    throw new Error(`이미 있는 ${GH_REPO}가 공개 저장소예요. 공개 저장소에는 올리지 않아요. 비공개로 바꾸거나 이름을 바꾼 뒤 다시 연결해 주세요.`);
  }
  // 다시 연결(열쇠 만료 등)이면 백업 켜기·끄기와 크루 git 설정을 그대로 둔다. 다른 계정이면 고른 저장소만 비운다
  const prev = gh;
  gh = { token, login, id: u.data.id, repo: GH_REPO, branch: repo.data.default_branch || 'main', connectedAt: Date.now(), lastSync: 0, lastCount: 0, lastError: '' };
  if (prev) {
    if (prev.backup === false) gh.backup = false;
    if (prev.git) gh.git = prev.login === login ? prev.git : { ...prev.git, repos: [] };
    if (prev.login === login) Object.assign(gh, { lastSync: prev.lastSync || 0, lastCount: prev.lastCount || 0, skipped: prev.skipped });
  }
  ghRepoCache = { at: 0, list: [] };
  saveGh();
  githubSync(null, '감자 연결: 처음 기록');
}

// 올릴 파일 고르기: 점(.)으로 시작하는 것, node_modules, 큰 파일, 비밀처럼 보이는 파일은 올리지 않는다.
// 자기 git 기록이 이미 있는 폴더(.git)는 통째로 건너뛴다
const GH_SECRET = /(^|[._-])(id_rsa|id_ed25519|secrets?|credentials?|passwd|password|token|private[_-]?key)([._-]|$)|\.(pem|key|p12|pfx|keystore|jks)$|_deploy$/i;
function ghScan(dir, prefix, out, skipped) {
  if (fs.existsSync(path.join(dir, '.git'))) { skipped.push(prefix.replace(/\/$/, '')); return; }
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { ghScan(full, `${prefix}${e.name}/`, out, skipped); continue; }
    if (!e.isFile() || GH_SECRET.test(e.name)) continue;
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (st.size > 1024 * 1024) continue;
    out.set(`${prefix}${e.name}`, full);
    if (out.size > 3000) throw new Error('올릴 파일이 너무 많아요 (3000개 넘음)');
  }
}
const gitBlobSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

let ghQueue = Promise.resolve();
let ghSyncing = false;
function githubSync(projects, message) {
  ghQueue = ghQueue.then(() => ghSyncOnce(projects, message)).catch(() => {});
  return ghQueue;
}
async function ghSyncOnce(projects, message) {
  if (!gh || gh.backup === false) return; // 자동 백업을 끈 경우
  ghSyncing = true;
  try {
    const { login, repo, branch } = gh;
    const base = `/repos/${login}/${repo}`;
    const info = await ghApi('GET', base);
    if (info.status !== 200) throw new Error(ghErr('저장소를 열 수 없어요', info.status));
    if (info.data.private !== true) throw new Error('저장소가 공개로 바뀌어 있어서 기록을 멈췄어요. 비공개로 되돌린 뒤 다시 시도해 주세요');
    const ref = await ghApi('GET', `${base}/git/ref/heads/${branch}`);
    if (ref.status !== 200) throw new Error(`저장소의 ${branch} 가지를 찾지 못했어요`);
    const headSha = ref.data.object.sha;
    const head = await ghApi('GET', `${base}/git/commits/${headSha}`);
    const baseTree = head.data.tree.sha;
    const tree = await ghApi('GET', `${base}/git/trees/${baseTree}?recursive=1`);
    if (tree.status !== 200 || tree.data.truncated) throw new Error('저장소가 너무 커서 비교하지 못했어요');
    const remote = new Map(tree.data.tree.filter((t) => t.type === 'blob').map((t) => [t.path, t.sha]));

    const names = (projects || listProjects()).filter((n) => n && isProjectName(n));
    const local = new Map();
    const skipped = [];
    for (const n of names) {
      const dir = resolveProject(n);
      if (dir) ghScan(dir, `${n}/`, local, skipped);
    }
    const entries = [];
    for (const [p, full] of local) {
      const buf = fs.readFileSync(full);
      if (remote.get(p) === gitBlobSha(buf)) continue;
      const isText = !buf.includes(0) && Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
      if (isText) entries.push({ path: p, mode: '100644', type: 'blob', content: buf.toString('utf8') });
      else {
        const b = await ghApi('POST', `${base}/git/blobs`, { content: buf.toString('base64'), encoding: 'base64' });
        if (b.status !== 201) throw new Error(`파일을 올리지 못했어요: ${p}`);
        entries.push({ path: p, mode: '100644', type: 'blob', sha: b.data.sha });
      }
    }
    // 지운 파일: 기록하는 크루 폴더 안에서 없어진 것만 지운다 (다른 폴더나 README는 건드리지 않는다)
    for (const p of remote.keys()) {
      const top = p.split('/')[0];
      if (p.includes('/') && names.includes(top) && !skipped.includes(top) && !local.has(p)) entries.push({ path: p, mode: '100644', type: 'blob', sha: null });
    }
    if (!entries.length) { gh.lastSync = Date.now(); gh.lastCount = 0; gh.lastError = ''; saveGh(); return; }
    if (entries.length > 500) throw new Error('한 번에 바뀐 파일이 너무 많아요 (500개 넘음)');

    const nt = await ghApi('POST', `${base}/git/trees`, { base_tree: baseTree, tree: entries });
    if (nt.status !== 201) throw new Error(ghErr('기록을 만들지 못했어요', nt.status));
    const cm = await ghApi('POST', `${base}/git/commits`, { message: String(message || '크루 작업 기록').slice(0, 200), tree: nt.data.sha, parents: [headSha] });
    if (cm.status !== 201) throw new Error(ghErr('기록을 저장하지 못했어요', cm.status));
    const up = await ghApi('PATCH', `${base}/git/refs/heads/${branch}`, { sha: cm.data.sha });
    if (up.status !== 200) throw new Error(ghErr('기록을 올리지 못했어요', up.status));
    gh.lastSync = Date.now(); gh.lastCount = entries.length; gh.lastError = '';
    gh.skipped = skipped;
    saveGh();
  } catch (e) {
    if (gh) { gh.lastError = e.name === 'TimeoutError' ? 'GitHub 응답이 늦어요. 잠시 뒤 다시 시도해요' : e.message; saveGh(); }
  } finally {
    ghSyncing = false;
  }
}
// 크루가 답을 끝낼 때마다 호출: 잠깐 모았다가(연달아 끝나는 것을 묶으려고) 그 크루의 바뀐 파일만 기록한다
const ghWaiting = new Map();
let ghTimer = null;
function githubSyncSoon(project, hint) {
  if (!gh || gh.backup === false || !project) return; // 연결 전이거나 홈 대화면 하지 않는다
  ghWaiting.set(project, String(hint || '').replace(/\s+/g, ' ').trim().slice(0, 50));
  clearTimeout(ghTimer);
  ghTimer = setTimeout(() => {
    const items = [...ghWaiting.entries()];
    ghWaiting.clear();
    const msg = items.length === 1 ? `[${items[0][0]}] ${items[0][1] || '작업 기록'}` : `크루 ${items.length}곳 작업 기록`;
    githubSync(items.map(([p]) => p), msg);
  }, 4000);
}

// ---------- 🐙 크루가 git 쓰기: 더보기 GitHub에서 켜면 크루가 git으로 GitHub에 올리고(push) 받는다(pull) ----------
// - 열쇠는 크루에게 글로 주지 않는다. git이 열쇠가 필요할 때 tools/git-cred.js(크레덴셜 도우미)가 감자알에게 받아 건넨다
// - "고른 저장소만"이면 고르지 않은 저장소에는 열쇠를 주지 않는다 (git이 저장소 경로를 함께 보내게 credential.useHttpPath를 켠다)
// - 감자를 고치는 gamja 방은 제외한다 (그 방의 git 설정·작성자를 바꾸지 않으려고)
const GIT_KEY = crypto.createHmac('sha256', SIGN_KEY).update('gamja-git').digest('base64url');
const ghGit = () => ({ on: false, mode: 'pick', repos: [], askPublic: true, ...((gh && gh.git) || {}) });
const ghGitOn = () => !!(gh && ghGit().on);
const ghName = () => (gh ? gh.login : '');
const ghEmail = () => (gh ? `${gh.id ? gh.id + '+' : ''}${gh.login}@users.noreply.github.com` : ''); // GitHub이 주는 비공개용 이메일
let ghRepoCache = { at: 0, list: [] }; // 내 저장소 목록 [{ full, private }]
async function ghListRepos(force) {
  if (!force && Date.now() - ghRepoCache.at < 5 * 60e3) return ghRepoCache.list;
  const list = [];
  for (let page = 1; page <= 3; page++) {
    const r = await ghApi('GET', `/user/repos?per_page=100&sort=updated&page=${page}`);
    if (r.status !== 200) throw new Error(ghErr('저장소 목록을 읽지 못했어요', r.status));
    list.push(...r.data.map((x) => ({ full: x.full_name, private: !!x.private })));
    if (r.data.length < 100) break;
  }
  ghRepoCache = { at: Date.now(), list };
  return list;
}
async function ghEnsureId() { // 예전에 연결한 경우 계정 번호(비공개 이메일에 씀)가 없다
  if (!gh || gh.id) return;
  const u = await ghApi('GET', '/user');
  if (u.status === 200 && gh) { gh.id = u.data.id; saveGh(); }
}
function gitEnv(project) {
  if (!ghGitOn() || crewOf(project) === 'gamja') return {};
  const cfg = [
    ['credential.helper', ''], // 다른 곳에 저장된 열쇠 도우미는 쓰지 않는다
    ['credential.helper', `!${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(TOOLS_DIR, 'git-cred.js'))}`],
    ['credential.https://github.com.useHttpPath', 'true'],
    ['user.name', ghName()], ['user.email', ghEmail()],
  ];
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(cfg.length), GAMJA_GIT_URL: `http://127.0.0.1:${PORT}/api/github/cred`, GAMJA_GIT_KEY: GIT_KEY };
  cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}
// 크루에게 알려 줄 GitHub 사용법 (켰을 때만)
function githubPrompt(project) {
  if (!ghGitOn() || crewOf(project) === 'gamja') return '';
  const g = ghGit();
  const lines = [`[GitHub] 사용자의 GitHub 계정(${gh.login})이 연결돼 있어서, git으로 GitHub 저장소에 올리고(push) 받을(pull) 수 있어요.`,
    '- 원격 주소는 https://github.com/소유자/저장소.git 모양만 쓰세요. 열쇠(토큰)는 감자알이 자동으로 건네니, 토큰을 묻거나 주소·파일에 적지 마세요.',
    '- 그래서 올리기 전에 열쇠가 있는지 확인할 필요가 없어요. `gh auth status`, GH_TOKEN·GITHUB_TOKEN 같은 환경변수, `git config credential` 설정은 확인하지 말고 바로 git 명령을 쓰세요 (gh는 이 폰에 없고, 확인하면 허용을 물어 사용자를 번거롭게 해요).',
    '- 폴더마다 처음 한 번만 `git remote add origin https://github.com/소유자/저장소.git`(이미 있으면 `git remote set-url origin …`)로 연결하고, 그다음부터는 주소 없이 `git push` / `git pull`만 쓰세요. `-c` 같은 설정을 명령에 끼우지 마세요. 쓸 수 있는 저장소에 이렇게 하면 허용을 묻지 않고 바로 돼요.',
    '- 새 저장소는 크루가 만들 수 없어요. 필요하면 사용자에게 "더보기 › GitHub › 쓸 수 있는 저장소 › 새 저장소 만들기"로 만들어 달라고 안내하세요.',
    '- .env, 비밀번호·열쇠 파일, node_modules는 올리지 마세요 (.gitignore에 넣기).'];
  const pub = (g.mode === 'pick' ? g.repos : ghRepoCache.list).filter((r) => !r.private).map((r) => r.full);
  if (g.mode === 'pick') {
    lines.push(`- 쓸 수 있는 저장소: ${g.repos.length ? g.repos.map((r) => `${r.full}(${r.private ? '비공개' : '공개'})`).join(', ') : '아직 없음'}. 이 밖의 저장소는 열쇠가 없어서 안 돼요. 다른 저장소가 필요하면 사용자에게 더보기 › GitHub › 쓸 수 있는 저장소에서 골라 달라고 안내하세요.`);
  } else {
    lines.push(`- 사용자의 모든 저장소를 쓸 수 있어요.${pub.length ? ` 공개 저장소: ${pub.slice(0, 40).join(', ')}.` : ''}`);
  }
  if (g.askPublic) lines.push('- 공개 저장소(또는 공개인지 모르는 저장소)에 push하기 전에는 반드시 올릴 파일 목록을 보여 주고 "올릴까요?"라고 물어본 뒤, 사용자가 허락하면 올리세요. 비공개 저장소는 묻지 않고 올려도 돼요.');
  if (!kitInstalled('git')) lines.push('- git(저장 도구)이 아직 설치되지 않았어요. git이 필요한 일이면 답변 맨 끝에 정확히 [[gamja-install:git]] 한 줄만 쓰세요. 그러면 "설치하고 이어서 하기" 버튼이 나와요.');
  return lines.join('\n');
}

// ---------- 👀 결과물: 크루가 만든 웹페이지 미리보기 ----------
// /preview/<열쇠>/<크루>/<파일> 로 그 크루 폴더의 웹 파일을 보여 준다.
// 열쇠는 로그인한 사용자에게만 발급되고 6시간 뒤 만료된다. 쿠키 대신 주소에 열쇠를 넣는 이유: 아래 "격리 모드"의 페이지는
// 쿠키를 보내지 못해서, 그 안에서 불러오는 css·js·이미지가 쿠키에 의존하면 깨진다.
// 만든 페이지는 감자와 같은 주소에서 열리므로 CSP sandbox(격리 모드)로 연다 → 감자의 로그인·대화·저장소에 접근할 수 없다.
const PREVIEW_TTL = 6 * 3600e3;
const PREVIEW_TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webmanifest': 'application/manifest+json',
  // 결과물: 문서·음악·영상. 글(.md·.csv)은 브라우저가 내려받지 않고 그대로 보여 주게 글자로 보낸다
  '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
// 브라우저가 화면에 보여 줄 수 없는 파일(워드·엑셀·파워포인트)은 내려받게 한다
const PREVIEW_DOWNLOAD = new Set(['.docx', '.xlsx', '.pptx']);
// 결과물 종류 (확장자로 나눈다). 코드·설정 파일은 결과물이 아니라서 여기에 없다
const RESULT_KINDS = {
  web: ['.html', '.htm'],
  image: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'],
  doc: ['.pdf', '.txt', '.md', '.csv', '.docx', '.xlsx', '.pptx'],
  audio: ['.mp3', '.wav', '.m4a', '.ogg', '.flac'],
  video: ['.mp4', '.webm', '.mov', '.m4v'],
};
const KIND_OF_EXT = Object.fromEntries(Object.entries(RESULT_KINDS).flatMap(([kind, exts]) => exts.map((e) => [e, kind])));
const NOT_RESULT_NAMES = new Set(['claude.md', 'readme.md', 'license.md', 'license.txt', 'requirements.txt']); // 크루의 지침·설명서는 결과물이 아니다
function makePreviewToken(project) {
  const exp = Date.now() + PREVIEW_TTL;
  return `${exp}.${sign(`preview.${project}.${exp}`)}`;
}
function verifyPreviewToken(token, project) {
  const [exp, sig] = String(token).split('.');
  return Number(exp) > Date.now() && !!sig && safeEqual(sign(`preview.${project}.${exp}`), sig);
}
// 결과물 웹페이지·글에 넣는 두 손가락 확대·축소. 한 손가락 스크롤은 건드리지 않는다
const PAGE_ZOOM_JS = '(function(){var z=1,m=null,h=document.documentElement;h.style.touchAction="pan-x pan-y";' +
  'function d(t){return Math.hypot(t[0].clientX-t[1].clientX,t[0].clientY-t[1].clientY);}' +
  'addEventListener("touchstart",function(e){if(e.touches.length===2)m={d:d(e.touches),z:z};},{passive:true});' +
  'addEventListener("touchmove",function(e){if(m&&e.touches.length===2){e.preventDefault();z=Math.max(.5,Math.min(4,m.z*d(e.touches)/m.d));h.style.zoom=z;}},{passive:false});' +
  'addEventListener("touchend",function(e){if(e.touches.length<2)m=null;},{passive:true});})();';
function previewHeaders(type, fileName) {
  const h = {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (fileName && PREVIEW_DOWNLOAD.has(path.extname(fileName).toLowerCase())) {
    h['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(fileName))}`;
  }
  return h;
}
function servePreview(req, res, urlPath) {
  const segs = urlPath.split('/').slice(2); // ['<열쇠>', '<크루>', ...파일 경로]
  let project, rel;
  try {
    project = decodeURIComponent(segs[1] || '');
    rel = segs.slice(2).map(decodeURIComponent);
  } catch { return send(res, 400, 'bad request'); }
  const notFound = () => send(res, 404, '찾을 수 없어요');
  if (!project || !verifyPreviewToken(segs[0], project)) return send(res, 403, '주소가 만료됐어요. 감자에서 "👀 결과물"을 다시 열어 주세요.');
  const roomKey = /^room~(chat-[a-z0-9]{3,8})$/.exec(project); // 방 폴더(크루가 없어져도 남는다)
  if (roomKey && isQuarantinedName(roomKey[1])) return send(res, 423, '복구 중인 항목이라 잠시 쓸 수 없어요.');
  const dir = roomKey ? path.join(ROOMS_DIR, roomKey[1]) : project === TALK_DIR_NAME ? TALK_DIR : resolveProject(project);
  if (!dir) return notFound();
  // 점(.)으로 시작하는 파일·폴더(.git, .gamja-uploads 등)와 상위 폴더 이동은 막는다
  if (rel.some((s) => s === '..' || s.startsWith('.') || s.includes('\0'))) return notFound();
  let file = path.join(dir, ...rel.filter(Boolean));
  let real;
  try { real = fs.realpathSync(file); } catch { return notFound(); }
  const realDir = fs.realpathSync(dir);
  if (real !== realDir && !real.startsWith(realDir + path.sep)) return notFound(); // 바로가기(링크)로 폴더 밖을 가리키는 경우
  if (fs.statSync(real).isDirectory()) {
    if (!urlPath.endsWith('/')) { res.writeHead(301, { Location: urlPath + '/' }); return res.end(); } // 상대 경로가 맞도록
    file = path.join(real, 'index.html');
    try { real = fs.realpathSync(file); } catch { return notFound(); }
    if (!real.startsWith(realDir + path.sep)) return notFound();
  }
  const type = PREVIEW_TYPES[path.extname(real).toLowerCase()];
  if (!type) return notFound(); // 웹·이미지·글꼴·PDF 같은 정해 둔 종류만
  // 파일을 통째로 메모리에 올리지 않고 조금씩 보낸다. 영상·긴 음악은 Range 요청(건너뛰기·이어 받기)도 받는다
  fs.stat(real, (err, st) => {
    if (err || !st.isFile()) return notFound();
    const size = st.size;
    const headers = previewHeaders(type, real);
    headers['Accept-Ranges'] = 'bytes';
    let start = 0, end = size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m && (m[1] || m[2]) && size > 0) {
      if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
      else { start = Math.max(0, size - Number(m[2])); } // "맨 끝 n바이트"
      if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      code = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    // 웹페이지에는 두 손가락 확대·축소 기능을 덧붙인다 (감자 위쪽 줄은 그대로 두고 내용만 커지게)
    if (/^\.html?$/i.test(path.extname(real)) && code === 200 && size < 5e6) {
      return fs.readFile(real, (e2, buf) => {
        if (e2) return notFound();
        const body = Buffer.concat([buf, Buffer.from(`<script>${PAGE_ZOOM_JS}</script>`)]);
        headers['Content-Length'] = body.length;
        res.writeHead(200, headers);
        res.end(body);
      });
    }
    headers['Content-Length'] = size ? end - start + 1 : 0;
    res.writeHead(code, headers);
    if (!size) return res.end();
    fs.createReadStream(real, { start, end }).on('error', () => res.destroy()).pipe(res);
  });
}
// 그 크루 폴더의 결과물 목록: 웹페이지·이미지·문서·음악·영상 (3단계 깊이까지, 최근 것 먼저)
function listResults(dir) {
  const out = [];
  (function walk(d, rel, depth) {
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__' || e.name === 'venv') continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(full, rel + e.name + '/', depth + 1); continue; }
      const kind = KIND_OF_EXT[path.extname(e.name).toLowerCase()];
      if (!kind || NOT_RESULT_NAMES.has(e.name.toLowerCase())) continue;
      try { const st = fs.statSync(full); out.push({ path: rel + e.name, kind, size: st.size, mtime: st.mtimeMs }); } catch {}
    }
  })(dir, '', 1);
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 300);
}
// 같은 와이파이의 다른 기기가 접속할 주소 후보
function lanOrigins() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${PORT}`);
  }
  return out;
}

// ---------- 🛠 도구 상자: 크루가 문서·그림·영상·소리를 만들 때 쓰는 도구 ----------
// 크루(Claude)는 acceptEdits 모드라 파일은 쓸 수 있지만 프로그램은 실행하지 못한다. 그래서 설치한 도구는 정해 둔 한 가지 명령(tools/gamja-make.js)으로만
// 쓰게 허용한다. 이 명령은 이 크루 폴더 안의 파일만 다루고, 정해 둔 프로그램을 정해 둔 방법으로만 부른다 (아무 명령이나 실행하게 열어 두지 않는다).
const TOOLS_DIR = path.join(__dirname, 'tools');
const MAKE_CMD = `node ${path.join(TOOLS_DIR, 'gamja-make.js')}`;
// 🟢 켜 둔 앱 (tools/app-runner.js): 크루가 만든 웹 서버를 감자알이 맡아서 계속 켜 둔다.
// 크루의 gamja-make는 방마다 다른 열쇠(GAMJA_APP_KEY)로 자기 방의 앱만 다룰 수 있다
// 계속 켜 둔 앱도 크루처럼 연결된 GitHub 열쇠로 git을 쓸 수 있게 한다 (앱 안에서 git fetch 등).
// 방 폴더 → 방 번호를 찾아 크루와 같은 gitEnv를 준다. 감자 크루의 방이나 알 수 없는 폴더는 주지 않는다
function appGitEnv(room) {
  const r = path.resolve(String(room || ''));
  const name = path.basename(r);
  let rid = '';
  if (path.dirname(r) === path.resolve(ROOMS_DIR) && ROOM_DIR_RE.test(name)) rid = '@' + name.slice(5);
  else if (path.dirname(r) === path.resolve(CREWS_DIR) && listProjects().includes(name)) rid = name;
  return rid ? gitEnv(rid) : {};
}
const appRunner = require('./tools/app-runner').createRunner({ dataDir: DATA_DIR, reservedPorts: [PORT, 26514, 3000], extraEnv: appGitEnv });
const appKey = (room) => crypto.createHmac('sha256', SIGN_KEY).update(`gamja-app:${room}`).digest('base64url');
function appEnv(cwd) {
  if (!cwd || path.resolve(cwd) === __dirname) return {}; // 감자 자체를 고치는 방은 제외
  return { GAMJA_APP_URL: `http://127.0.0.1:${PORT}`, GAMJA_APP_ROOM: cwd, GAMJA_APP_KEY: appKey(cwd) };
}

// ⏰ 예약된 일: 정해 둔 요일·시각에 크루에게 일을 맡긴다. 크루는 등록을 "제안"만 하고(카드), 사용자가 눌러야 등록된다.
// 크루가 만든 결과는 컨펌 카드로 올라오고, 사용자가 확정해야 다음 단계(게시 등)로 간다. 크루는 방마다 다른 열쇠로 자기 방 것만 다룬다
const SCHED_FILE = path.join(DATA_DIR, 'schedules.json');
const SCHED_DAYS = ['일', '월', '화', '수', '목', '금', '토'];
const sched = (() => {
  try {
    const d = JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8'));
    return { items: Array.isArray(d.items) ? d.items : [], cards: d.cards && typeof d.cards === 'object' ? d.cards : {} };
  } catch { return { items: [], cards: {} }; }
})();
// 📣 게시 계정 (유튜브·인스타): 확인 카드에서 "확정하고 올리기"를 누르면 감자알이 올린다. 열쇠는 data/social.json에만 있다
const social = require('./tools/social').createSocial({ dataDir: DATA_DIR, port: PORT, env: TM.env });
const SOCIAL_TARGETS = require('./tools/social').TARGETS;
const SOCIAL_VIDEO = require('./tools/social').VIDEO_RE;
// 올리는 중에 감자알이 꺼졌으면 그 일은 멈춘 것으로 적는다 (다시 시도를 누르면 이어서 한다)
for (const c of Object.values(sched.cards)) {
  for (const v of Object.values(c.publish || {})) if (v.state === 'waiting' || v.state === 'uploading') { v.state = 'error'; v.error = '감자알이 다시 켜지면서 멈췄어요. 다시 시도를 눌러 주세요'; }
}
function saveSched() {
  // 오래된 카드(답했거나 30일 지난 것)는 정리한다
  const old = Date.now() - 30 * 86400000;
  for (const [id, c] of Object.entries(sched.cards)) if (c.createdAt < old) delete sched.cards[id];
  try { fs.writeFileSync(SCHED_FILE + '.tmp', JSON.stringify(sched, null, 1)); fs.renameSync(SCHED_FILE + '.tmp', SCHED_FILE); } catch (e) { console.error('[sched] 저장 실패:', e.message); }
}
const schedKey = (project) => crypto.createHmac('sha256', SIGN_KEY).update(`gamja-sched:${project}`).digest('base64url');
const schedEnv = (project) => ({ GAMJA_URL: `http://127.0.0.1:${PORT}`, GAMJA_SCHED_PROJECT: project, GAMJA_SCHED_KEY: schedKey(project) });
const schedId = () => crypto.randomBytes(5).toString('hex');
const todayStr = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function parseDays(v) {
  if (Array.isArray(v)) return [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
  const s = String(v || '').trim();
  if (!s || /^(매일|everyday|daily)$/i.test(s)) return [0, 1, 2, 3, 4, 5, 6];
  if (/^(평일|weekdays?)$/i.test(s)) return [1, 2, 3, 4, 5];
  if (/^(주말|weekends?)$/i.test(s)) return [0, 6];
  const en = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const out = [];
  for (const t of s.split(/[,\s/·]+/).filter(Boolean)) {
    const k = t.replace(/요일$/, '').toLowerCase();
    const i = SCHED_DAYS.indexOf(k) >= 0 ? SCHED_DAYS.indexOf(k) : en.indexOf(k.slice(0, 3));
    if (i < 0) return null;
    out.push(i);
  }
  return [...new Set(out)].sort();
}
// 한 번만: "3분" "2시간" "1시간 30분" "90m" "2h" → 지금부터 그만큼 뒤 (최대 7일)
const hm2 = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
function parseIn(v) {
  const s = String(v || '').replace(/\s+/g, '').toLowerCase();
  const m = s.match(/^(?:(\d+)(?:시간|h))?(?:(\d+)(?:분|m|min))?(?:뒤|후)?$/);
  if (!m || (!m[1] && !m[2])) return null;
  const min = Number(m[1] || 0) * 60 + Number(m[2] || 0);
  if (min < 1 || min > 7 * 24 * 60) return null;
  const d = new Date(Date.now() + min * 60000);
  return { date: todayStr(d), time: hm2(d) };
}
// 한 번만: "14:20"(지났으면 내일) "내일 09:00" "모레 9:00" "2026-12-25 09:00"
function parseAt(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(?:(오늘|내일|모레|today|tomorrow|\d{4}-\d{2}-\d{2})\s*)?([01]?\d|2[0-3]):([0-5]\d)$/i);
  if (!m) return null;
  const time = `${m[2].padStart(2, '0')}:${m[3]}`;
  const now = new Date();
  let date;
  if (!m[1]) date = time > hm2(now) ? todayStr(now) : todayStr(new Date(Date.now() + 86400000));
  else if (/^(오늘|today)$/i.test(m[1])) date = todayStr(now);
  else if (/^(내일|tomorrow)$/i.test(m[1])) date = todayStr(new Date(Date.now() + 86400000));
  else if (m[1] === '모레') date = todayStr(new Date(Date.now() + 2 * 86400000));
  else { date = m[1]; if (Number.isNaN(Date.parse(date)) || date < todayStr(now) || Date.parse(date) - Date.now() > 366 * 86400000) return null; }
  return { date, time };
}
const schedPublic = (it) => ({ id: it.id, title: it.title, prompt: it.prompt, days: it.days, time: it.time, once: it.once || '', confirm: it.confirm !== false, paused: !!it.paused, lastRun: it.lastRun || '' });
// 크루가 이번 응답에서 만든 카드를 그 응답 말풍선에 붙인다 (화면에 보이는 모양만 담는다)
function takeCards(project) {
  const out = [];
  for (const c of Object.values(sched.cards)) {
    if (c.project !== project || c.attached || c.status !== 'pending') continue;
    c.attached = true;
    out.push(cardView(c));
  }
  if (out.length) saveSched();
  return out.length ? out : undefined;
}
function cardView(c) {
  if (c.type === 'sched') return { id: c.id, type: 'sched', status: c.status, title: c.item.title, prompt: c.item.prompt, days: c.item.days, time: c.item.time, once: c.item.once || '', confirm: c.item.confirm !== false };
  return { id: c.id, type: 'review', status: c.status, title: c.title, text: c.text, files: c.files, schedTitle: c.schedTitle || '', ...(c.to && c.to.length ? { to: c.to, publish: c.publish || null } : {}) };
}
// 카드에 답하면 대화에 남은 카드의 상태도 바꿔서, 다시 열어도 버튼이 또 나오지 않게 한다
function markCardInConv(project, id, status, extra) {
  const c = peekConv(project);
  if (!c) return;
  for (const m of c.messages) {
    const card = Array.isArray(m.cards) && m.cards.find((x) => x.id === id);
    if (card) { card.status = status; if (extra) Object.assign(card, extra); saveConv(project); return; }
  }
}
function schedCtl(project, body) {
  const cwd = resolveProject(project);
  if (!cwd) return { status: 400, body: { error: '알 수 없는 방이에요' } };
  const a = body.action;
  if (a === 'list') return { status: 200, body: { items: sched.items.filter((it) => it.project === project).map(schedPublic) } };
  if (a === 'add') {
    let when = null; // 한 번만 하는 예약: { date, time }
    if (body.in !== undefined || body.at !== undefined) {
      when = body.in !== undefined ? parseIn(body.in) : parseAt(body.at);
      if (!when) return { status: 400, body: { error: body.in !== undefined ? '--in은 3분 / 2시간 / 1시간30분 처럼 써 주세요 (최대 7일)' : '--at은 14:20 / 내일 09:00 / 2026-12-25 09:00 처럼 써 주세요' } };
    }
    const time = when ? when.time : String(body.time || '').trim();
    const m = time.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!m) return { status: 400, body: { error: '시각은 09:00처럼 써 주세요' } };
    const days = when ? [] : parseDays(body.days);
    if (!when && (!days || !days.length)) return { status: 400, body: { error: '요일은 매일 / 평일 / 주말 / 월,수,금 처럼 써 주세요' } };
    const prompt = String(body.prompt || '').trim().slice(0, 4000);
    if (!prompt) return { status: 400, body: { error: '맡길 일을 -- 뒤에 써 주세요' } };
    const title = (String(body.title || '').trim() || prompt.split('\n')[0]).slice(0, 60);
    if (sched.items.filter((it) => it.project === project).length >= 10) return { status: 400, body: { error: '한 방에 예약은 10개까지예요. 안 쓰는 예약을 지워 주세요' } };
    const id = schedId();
    sched.cards[id] = { id, type: 'sched', project, status: 'pending', createdAt: Date.now(), item: { title, prompt, days, time: `${m[1].padStart(2, '0')}:${m[2]}`, ...(when ? { once: when.date } : {}), confirm: body.confirm !== false } };
    saveSched();
    return { status: 200, body: { id, message: '등록 카드를 만들었어요. 사용자가 카드에서 "등록"을 눌러야 예약돼요. 사용자에게 카드를 확인해 달라고 한 문장으로 알려 주세요.' } };
  }
  if (a === 'remove') {
    const i = sched.items.findIndex((it) => it.project === project && it.id === String(body.id || ''));
    if (i < 0) return { status: 404, body: { error: '그런 예약이 없어요. schedule list로 번호를 확인해 주세요' } };
    sched.items.splice(i, 1);
    saveSched();
    return { status: 200, body: { ok: true } };
  }
  if (a === 'review') {
    const text = String(body.text || '').trim().slice(0, 5000);
    const files = [];
    let real;
    try { real = fs.realpathSync(cwd); } catch { return { status: 400, body: { error: '방 폴더를 찾을 수 없어요' } }; }
    for (const f of (Array.isArray(body.files) ? body.files : []).slice(0, 10)) {
      let rp;
      try { rp = fs.realpathSync(path.resolve(String(body.cwd || cwd), String(f))); } catch { return { status: 400, body: { error: `파일이 없어요: ${f}` } }; }
      if (!rp.startsWith(real + path.sep) || !fs.statSync(rp).isFile()) return { status: 400, body: { error: `방 폴더 안의 파일만 올릴 수 있어요: ${f}` } };
      const rel = path.relative(real, rp).split(path.sep);
      if (rel.some((s) => s.startsWith('.'))) return { status: 400, body: { error: `숨김 폴더의 파일은 올릴 수 없어요: ${f}` } };
      files.push(rel.join('/'));
    }
    if (!text && !files.length) return { status: 400, body: { error: '확인받을 글이나 파일을 주세요' } };
    // --to youtube,instagram: 사용자가 확정하면 감자알이 그곳에 올린다. 지금은 영상 하나만 올릴 수 있다
    const to = [...new Set((Array.isArray(body.to) ? body.to : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
    const badTo = to.find((x) => !SOCIAL_TARGETS.includes(x));
    if (badTo) return { status: 400, body: { error: `--to에는 youtube, instagram만 쓸 수 있어요 (${badTo.slice(0, 20)})` } };
    if (to.length && files.filter((f) => SOCIAL_VIDEO.test(f)).length !== 1) return { status: 400, body: { error: '올릴 곳(--to)을 정하면 영상 파일(mp4 또는 mov)을 딱 하나 붙여 주세요. 인스타는 지금 릴스(영상)만 올릴 수 있어요' } };
    const run = schedRunning.get(project);
    const id = schedId();
    sched.cards[id] = { id, type: 'review', project, status: 'pending', createdAt: Date.now(), title: String(body.title || '').trim().slice(0, 80), text, files, schedId: run ? run.id : '', schedTitle: run ? run.title : '', ...(to.length ? { to } : {}) };
    saveSched();
    const off = to.filter((x) => !social.connected(x));
    const offMsg = off.length ? ` 주의: ${off.map((x) => (x === 'youtube' ? '유튜브' : '인스타그램')).join(', ')} 계정이 아직 연결되지 않았어요. 사용자에게 더보기 › 유튜브 연결·인스타 연결에서 연결해야 자동으로 올라간다고 알려 주세요. 연결 없이도 확인 카드의 "📤 유튜브·인스타 앱으로 보내기" 버튼으로 폰의 앱에서 바로 올릴 수 있다고 함께 알려 주세요.` : '';
    return { status: 200, body: { id, message: `확인 카드를 만들었어요. 사용자가 카드에서 확정하거나 고쳐 달라고 할 거예요. ${to.length ? '사용자가 확정하면 감자알이 직접 올려요. 크루가 따로 올리지 마세요.' : '확정 전에는 아무 데도 올리지 마세요.'}${offMsg}` } };
  }
  return { status: 400, body: { error: '알 수 없는 동작이에요' } };
}
// 사용자가 카드 버튼을 눌렀을 때
function schedAnswer(project, id, action) {
  const c = sched.cards[id];
  if (!c || c.project !== project) return { status: 404, body: { error: '이미 지나간 카드예요' } };
  if (action === 'retry' && c.type === 'review' && c.status === 'approved' && c.publish) { // 실패한 곳만 다시 올린다
    const failed = Object.keys(c.publish).filter((t) => c.publish[t].state === 'error');
    if (!failed.length) return { status: 200, body: { status: c.status, card: cardView(c) } };
    for (const t of failed) c.publish[t] = { state: 'waiting' };
    saveSched();
    runPublish(c);
    return { status: 200, body: { status: c.status, card: cardView(c) } };
  }
  if (c.status !== 'pending') return { status: 200, body: { status: c.status, card: cardView(c) } };
  if (c.type === 'sched') {
    if (action === 'ok') {
      if (sched.items.filter((it) => it.project === project).length >= 10) return { status: 400, body: { error: '한 방에 예약은 10개까지예요' } };
      // 등록한 시각이 오늘 이미 지났으면 오늘은 건너뛰고 다음 차례부터
      const now = new Date();
      const past = !c.item.once && hm2(now) >= c.item.time; // 한 번만 하는 예약은 시각이 지났으면 곧바로 한다
      sched.items.push({ id: c.id, project, ...c.item, paused: false, lastRun: past ? todayStr(now) : '', createdAt: Date.now() });
      c.status = 'added';
    } else if (action === 'no') c.status = 'cancelled';
    else return { status: 400, body: { error: '알 수 없는 답이에요' } };
  } else {
    if (action === 'ok') {
      c.status = 'approved';
      if (c.to && c.to.length) c.publish = Object.fromEntries(c.to.map((t) => [t, { state: 'waiting' }]));
    } else if (action === 'skip') c.status = 'skipped';
    else if (action === 'edit') c.status = 'editing';
    else return { status: 400, body: { error: '알 수 없는 답이에요' } };
  }
  c.answeredAt = Date.now();
  saveSched();
  markCardInConv(project, id, c.status, c.publish ? { publish: c.publish } : null);
  if (c.publish) runPublish(c);
  return { status: 200, body: { status: c.status, card: cardView(c) } };
}
// 확정한 카드의 영상을 정한 곳에 하나씩 올린다. 진행 상황은 카드에 적고, 화면이 읽어 간다
const publishing = new Set(); // 지금 올리고 있는 카드 id
async function runPublish(c) {
  if (publishing.has(c.id)) return;
  publishing.add(c.id);
  const note = () => { saveSched(); markCardInConv(c.project, c.id, c.status, { publish: c.publish }); };
  try {
    for (const t of Object.keys(c.publish || {})) {
      if (c.publish[t].state !== 'waiting') continue;
      c.publish[t] = { state: 'uploading', at: Date.now() };
      note();
      try {
        const cwd = resolveProject(c.project);
        const rel = (c.files || []).find((f) => SOCIAL_VIDEO.test(f));
        if (!cwd || !rel) throw new Error('올릴 영상을 찾을 수 없어요');
        const real = fs.realpathSync(cwd);
        const file = fs.realpathSync(path.join(real, ...rel.split('/')));
        if (!file.startsWith(real + path.sep)) throw new Error('방 폴더 밖의 파일은 올릴 수 없어요');
        const r = await social.publish(t, file, { title: c.title || (c.text || '').split('\n')[0], text: c.text || '' });
        c.publish[t] = { state: 'done', url: r.url, at: Date.now() };
      } catch (e) {
        c.publish[t] = { state: 'error', error: String(e.message || e).slice(0, 300), at: Date.now() };
      }
      note();
    }
  } finally { publishing.delete(c.id); }
}
// 정해 둔 시각이 되면 맡긴다. 그 방이 응답 중이면 1분 뒤 다시 본다. 감자알이 꺼져 있다 켜지면 같은 날 안에서만 늦게라도 한다
const schedRunning = new Map(); // project -> { id, title } (예약으로 시작한 응답이 진행 중)
function schedTick() {
  const now = new Date();
  const today = todayStr(now);
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  for (const [p, r] of schedRunning) if (!projectRuns.has(p) && Date.now() - r.at > 60000) schedRunning.delete(p);
  // 한 번만 하는 예약이 날짜가 지나도록 못 했으면(감자알이 꺼져 있었음) 알리고 지운다
  for (const it of sched.items.filter((x) => x.once && x.once < today)) {
    sched.items.splice(sched.items.indexOf(it), 1);
    saveSched();
    addNotice(it.project, `⏰ 감자 앱이 꺼져 있어서 "${it.title}" 예약(${it.once} ${it.time})을 하지 못했어요.`);
  }
  for (const it of [...sched.items]) {
    if (it.paused || hm < it.time) continue;
    if (it.once ? it.once !== today : (it.lastRun === today || !it.days.includes(now.getDay()))) continue;
    if (projectRuns.has(it.project) || restarting || schedRunning.has(it.project)) continue;
    try { if (!resolveProject(it.project) || !peekConv(it.project)) continue; } catch { continue; } // 복구 중인 방 등
    it.lastRun = today;
    if (it.once) sched.items.splice(sched.items.indexOf(it), 1); // 한 번만 하는 예약은 시작하면서 지운다
    saveSched();
    schedRunning.set(it.project, { id: it.id, title: it.title, at: Date.now() });
    const tail = it.confirm !== false
      ? `\n\n(이 일은 사용자가 정해 둔 예약이에요. 결과물을 만들었으면 게시하거나 보내지 말고, 마지막에 반드시 "${MAKE_CMD} review --title 제목 --text 본문파일 [결과파일…]"로 확인 카드를 올리세요. 사용자가 확정해야 다음 단계로 가요.)`
      : '\n\n(이 일은 사용자가 정해 둔 예약이에요.)';
    handleChat(null, nullRes(), { message: `[감자 예약] ${it.prompt}${tail}`, project: it.project }, { label: `⏰ 예약된 일: ${it.title}` });
  }
}
const TOOLKITS = {
  docs: { name: '문서 도구', desc: 'PDF · 워드 · 파워포인트 · 엑셀 문서 만들기', size: '약 250MB', apt: ['pandoc', 'weasyprint', 'python3', 'python3-openpyxl', 'fonts-noto-cjk'], need: ['pandoc', 'python3'] },
  image: { name: '그림 도구', desc: '로고 · 도표 · 카드뉴스 같은 그림 파일(PNG) 만들기', size: '약 150MB', apt: ['librsvg2-bin', 'fonts-noto-cjk'], need: ['rsvg-convert'] },
  media: { name: '영상·소리 도구', desc: '사진으로 슬라이드 영상·세로 릴스, 간단한 소리 만들기', size: '약 300MB', apt: ['ffmpeg', 'python3'], need: ['ffmpeg', 'python3'] },
  photo: { name: '사진 도구', desc: '사진 자르기·크기·글자·워터마크, 아이폰 사진(HEIC) 바꾸기, QR 코드', size: '약 20MB', apt: ['imagemagick', 'libheif-examples', 'qrencode', 'fonts-noto-cjk'], need: ['magick', 'qrencode'] },
  git: { name: '저장 도구', desc: '작업 기록을 남기고 GitHub에 올리고 받기 (git)', size: '약 30MB', apt: ['git'], need: ['git'] },
};
function hasCmd(cmd) {
  for (const dir of String(process.env.PATH || '').split(':')) {
    if (!dir) continue;
    try { fs.accessSync(path.join(dir, cmd), fs.constants.X_OK); return true; } catch { /* 다음 폴더 */ }
  }
  return false;
}
const kitInstalled = (id) => TOOLKITS[id].need.every(hasCmd);
const anyKit = () => Object.keys(TOOLKITS).some(kitInstalled);
const toolInstall = { kit: null, startedAt: 0, log: [], error: '' };
// 설치 기록 파일: 실패 원인을 나중에 볼 수 있게 apt-get 출력 전체를 남긴다 (256KB 넘으면 뒤쪽 128KB만 남김)
const TOOL_LOG_FILE = path.join(DATA_DIR, 'tool-install.log');
function toolLogFile(text) {
  try {
    try { if (fs.statSync(TOOL_LOG_FILE).size > 256e3) fs.writeFileSync(TOOL_LOG_FILE, fs.readFileSync(TOOL_LOG_FILE, 'utf8').slice(-128e3)); } catch {}
    fs.appendFileSync(TOOL_LOG_FILE, text);
  } catch {}
}
function toolLog(line) {
  line = String(line);
  toolInstall.log.push(line.slice(0, 300)); toolInstall.log = toolInstall.log.slice(-40);
  toolLogFile(line + '\n');
}
function installKit(id, done) {
  const kit = TOOLKITS[id];
  const finishKit = () => { toolLogFile(`=== 끝: ${toolInstall.error || '성공'} (${new Date().toISOString()})\n\n`); if (done) done(!toolInstall.error); };
  toolInstall.kit = id; toolInstall.startedAt = Date.now(); toolInstall.log = []; toolInstall.error = '';
  toolLogFile(`=== ${new Date().toISOString()} ${id} 설치 시작 (uid ${process.getuid ? process.getuid() : '?'})\n`);
  // Termux에서 띄우면 LD_PRELOAD(termux-exec)가 /usr/bin/apt-get을 Termux의 apt로 바꿔 실행해 root 거부로 실패한다.
  // 그래서 env에서 빼고(childEnv), 우분투 로더로 우분투 apt-get을 직접 실행한다
  const termuxPre = /termux/.test(process.env.LD_PRELOAD || '');
  const env = { ...childEnv(), DEBIAN_FRONTEND: 'noninteractive' };
  const ldso = termuxPre ? ['/lib/ld-linux-aarch64.so.1', '/lib64/ld-linux-x86-64.so.2', '/lib/ld-linux-armhf.so.3'].find((f) => fs.existsSync(f)) : null;
  // 마지막 오류 줄(E: / W: / dpkg:)을 뽑아 사용자에게 보여 줄 이유로 쓴다
  const lastErr = () => { const l = [...toolInstall.log].reverse().find((s) => /^(E:|Err:|dpkg:|W:)/.test(s)); return l ? l.slice(0, 160) : ''; };
  const run = (args, next, soft) => {
    toolLog(`$ apt-get ${args.join(' ')}`);
    // stdin을 열어 두면 묻는 창에서 멈출 수 있어 닫아 둔다
    const p = ldso ? spawn(ldso, ['/usr/bin/apt-get', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('apt-get', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const feed = (b) => String(b).split('\n').filter(Boolean).forEach(toolLog);
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.on('error', (e) => { toolInstall.error = `apt-get을 실행하지 못했어요 (${e.code || e.message})`; toolInstall.kit = null; finishKit(); });
    p.on('close', (code) => {
      if (code !== 0 && soft) { toolLog(`(목록 새로고침이 실패했지만(종료 코드 ${code}) 지금 목록으로 설치를 이어서 해 볼게요)`); return next(); }
      if (code !== 0) { const why = lastErr(); toolInstall.error = `설치가 끝까지 되지 않았어요 (종료 코드 ${code}).${why ? ` 이유: ${why}` : ''} 인터넷 연결을 확인한 뒤 다시 눌러 주세요.`; toolInstall.kit = null; finishKit(); return; }
      next();
    });
  };
  // 목록 새로고침(update)은 실패해도 설치를 막지 않는다: 이미 있는 목록으로 받을 수 있는 경우가 많다
  run(['update'], () => run(['install', '-y', '--no-install-recommends', ...kit.apt], () => { toolLog('✅ 설치가 끝났어요'); toolInstall.kit = null; finishKit(); }), true);
}
// 기본 도구 자동 준비: 그림·문서 도구가 없으면 답변이 없는 틈에 조용히 설치한다 (영상·소리 도구는 필요할 때 설치 버튼으로).
// 폰 안의 우분투(root)에서만 하고, 실패하면 하루 동안은 다시 시도하지 않는다. 끄려면 data/no-auto-tools 파일을 만든다
const AUTO_KITS = ['image', 'docs'];
const AUTO_TOOLS_FILE = path.join(DATA_DIR, 'tools-auto.json');
function autoToolsOff() {
  if (fs.existsSync(path.join(DATA_DIR, 'no-auto-tools'))) return true;
  if (!(process.getuid && process.getuid() === 0) || !hasCmd('apt-get')) return true;
  try { if (Date.now() - JSON.parse(fs.readFileSync(AUTO_TOOLS_FILE, 'utf8')).failedAt < 24 * 3600 * 1000) return true; } catch { /* 기록이 없으면 시도 */ }
  return false;
}
function prepareDefaultKits() {
  if (toolInstall.kit || projectRuns.size || autoToolsOff()) return;
  const id = AUTO_KITS.find((k) => !kitInstalled(k));
  if (!id) return;
  toolLog(`처음 준비: ${TOOLKITS[id].name}를 설치해요`);
  installKit(id, (ok) => {
    if (!ok) { try { fs.writeFileSync(AUTO_TOOLS_FILE, JSON.stringify({ failedAt: Date.now() })); } catch { /* 기록 실패는 무시 */ } return; }
    setTimeout(prepareDefaultKits, 2000); // 다음 도구
  });
}
// 크루에게 알려 줄 사용법 (도구를 하나라도 설치했을 때만 덧붙인다)
function toolsPrompt() {
  const lines = ['이 폰에서는 파일을 만드는 프로그램을 직접 실행할 수 없고, 아래 한 가지 명령만 쓸 수 있어요.',
    `먼저 재료 파일(마크다운·CSV·SVG·JSON)을 이 폴더에 쓴 뒤 "${MAKE_CMD} <종류> <인자…>"를 실행하세요. 자세한 사용법은 "${MAKE_CMD} help"로 볼 수 있어요.`];
  const missing = [];
  const kit = (id, usage) => { if (kitInstalled(id)) lines.push(usage); else missing.push(id); };
  kit('docs', '- 문서: doc 글.md 결과.docx|pdf|html|pptx / sheet 표.csv 결과.xlsx');
  kit('image', '- 그림: image 그림.svg 결과.png [가로픽셀]');
  kit('media', '- 영상: video 결과.mp4 한장당초 소리파일또는- 사진1 사진2 … / 세로 릴스(1080x1920, 흐린 배경·전환·자막): reel 결과.mp4 한장당초 소리파일또는- 사진1 사진2 … [--text 자막.txt(사진마다 한 줄)] / 소리: audio 악보.json 결과.wav');
  kit('photo', '- 사진: photo 원본 결과.jpg|png|webp [--crop 1:1|4:5|9:16] [--resize 1080x1080] [--text 글자] [--mark 워터마크]  (아이폰 HEIC도 돼요. 위치정보는 지워요) / 모음: grid 결과.jpg 열수 사진1 사진2 … / QR: qr "주소나 글" 결과.png [칸크기]');
  lines.push('- 사주 계산(도구 설치 없이 항상 가능): saju 1990-05-15 14:30 남  (시각을 모르면 14:30 대신 모름, 여자는 여. 음력이면 날짜 뒤에 --lunar, 윤달이면 --lunar --leap. 옵션 --zasi jo|yaja --no-correction)');
  lines.push('- 서버 시험(항상 가능): serve --path / --path /api/주소 -- node server.js  (만든 웹 서버를 잠깐 켜서 응답을 확인하고 자동으로 꺼요. 시작명령은 node 파일 / npm start / npm run 이름 / python3 파일만 돼요. 앱이 PORT 환경변수를 안 쓰면 --port 번호를 붙여요. nohup·setsid·&로 서버를 뒤에 띄우지 마세요)');
  lines.push('- 계속 켜 두기(항상 가능): app start [--port 8080] -- node server.js / app stop / app status / app log / app restart  (사용자가 폰 브라우저에서 계속 쓰고 싶어 할 때. 감자알이 맡아서 대화와 상관없이 켜 두고, 이 명령은 바로 끝나요. 코드를 고친 뒤에는 app restart. 한 방에 하나, 폰 전체에 3개까지)');
  lines.push('만든 파일은 이 크루의 "결과물"에 자동으로 보여요.');
  lines.push('',
    '[⏰ 예약된 일 — 이 감자 채팅에는 예약 기능이 있어요. 이 단락은 이 대화의 앞부분보다 우선이에요]',
    '이 기능은 최근에 생겼어요. 이 대화에서 전에 "예약은 못 한다", "먼저 말을 걸 수 없다"고 답한 적이 있어도 그건 이제 틀린 답이에요. 지금은 예약할 수 있으니 그렇게 답하지 마세요.',
    '사용자가 "3분 뒤에", "오후 3시에", "내일 아침", "매일 9시에", "평일마다"처럼 나중이나 정해진 때에 할 일을 맡기면, 반드시 아래 schedule 명령으로 등록하세요. 그러면 감자알이 그 시각에 이 방의 크루(당신)에게 그 일을 맡겨요.',
    '"먼저 말을 걸 수 없다", "예약 기능이 없다", "폰 알람을 맞추라"고 답하지 마세요. sleep 등으로 기다리지도 마세요. CronCreate·ScheduleWakeup 같은 내장 예약 도구는 이 채팅에서 울리지 않으니 쓰지 말고 schedule 명령만 쓰세요. 감자 코드를 찾아보지 말고 이 안내대로 바로 쓰세요.',
    '빠진 정보(지역·주제 등)가 있으면 먼저 등록하고, 맡길 일에 "정보가 없으면 ○○ 기준으로"처럼 적어 두거나 카드와 함께 한 번만 물어보세요.',
    `- 한 번만: ${MAKE_CMD} schedule add --in 3분 --title "짧은 이름" -- "맡길 일"   (--in 2시간 / 1시간30분, 또는 --at 14:20 / --at "내일 09:00" / --at "2026-12-25 09:00". --at 시각이 지났으면 내일)`,
    `- 반복: ${MAKE_CMD} schedule add --time 09:00 --days 매일|평일|주말|월,수,금 --title "짧은 이름" -- "맡길 일"`,
    '  맡길 일은 꼭 큰따옴표로 감싸고, 그 안에 $ ` \\ 는 쓰지 마세요. 따옴표 밖에 괄호·; 같은 기호가 있으면 안전 검사에 막혀요.',
    '  기본은 결과를 확인 카드로 받는 방식이에요. 확인이 필요 없는 일이면 --no-confirm. 등록하면 화면에 "등록할까요?" 카드가 뜨고 사용자가 눌러야 등록돼요. 사용자에게는 "아래 카드에서 등록을 눌러 주세요"라고만 짧게 알려 주세요.',
    `- 보기·지우기: ${MAKE_CMD} schedule list / schedule remove 번호`,
    `- 확인 카드: ${MAKE_CMD} review --title 제목 --text 본문.md|"글" [사진·영상 파일…]  게시·발송할 글과 파일을 사용자에게 확인받을 때. 확정 전에는 아무 데도 올리지 마세요. 예약된 일로 결과를 만들었으면 꼭 마지막에 써요.`,
    `  유튜브·인스타에 올릴 영상이면 --to youtube,instagram 을 붙이세요 (영상 mp4 하나, 인스타는 릴스만). 사용자가 확정하면 감자알이 직접 올려요. 제목은 유튜브 제목, 글은 설명·캡션이 돼요. 크루가 직접 올리지 마세요.`);
  if (missing.length) {
    lines.push(`아직 설치되지 않은 도구: ${missing.map((id) => `${TOOLKITS[id].name}(${id})`).join(', ')}. 이 중 하나가 꼭 필요한 일이면 쓰려고 하지 말고, 답변 맨 끝에 정확히 [[gamja-install:도구id]] 한 줄만 쓰세요. 예: [[gamja-install:image]]. 그러면 화면에 "설치하고 이어서 하기" 버튼이 나와요. 사용자에게는 "이 일에는 OO 도구가 필요해요. 아래 버튼을 누르면 설치하고 이어서 할게요"라고 쉬운 말로 한 문장만 설명하세요.`);
  }
  return lines.join('\n');
}
const INSTALL_MARK = /\s*\[\[gamja-install:(docs|image|media|git|photo)\]\]\s*/g;

// ---------- 🔐 막힌 명령 허용 ----------
// 크루가 허용 목록에 없는 Bash 명령을 쓰려다 막히면 화면에 카드를 보여 주고, 사용자가 이번만/항상/허용 안 함을 고른다.
// - 허용 목록은 크루 폴더가 아니라 data/permissions.json에 둔다 (크루가 자기 폴더의 설정을 고쳐 스스로 권한을 올리지 못하게)
// - 화면은 명령 글자를 보내지 않고 카드 번호(id)만 보낸다. 감자알이 기록해 둔 막힌 명령에서만 허용할 수 있다
// - 위험한 명령, 여러 명령이 이어진 명령, 비밀 파일을 건드리는 명령은 어디서든 허용할 수 없다
// ---------- 🟢 감자알 상태 점등 (화면 위쪽의 C·N 동그라미) ----------
// C(CPU): 폰이 잠들어 감자알이 멈추지 않고 계속 일하는지. 1초마다 깨는 타이머가 제때 깨어났는지 본다.
//   폰이 절전으로 CPU를 재우면 타이머가 한꺼번에 늦어지므로, 최근 1분 안에 4초 넘게 멈춘 적이 없으면 켜짐
// N(네트워크): 이 폰에서 밖으로 나가는 네트워크 길(와이파이 등)이 있는지. 패킷은 보내지 않고 길만 확인한다
const HB = { last: Date.now(), gaps: [], net: true };
setInterval(() => {
  const now = Date.now();
  HB.gaps.push([now, now - HB.last - 1000]);
  HB.last = now;
  while (HB.gaps.length && HB.gaps[0][0] < now - 60000) HB.gaps.shift();
}, 1000).unref();
function checkNetRoute() {
  let done = false;
  const fin = (ok) => { if (!done) { done = true; HB.net = ok; } };
  try {
    const s = require('dgram').createSocket('udp4');
    s.on('error', () => { try { s.close(); } catch {} fin(false); });
    s.connect(53, '1.1.1.1', () => {
      let ip = '';
      try { ip = s.address().address; } catch {}
      try { s.close(); } catch {}
      fin(!!ip && ip !== '0.0.0.0' && !ip.startsWith('127.'));
    });
  } catch { fin(false); }
}
checkNetRoute();
setInterval(checkNetRoute, 5000).unref();
function sysHealth() {
  const now = Date.now();
  const worst = Math.max(0, now - HB.last - 1000, ...HB.gaps.map((g) => g[1]));
  return { cpu: worst < 3000, net: HB.net, lag: Math.round(worst) };
}
const PERM_FILE = path.join(DATA_DIR, 'permissions.json');
let perms = {}; // { 크루: [{ rule, cmd, ts }] }
let permsDiskLocked = false; // 손상된 원본을 보존하지 못했을 때: 디스크의 원본을 건드리지 않는다 (메모리에서만 빈 규칙)
const PERM_MIG_FILE = path.join(DATA_DIR, 'perm-migration.json'); // 예전 "항상 허용" 규칙을 백업하고 초기화했다는 표식
function fsyncPath(p) { // 파일·폴더를 디스크에 확정한다 (지원 안 되는 환경이면 false)
  try { const fd = fs.openSync(p, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } return true; } catch { return false; }
}
function writeFileAtomic(file, data, mode) { // 임시 이름에 쓰고 fsync → rename → 폴더 fsync
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data, mode ? { mode } : undefined);
  fsyncPath(tmp);
  fs.renameSync(tmp, file);
  fsyncPath(path.dirname(file));
}
function copyBytesVerified(src, dst) { // 원본 바이트를 그대로 복사하고, 같은지 확인한 뒤에만 성공으로 본다
  if (TM.env('FAIL') === 'perm-backup') throw new Error('테스트: 백업 실패'); // 테스트 인스턴스에서만 켜는 실패 주입
  const buf = fs.readFileSync(src);
  fs.writeFileSync(dst, buf, { mode: 0o600 });
  fsyncPath(dst);
  fsyncPath(path.dirname(dst));
  if (!fs.readFileSync(dst).equals(buf)) throw new Error('백업이 원본과 달라요');
  return buf;
}
const permStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
function countPermRules(o) { return Object.values(o || {}).reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0); }
// 시작할 때 한 번: 예전 규칙이 있으면 원본 그대로 백업 → (검증되면) 활성 규칙 비우기. 백업이 안 되면 아무것도 바꾸지 않는다
function loadPerms() {
  if (!fs.existsSync(PERM_FILE)) return;
  let parsed = null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(PERM_FILE));
    const o = JSON.parse(text);
    if (o && typeof o === 'object' && !Array.isArray(o)) parsed = o;
  } catch { /* 손상 */ }
  if (!parsed) { // 손상: 원본 바이트를 따로 보존한 뒤에만 빈 규칙으로 시작한다
    try {
      const bak = path.join(DATA_DIR, `permissions.corrupt-${permStamp()}.json`);
      copyBytesVerified(PERM_FILE, bak);
      perms = {};
      writeFileAtomic(PERM_FILE, '{}\n');
      console.error('권한 파일이 손상돼 있어서 원본을 보존하고 비웠어요:', path.basename(bak));
    } catch (e) {
      perms = {}; permsDiskLocked = true; // 보존 실패: 원본은 그대로 두고 메모리에서만 빈 규칙 (허용 0 = 더 안전)
      console.error('권한 파일이 손상됐는데 원본을 보존하지 못해 그대로 두었어요:', e.message);
    }
    return;
  }
  const count = countPermRules(parsed);
  let mig = null;
  try { mig = JSON.parse(fs.readFileSync(PERM_MIG_FILE, 'utf8')); } catch { /* 없음 */ }
  if (!count || (mig && mig.done)) { perms = parsed; return; }
  try {
    const bak = path.join(DATA_DIR, `permissions.backup-${permStamp()}.json`);
    copyBytesVerified(PERM_FILE, bak); // 검증된 백업이 있어야만 다음으로
    perms = {};
    writeFileAtomic(PERM_FILE, '{}\n');
    writeFileAtomic(PERM_MIG_FILE, JSON.stringify({ done: true, at: Date.now(), count, backupFile: path.basename(bak), notified: false }, null, 2));
    console.log(`예전 "항상 허용" 규칙 ${count}개를 백업하고 초기화했어요:`, path.basename(bak));
  } catch (e) {
    perms = parsed; // 백업 실패: 초기화하지 않고 원래 규칙을 그대로 쓴다
    console.error('권한 백업에 실패해서 초기화하지 않았어요:', e.message);
  }
}
loadPerms();
function savePerms() {
  if (permsDiskLocked) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomic(PERM_FILE, JSON.stringify(perms, null, 2));
}
// 가장 최근 백업을 활성 규칙으로 되돌린다 (되돌리기 전 현재 상태도 원본 그대로 백업해 둔다)
function restorePermBackup() {
  const files = fs.readdirSync(DATA_DIR).filter((f) => /^permissions\.backup-[\w-]+\.json$/.test(f) && !f.includes('prerestore')).sort();
  if (!files.length) throw new Error('되돌릴 백업이 없어요');
  const src = path.join(DATA_DIR, files[files.length - 1]);
  const st = fs.lstatSync(src); // 심볼릭 링크·특수 파일은 되돌리기 대상으로 쓰지 않는다
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('백업 파일이 일반 파일이 아니라서 되돌릴 수 없어요');
  const o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(src)));
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('백업 파일이 올바르지 않아요');
  const bad = validatePermData(o);
  if (bad) throw new Error(`백업 내용이 올바르지 않아서 아무것도 되돌리지 않았어요: ${bad}`);
  if (fs.existsSync(PERM_FILE)) copyBytesVerified(PERM_FILE, path.join(DATA_DIR, `permissions.backup-${permStamp()}-prerestore.json`));
  permsDiskLocked = false;
  perms = o;
  writeFileAtomic(PERM_FILE, JSON.stringify(perms, null, 2));
  return { file: files[files.length - 1], count: countPermRules(perms) };
}
const permOnce = new Map(); // 크루 -> { rules, until } 이번만 허용: 다음 한 번의 실행에만 쓰고 지운다
// 크루 생명주기: 만들기·삭제·이름 변경·복구·가져오기에서 그 이름의 규칙을 비운다 (이름이 같아도 이어받지 않는다)
function clearCrewPerms(...names) {
  let changed = false;
  for (const n of names) {
    if (typeof n !== 'string' || !n) continue;
    permOnce.delete(n);
    if (Object.prototype.hasOwnProperty.call(perms, n)) { delete perms[n]; changed = true; }
  }
  if (changed) { try { savePerms(); } catch (e) { console.error('권한 정리 저장 실패:', e.message); } }
}
const PERM_MAX_RULES = 100;
// 위험 수준 규칙은 tools/perm-policy.js에 있다 (Claude의 실행 전 훅 tools/perm-hook.js와 같은 규칙을 쓰려고)
//   안전=묻지 않고 실행 / 주의=허용 카드로 물음 / 위험=카드 없이 조용히 차단
const { PERM_CRITICAL, PERM_SECRET, PERM_NET, screenComplex, tier: permTier } = require('./tools/perm-policy');
// 되돌릴 권한 데이터의 모양과 내용을 검사한다. 문제가 있으면 이유(문자열)를, 괜찮으면 null을 돌려준다. 하나라도 이상하면 전체를 거절한다 (일부만 되돌리지 않는다)
function validatePermData(o) {
  const crews = Object.keys(o);
  if (crews.length > 1000) return '크루가 너무 많아요';
  for (const crew of crews) {
    if (!crew || crew.length > 200 || ['__proto__', 'constructor', 'prototype'].includes(crew)) return `크루 이름이 올바르지 않아요 (${crew.slice(0, 30)})`;
    const list = o[crew];
    if (!Array.isArray(list)) return `"${crew}"의 규칙이 목록이 아니에요`;
    if (list.length > PERM_MAX_RULES) return `"${crew}"의 규칙이 ${PERM_MAX_RULES}개를 넘어요`;
    for (const x of list) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return `"${crew}"에 올바르지 않은 규칙이 있어요`;
      if (typeof x.rule !== 'string' || !x.rule || x.rule.length > 300) return `"${crew}"의 규칙 글자가 올바르지 않아요`;
      if ('cmd' in x && (typeof x.cmd !== 'string' || x.cmd.length > 4000)) return `"${crew}"의 명령 기록이 올바르지 않아요`;
      if ('ts' in x && (typeof x.ts !== 'number' || !Number.isFinite(x.ts))) return `"${crew}"의 시각 값이 올바르지 않아요`;
      if (/[\u0000-\u001f\u007f]/.test(x.rule)) return `"${crew}"의 규칙에 제어 문자가 있어요`;
      const m = x.rule.match(/^Bash\(([\s\S]*)\)$/);
      if (!m) return `"${crew}"의 규칙 모양이 올바르지 않아요 (${x.rule.slice(0, 40)})`;
      const inner = m[1].replace(/:\*$/, '').trim();
      if (!inner || inner === '*') return `"${crew}"의 규칙이 너무 넓어요 (${x.rule.slice(0, 40)})`;
      const prog = inner.split(/\s+/)[0].replace(/^.*\//, '');
      if (/:\*$/.test(m[1]) && PERM_EXACT.has(prog)) return `"${crew}"의 규칙이 너무 넓어요 (${x.rule.slice(0, 40)})`;
      if (permTier(inner, [__dirname, DATA_DIR]).tier === 'danger') return `"${crew}"의 규칙이 지금 권한 정책에서 허용하지 않는 모양이에요 (${x.rule.slice(0, 40)})`;
    }
  }
  return null;
}
// 권한을 바꾸는 요청이 다른 사이트에서 온 것인지 한 번 더 확인한다 (Origin이 있으면 Host와 같아야 한다. 화면의 요청은 늘 같은 주소라 통과한다)
function sameOriginReq(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const o = req.headers.origin;
  if (o === undefined) return true;
  let oh;
  try { oh = new URL(String(o)).host.toLowerCase(); } catch { return false; }
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  return !!host && oh === host;
}
// 채팅 zip 가져오기 흐름 (검사·미리보기·설치). 실제 일은 tools/import-flow.js에서 한다
const { kindOfRequest } = require('./tools/activity');
const importFlow = require('./tools/import-flow').createImportFlow({
  DATA_DIR, ROOMS_DIR, CREWS_DIR, CONV_DIR, UI_FILE, ROLES, MAX_MESSAGES, GH_SECRET, COOKIE,
  dropConvCache: (rid) => convCache.delete(rid),
  send, readBody, parseCookies, sameOriginReq, writeFileAtomic, listProjects, convFile, loadConv, saveConv,
  clearCrewPerms, askOnce, running,
  saveUi: () => saveUi(), getUi: () => uiState, getSettings: () => settings,
});
isQuarantinedName = importFlow.isQuarantined;
// 점검 모드(tools/maintenance.js)와 진행 중인 작업 표(tools/activity.js). 재시작·교체 전에 새 작업을 막고 기존 작업이 끝나길 기다리는 데 쓴다
const maint = require('./tools/maintenance').createMaintenance(DATA_DIR);
const activity = require('./tools/activity').createActivity({
  chatRuns: () => [...projectRuns.entries()].map(([room, r]) => ({ room, group: !!r.group, since: r.since })),
  liveChildren: () => running.size,
  exportBusy: () => ({ building: exportLocks.size, downloading: [...exportJobs.values()].filter((j) => j.downloading > 0).length }),
  importBusy: () => importFlow.busy(),
});
const ACTIVITY_FILE = path.join(DATA_DIR, 'activity-state.json');
// 점검 중에만: 작업 현황을 0.5초마다 파일로 남긴다 (배포 도구가 "다 끝났는지"를 읽는다). 점검이 풀리면 파일을 지운다.
// 파일에는 pid·시각이 있어서, 감자알이 죽었거나 멈춘 뒤의 낡은 파일은 도구가 믿지 않는다
function writeActivityState() {
  try {
    const m = maint.state();
    if (!m.on) { fs.rmSync(ACTIVITY_FILE, { force: true }); return; }
    const snap = activity.snapshot();
    writeFileAtomic(ACTIVITY_FILE, JSON.stringify({ v: 1, pid: process.pid, boot: BOOT_ID, hash: RUNNING_HASH, updatedAt: Date.now(), maintenance: { on: true, corrupt: m.corrupt, since: m.since, allowRooms: m.allowRooms || [] }, total: snap.total, by: snap.by, items: snap.items.slice(0, 50) }));
  } catch (e) { console.error('작업 현황 기록 실패:', e.message); }
}
const PERM_HOOK_CMD = `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(__dirname, 'tools', 'perm-hook.js'))} ${JSON.stringify(__dirname)} ${JSON.stringify(DATA_DIR)}`;
const PERM_HOOK_SETTINGS = (allowAll) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|WebSearch|WebFetch', hooks: [{ type: 'command', command: allowAll ? PERM_HOOK_CMD + " --allow-all" : PERM_HOOK_CMD, timeout: 10 }] }] } });
// ---------- Codex 크루 (크루 설정 › 두뇌: Codex) ----------
// Codex의 샌드박스는 proot에서 켜지지 않아 끄고(danger-full-access), 같은 훅(perm-hook.js --codex)으로 감자의 3단계 안전장치를 건다.
// 훅은 -c로 그때그때 넣고, 신뢰 확인은 --dangerously-bypass-hook-trust로 넘긴다 (그 안내가 error 항목으로 두 번 오는데 무시한다)
const CODEX_HOOK = (allowAll) => `hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command=${JSON.stringify(PERM_HOOK_CMD + ' --codex' + (allowAll ? ' --allow-all' : ''))},timeout=15}]}]`;
// ---------- 채팅방 참여자의 두뇌 ----------
// 크루는 지침만 갖는다. 두뇌(Claude/Codex)·생각 깊이·대화명은 방의 참여자(conv.agent)가 갖는다.
// conv.agent = { brain, model?, effort?, nick?, since? }. since(첫 메시지를 보낸 시각)가 있으면 그 방의 두뇌는 더 바꾸지 않는다.
// model·effort가 비면 더보기 › AI의 그 두뇌 기본값을 따른다
const BRAINS = ['claude', 'codex'];
const AGENT_FIELDS = ['brain', 'model', 'effort', 'cxModel', 'cxEffort']; // 예전 크루 설정(projectConf)에 있던 두뇌 항목
// 예전 크루 설정의 두뇌를 참여자 모양으로 (옮기기 전의 방, 옮기는 중에만 쓴다)
function legacyAgent(crew) {
  const c = projectConf[crew] || {};
  // 크루 설정이 없으면 Claude. 단 Claude가 설치되지 않았고 Codex가 연결돼 있으면 Codex로 시작한다
  const codex = c.brain === 'codex' || (!c.brain && !claudeAvailable() && codexReady());
  const a = { brain: codex ? 'codex' : 'claude' };
  const model = codex ? c.cxModel : c.model, effort = codex ? c.cxEffort : c.effort;
  if (model) a.model = String(model);
  if (effort) a.effort = String(effort);
  return a;
}
const agentOk = (a) => !!a && typeof a === 'object' && BRAINS.includes(a.brain);
function publicAgent(conv) {
  const a = conv && conv.agent;
  if (!agentOk(a)) return null;
  return { brain: a.brain, model: a.model || '', effort: a.effort || '', nick: a.nick || '', locked: !!a.since };
}
const codexReady = () => codexInstalled() && codexAccount().ok;
// 이 방의 두뇌: 정한 방은 그 두뇌, 아직 안 정한 방은 Claude로 본다 (압축·대화 길이 표시용)
function roomBrain(project) {
  let conv = null;
  try { conv = fs.existsSync(convFile(project)) ? peekConv(project) : null; } catch { /* 격리된 방 */ }
  return agentOk(conv && conv.agent) ? conv.agent.brain : 'claude';
}
// 대화명: 앞뒤 공백·줄바꿈·제어 문자를 빼고 30자까지. @로 부르므로 공백과 @는 쓰지 않는다
function cleanNick(v) {
  return String(v || '').replace(/[\u0000-\u001f\u007f@\s]/g, '').slice(0, 30);
}
// 시작할 때 한 번: 예전 크루 설정의 두뇌·모델·생각 깊이를 그 크루의 방들(대화가 있는 방)로 옮기고, 크루 설정에서는 지운다
function migrateCrewBrains() {
  const has = (k) => projectConf[k] && AGENT_FIELDS.some((f) => projectConf[k][f]);
  if (!Object.keys(projectConf).some(has) && !fs.existsSync(CONV_DIR)) return;
  const rids = new Set();
  try {
    for (const crew of ['', ...listProjects()]) {
      rids.add(crew);
      for (const r of roomFilesOf(crew)) rids.add(r.rid);
    }
  } catch (e) { console.error('두뇌 옮기기: 방 목록을 읽지 못했어요:', e.message); return; }
  // 첫 버전은 크루 설정을 읽기 전에 옮겨서 모든 방이 '빈 Claude'로 고정됐다.
  // 크루 설정에 옛 항목이 아직 남아 있으면(=제대로 옮긴 적 없음) 그런 방은 다시 옮긴다.
  const legacyLeft = Object.keys(projectConf).some(has);
  const bareClaude = (a) => a.brain === 'claude' && Object.keys(a).every((k) => k === 'brain' || k === 'since');
  let moved = 0;
  for (const rid of rids) {
    try {
      if (!fs.existsSync(convFile(rid))) continue;
      const conv = peekConv(rid);
      if (!conv) continue;
      if (agentOk(conv.agent) && !(legacyLeft && bareClaude(conv.agent))) continue;
      if (!(conv.messages || []).some((m) => m.role === 'user' || m.role === 'bot')) continue;
      if (Array.isArray(conv.participants) && conv.participants.length > 1) continue; // 그룹 방은 아직 쓰지 않는다
      const crew = typeof conv.crew === 'string' && rid.startsWith('@') ? conv.crew : crewOf(rid);
      conv.agent = { ...legacyAgent(crew), since: (conv.agent && conv.agent.since) || conv.updatedAt || Date.now() };
      if (saveConv(rid)) moved++;
    } catch (e) { console.error(`두뇌 옮기기 실패(${rid}):`, e.message); }
  }
  let stripped = false;
  for (const k of Object.keys(projectConf)) {
    if (!has(k)) continue;
    for (const f of AGENT_FIELDS) delete projectConf[k][f];
    stripped = true;
  }
  if (stripped) saveProjectConf();
  if (moved || stripped) console.log(`크루의 두뇌 설정을 채팅방으로 옮겼어요: 방 ${moved}개`);
}
// 시작할 때 한 번: 대화명이 없거나 크루 이름 그대로인 방(두 글자 대화명이 생기기 전에 만든 방)에 두 글자 대화명을 붙인다.
// 화면의 두 줄(대화명 / 크루 · 두뇌)에 크루 이름이 겹쳐 보이지 않게. 한 번 하고 나면 표식을 남겨 다시 하지 않는다
const NICK_MIG_FILE = path.join(DATA_DIR, 'nick-migration.json');
function migrateNicks() {
  if (fs.existsSync(NICK_MIG_FILE) || !fs.existsSync(CONV_DIR)) return;
  const rids = new Set();
  try {
    for (const crew of ['', ...listProjects()]) {
      rids.add(crew);
      for (const r of roomFilesOf(crew)) rids.add(r.rid);
    }
  } catch (e) { console.error('대화명 붙이기: 방 목록을 읽지 못했어요:', e.message); return; }
  const norm = (v) => String(v || '').replace(/[\s@]/g, '').toLowerCase();
  const crewNames = (crew) => {
    const n = norm(crew), t = norm(String(crew || '').replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, ''));
    return [n, t];
  };
  const isCrewNick = (nick, crew) => !nick || crewNames(crew).some((c) => c && norm(nick).replace(/\d+$/, '') === c);
  let fixed = 0, failed = false;
  for (const rid of rids) {
    try {
      if (!fs.existsSync(convFile(rid))) continue;
      const conv = peekConv(rid);
      if (!conv) continue;
      let changed = false;
      if (Array.isArray(conv.members) && conv.members.length) {
        for (const m of conv.members) {
          if (!isCrewNick(m.nick, m.crew)) continue;
          m.nick = uniqueNick(conv, randomNick(conv), m.id);
          changed = true;
        }
        if (changed) syncLeader(conv);
        const l = leaderOf(conv);
        if (l && agentOk(conv.agent) && conv.agent.nick !== l.nick) { conv.agent.nick = l.nick; changed = true; }
      } else if (agentOk(conv.agent)) {
        const crew = typeof conv.crew === 'string' && rid.startsWith('@') ? conv.crew : crewOf(rid);
        if (isCrewNick(conv.agent.nick, crew)) { conv.agent.nick = randomNick(conv); changed = true; }
      }
      if (changed) { if (saveConv(rid)) fixed++; else failed = true; }
    } catch (e) { failed = true; console.error(`대화명 붙이기 실패(${rid}):`, e.message); }
  }
  if (!failed) { try { fs.writeFileSync(NICK_MIG_FILE, JSON.stringify({ at: Date.now(), fixed })); } catch { /* 다음에 다시 */ } }
  if (fixed) console.log(`예전 채팅방에 두 글자 대화명을 붙였어요: 방 ${fixed}개`);
}
// Codex가 받아 둔 모델 목록 (~/.codex/models_cache.json). 목록에 보이는 것(visibility: list)만
function codexModels() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(CODEX_HOME, 'models_cache.json'), 'utf8'));
    return (d.models || []).filter((m) => m && m.slug && m.visibility === 'list').map((m) => ({
      id: String(m.slug), name: String(m.display_name || m.slug), desc: String(m.description || '').slice(0, 120),
      efforts: (m.supported_reasoning_levels || []).map((x) => String((x && x.effort) || x || '')).filter((x) => /^[a-z]{1,12}$/.test(x)),
      defEffort: /^[a-z]{1,12}$/.test(String(m.default_reasoning_level || '')) ? String(m.default_reasoning_level) : '',
    }));
  } catch { return []; }
}
// 훅이 남긴 기록(blocked: 막은 명령, denied: 허용 카드로 물을 명령)을 읽고 지운다
function takeHookLog(kind, sid) {
  const f = path.join(DATA_DIR, kind, `${String(sid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)}.jsonl`);
  try {
    const rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && x.cmd);
    fs.unlinkSync(f);
    return rows;
  } catch { return []; }
}
// Codex가 실행한 명령은 "/bin/bash -lc '...'"로 감싸여 오니 안쪽만 보여 준다
function codexShownCmd(c) {
  const m = /^\S*\/(?:ba)?sh -lc '([\s\S]*)'$/.exec(String(c || ''));
  return m ? m[1].replace(/'\\''/g, "'") : String(c || '');
}
// 아무 코드나 돌릴 수 있는 프로그램: "항상 허용"도 그 명령 그대로만 (인자가 달라지면 다시 묻는다)
const PERM_EXACT = new Set(['node', 'nodejs', 'python', 'python3', 'bash', 'sh', 'zsh', 'perl', 'ruby', 'php', 'deno', 'bun', 'awk', 'gawk', 'find', 'xargs', 'env', 'time', 'timeout', 'watch', 'script', 'docker', 'make', 'sed', 'tar', 'unzip']);
const PERM_SUBCMD = new Set(['git', 'gh', 'cargo', 'go', 'systemctl']);
const PERM_READ = new Set(['ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'du', 'df', 'pwd', 'echo', 'printf', 'date', 'which', 'whereis', 'file', 'stat', 'tree', 'sort', 'uniq', 'diff', 'cmp', 'cut', 'tr', 'basename', 'dirname', 'realpath', 'readlink', 'id', 'whoami', 'uname', 'hostname', 'true', 'false', 'test']);
const PERM_WRITE = new Set(['mkdir', 'touch', 'cp', 'mv', 'chmod', 'rm', 'rmdir', 'tee', 'truncate', 'install', 'ln', 'zip', 'gzip', 'gunzip', 'bzip2', '7z', 'sed', 'tar', 'unzip']);
// 명령 하나를 살펴서 { risk, once, always, rule }을 돌려준다. risk: read | write | run | net | critical | complex
// 이어진 명령(&&, ;, |, 여러 줄 등)을 살핀다: 위험한 프로그램·비밀 파일이 하나라도 있으면 허용할 수 없다
// (screenComplex는 tools/perm-policy.js에서 가져온다)
// "항상 허용"은 어떤 명령에도 주지 않는다 (always는 늘 false). 이어진 명령은 direct: 허용하면 감자알이 그대로 실행하고 결과를 크루에게 전한다
function classifyCommand(cmd) {
  const text = String(cmd || '').trim();
  const none = { risk: 'complex', once: false, always: false, rule: '', onceRule: '', prog: '' };
  if (!text || text.length > 2000) return none;
  if (/[;&|`<>\n\r()*]|\$[({]/.test(text)) return screenComplex(text) ? { ...none, once: true, direct: true } : { ...none, risk: 'critical' };
  if (text.length > 400) return none;
  const tok = text.split(/\s+/);
  const prog = tok[0].replace(/^.*\//, '');
  const base = { ...none, prog };
  if (PERM_SECRET.test(text) || PERM_CRITICAL.has(prog)) return { ...base, risk: 'critical' };
  if (prog === 'rm' && /(^|\s)(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--no-preserve-root)(\s|$)/.test(text)) return { ...base, risk: 'critical' };
  if (prog === 'chmod' && /(\s-[a-zA-Z]*R|777|a\+rwx)/.test(text)) return { ...base, risk: 'critical' };
  const exactOnly = PERM_EXACT.has(prog);
  const sub = PERM_SUBCMD.has(prog) && tok[1] && !tok[1].startsWith('-') ? ` ${tok[1]}` : '';
  const rule = exactOnly ? `Bash(${text})` : `Bash(${tok[0]}${sub}:*)`; // 항상 허용에 쓰는 규칙 (좁게)
  const onceRule = `Bash(${text})`; // 이번만 허용은 이 명령 그대로만
  const b2 = { ...base, rule, onceRule };
  if (PERM_NET.has(prog)) return { ...b2, risk: 'net', once: true };
  if (PERM_READ.has(prog)) return { ...b2, risk: 'read', once: true };
  if (PERM_WRITE.has(prog)) return { ...b2, risk: 'write', once: true };
  return { ...b2, risk: 'run', once: true };
}
// 허용한 이어진 명령을 감자알이 직접 실행한다 (2분 제한, 결과는 앞뒤만 남긴다)
function runApproved(cmd, cwd) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const add = (d) => { if (out.length < 40000) out += d.toString('utf8'); };
    let child;
    try { child = spawn('bash', ['-c', cmd], { cwd, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ code: -1, out: String(e.message) }); }
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const fin = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out: out.length > 6000 ? `${out.slice(0, 3000)}\n…(중간 생략)…\n${out.slice(-3000)}` : out });
    };
    const timer = setTimeout(() => { out += '\n(2분이 지나 멈췄어요)'; try { child.kill('SIGKILL'); } catch {} }, 120000);
    child.on('error', (e) => { out += String(e.message); fin(-1); });
    child.on('close', (code) => fin(code));
  });
}
const permResults = new Map(); // 프로젝트 -> 감자알이 대신 실행한 결과 글 (다음 메시지에 붙여 크루에게 전한다)
// 허용 카드가 뜬 명령을 기록한다 (자주 걸리는데 안전한 명령을 찾아 규칙을 고치려고). 1MB가 넘으면 .old로 넘기고 새로 쓴다
const PERM_LOG = path.join(DATA_DIR, 'perm-cards.jsonl');
const PERF_LOG = path.join(DATA_DIR, 'perf.jsonl'); // 걸린 시간 기록 (/api/perf)
function logPermCard(cmd, cwd, inApp) {
  try {
    try { if (fs.statSync(PERM_LOG).size > 1024 * 1024) fs.renameSync(PERM_LOG, PERM_LOG + '.old'); } catch {}
    const why = permTier(cmd, inApp ? [] : [__dirname, DATA_DIR]).why;
    fs.appendFileSync(PERM_LOG, JSON.stringify({ ts: new Date().toISOString(), cwd: String(cwd || ''), cmd: cmd.slice(0, 500), why }) + '\n');
  } catch { /* 기록 실패는 무시 */ }
}
// 막힌 Bash 명령 → 화면에 보여 줄 카드 (최대 3개, 같은 명령은 한 번만)
function deniedCards(denials, cwd) {
  const out = [];
  const inApp = !!cwd && (cwd === __dirname || String(cwd).startsWith(__dirname + path.sep));
  for (const d of denials || []) {
    if (d.tool_name !== 'Bash' || !d.tool_input || !d.tool_input.command) continue;
    const cmd = String(d.tool_input.command).trim().slice(0, 2001);
    if (out.some((x) => x.cmd === cmd)) continue;
    if (permTier(cmd, inApp ? [] : [__dirname, DATA_DIR]).tier === 'danger') continue; // 위험한 명령은 카드 없이 조용히 막는다
    const c = classifyCommand(cmd);
    out.push({ id: crypto.randomBytes(6).toString('hex'), cmd, risk: c.risk, once: c.once, always: c.always });
    logPermCard(cmd, cwd, inApp);
    if (out.length >= 3) break;
  }
  return out;
}
// 이번 실행에 더할 허용 규칙: 이 크루가 "항상 허용"한 것 + (있으면) "이번만 허용"한 것 한 번
function permRulesFor(crew) {
  const once = permOnce.get(crew);
  permOnce.delete(crew);
  return [...(perms[crew] || []).map((x) => x.rule), ...(once && once.until > Date.now() ? once.rules : [])];
}
// 감자 톡톡은 ~/projects 전체가 작업 위치라서, 만든 파일이 여기저기 흩어지지 않게 한 폴더로 모은다
const roomDirPrompt = (crewDir, guide) => '이 채팅방은 자기만의 작업 폴더(지금 폴더)를 써요. 이 방에서 만드는 파일은 지금 폴더 안에만 저장하세요. 그래야 다른 채팅방의 결과물과 섞이지 않고, 화면 위쪽 👀 결과물에는 이 방에서 만든 것만 보여요.' +
  (crewDir ? ` 이 크루의 폴더(${crewDir})에는 크루의 지침과 자료가 있어요. 읽어서 참고하는 건 자유지만, 그 폴더의 파일을 고치는 건 사용자가 따로 부탁할 때만 하세요.` : '') +
  (guide ? `\n[이 크루의 지침 — 그대로 따르세요]\n${guide}` : '');
const TALK_ROOM_PROMPT = '지금은 특정 크루가 아닌 감자쑥쑥 대화예요. 이 채팅방은 자기만의 작업 폴더(지금 폴더)를 써요. 사용자가 문서·그림·웹페이지·표 같은 파일을 만들어 달라고 하면 반드시 지금 폴더 안에만 저장하세요. 그 밖의 폴더(다른 채팅방, 크루 폴더, gamja 등)의 파일은 고치거나 만들지 마세요. 만든 뒤에는 "화면 위쪽 👀 결과물에서 볼 수 있어요"라고 알려 주세요. 오래 걸리고 깊은 작업(홈페이지 개발, 사주 풀이 등)이면 그 일에 맞는 크루를 크루 탭에서 만들거나 골라 이어서 하라고 추천하세요.';
// 크루 만들기 도우미: 대화로 크루를 함께 설계하고, 초안은 ```gamja-crew 코드 블록(JSON)으로 낸다. 화면이 그 블록을 크루 카드로 그리고,
// 사용자가 카드의 [이 크루 만들기] → 확인 화면에서 직접 추가한다 (도우미는 크루를 만들 수 없다)
const MAKER_GREET = '안녕하세요! 크루 만들기 도우미예요 🙌\n\n**어떤 일을 맡길 크루를 만들까요?**\n예) 블로그 글 다듬기, 영어 회화 연습, 가게 인스타 글 쓰기';
const MAKER_GREET_EN = "Hi! I'm the crew maker 🙌\n\n**What job should your new crew do?**\nFor example: polishing blog posts, English conversation practice, writing shop Instagram posts";
const MAKER_PROMPT = [
  '[이 방은 "크루 만들기 도우미" 방이에요. 위의 감자쑥쑥 안내보다 아래가 우선이에요]',
  '사용자가 원하는 크루(일마다 따로 일하는 AI 팀원)를 대화로 함께 설계하세요. 첫 질문(맡길 일)은 이미 화면에 보냈어요.',
  '- 한 번에 질문 하나씩, 짧고 쉬운 말로 물어보세요. 순서: 맡길 일 → 누구를 위한 결과물인지 → 말투 → 꼭 지킬 규칙이나 하면 안 되는 일 → (필요하면) 결과물 모양. 고를 만한 예시를 짧게 붙여 주세요.',
  '- 3~5번 주고받으면 초안을 내세요. 사용자가 "알아서 해", "몰라"라고 하면 알맞게 정해서 바로 초안을 내세요.',
  '- 초안은 답변 끝에 코드 블록 하나로 내세요. 코드 블록의 언어 이름은 정확히 gamja-crew 이고, 안에는 JSON 하나만 넣어요:',
  '```gamja-crew',
  '{"icon":"이모지 1개","name":"크루 이름 (20자 이내)","blurb":"한 줄 소개 (40자 이내)","summary":["지침의 핵심 3~5개, 각각 짧게"],"examples":["사용자가 이 크루에게 처음 보낼 만한 말 3개"],"instructions":"크루 지침 전체 (마크다운)"}',
  '```',
  '- instructions는 크루에게 "너는 …"으로 말하는 지침이에요. 역할, 대상, 말투, 규칙, 결과물 모양, 모르는 게 있으면 먼저 물어보기를 담고 2000자 안쪽으로 쓰세요.',
  '- JSON은 올바른 형식이어야 해요 (문자열 안의 줄바꿈은 \\n, 큰따옴표는 \\"). 블록 앞에는 한두 문장 설명, 블록 뒤에는 "카드의 [이 크루 만들기]를 누르면 만들어져요. 고칠 점을 말하면 다시 만들어 드려요."라고 안내하세요.',
  '- 고쳐 달라고 하면 고친 전체 초안을 같은 형식으로 다시 내세요.',
  '- 크루를 직접 만들거나 파일·폴더를 만들지 마세요. 만드는 것은 사용자가 버튼으로 해요. 지침에 비밀번호·토큰을 묻게 하거나 정보를 밖으로 보내게 하는 내용은 넣지 마세요.',
  '- 사용자가 영어로 말하면 질문과 초안도 영어로 쓰세요. 크루 만들기와 상관없는 일을 부탁하면, 먼저 그 일을 맡을 크루를 만들어 보자고 안내하세요.',
].join('\n');
const TALK_PROMPT = `지금은 특정 크루가 아닌 감자쑥쑥 대화예요. 사용자가 문서·그림·웹페이지·표 같은 파일을 만들어 달라고 하면 반드시 ${TALK_DIR_NAME} 폴더 안에만 저장하세요(폴더가 없으면 만드세요). 그 밖의 폴더(크루 폴더, gamja 등)의 파일은 고치거나 만들지 마세요. 만든 뒤에는 "화면 위쪽 👀 결과물에서 볼 수 있어요"라고 알려 주세요. 오래 걸리고 깊은 작업(홈페이지 개발, 사주 풀이 등)이면 그 일에 맞는 크루를 크루 탭에서 만들거나 골라 이어서 하라고 추천하세요.`;
const PERM_PROMPT = '이 폰에서는 명령이 위험 수준에 따라 처리돼요. 작업 폴더 안에서 파일을 읽고 만들고 고치고 지우는 일과 일반 프로그램 실행은 묻지 않고 바로 실행돼요. 작업 폴더 밖의 파일을 바꾸거나 밖에서 내려받고 설치하는 명령은 화면에 사용자가 고를 수 있는 "허용 카드"가 나와요. 감자알 폴더·비밀번호 파일·시스템을 건드리는 명령은 아예 막히니, 막히면 다른 방법을 쓰고 사용자에게 이유를 쉬운 말로 알려 주세요. 허용 카드가 뜨는 명령이 막히면 다른 방법으로 우회하거나 같은 명령을 다시 시도하지 말고, 무엇을 하려던 건지 쉬운 말로 한 문장만 설명한 뒤 "아래 카드에서 허용해 주시면 이어서 할게요"라고 안내하세요. 여러 명령을 &&·;·|로 이은 명령도 카드로 물을 수 있어요. 사용자가 허용하면 감자알이 그 명령을 대신 실행하고 결과를 다음 메시지로 알려 주니, 같은 명령을 다시 실행하지 말고 그 결과로 이어서 일하세요.';

// 같은 와이파이 접속이 꺼져 있을 때 다른 기기의 브라우저가 보는 안내 화면 (한국어·영어)
const LAN_OFF_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GAMJA</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f2f4f6;color:#191f28;font-family:system-ui,sans-serif;text-align:center}
main{padding:28px;max-width:360px}h1{font-size:22px;margin:0 0 10px}p{margin:0 0 18px;line-height:1.6;color:#6b7684}
button{border:0;border-radius:14px;padding:14px 26px;background:#fee500;color:#191919;font-size:16px;font-weight:800}</style></head>
<body><main><h1 id="t">접속이 꺼져 있어요</h1><p id="d">이 폰의 감자에서 같은 와이파이 접속을 껐거나 아직 켜지 않았어요. 폰에서 더보기 → 외부 접속을 켠 뒤 다시 시도해 주세요.</p><button id="b" onclick="location.reload()">다시 시도</button></main>
<script>if(!/^ko/i.test(navigator.language)){t.textContent='Access is off';d.textContent='Same-Wi-Fi access is turned off on the phone. Turn it on in the GAMJA console (More > External access) and try again.';b.textContent='Try again'}</script></body></html>`;

// ---------- 라우팅 ----------
// 요청 본문을 받는 시간 제한을 "서버 전체"가 아니라 요청 종류별로 직접 건다.
//  - Node의 server.requestTimeout은 0으로 끈다 (모든 요청에 같은 값이 걸려서, 업로드를 위해 늘리면 다른 요청도 늘어나 버린다).
//    헤더는 headersTimeout(60초)이 그대로 맡는다.
//  - 보통 요청: 본문을 5분 안에 다 못 받으면 끊는다 (Node 기본값과 같다).
//  - 채팅 가져오기 업로드(/api/rooms/import/inspect)만: 400MB를 느린 와이파이로 올릴 수 있게 1시간. 그 안에서도 바이트가 2분 동안 안 오면 import-flow가 끊는다.
//  - 이미 본문을 다 받은 요청(req.complete)은 응답이 오래 걸려도 끊지 않는다 (Claude 답변은 오래 걸린다).
const RECV_TEST_MS = Number(TM.env('REQUEST_TIMEOUT_MS')) || 0; // 시험용: 두 제한을 모두 이 값으로
const RECV_MS = { normal: RECV_TEST_MS || 5 * 60 * 1000, upload: Number(TM.env('UPLOAD_TOTAL_MS')) || RECV_TEST_MS || 60 * 60 * 1000 };
const HTTP_OPTS = { requestTimeout: 0, headersTimeout: Math.min(60000, RECV_TEST_MS || 60000) };
// ---------- 채팅 내보내기: 폴더 잠금 · 임시 zip ----------
// 내보내는 동안 같은 폴더에서 감자 안의 일(답변, 사진 올리기)이 파일을 바꾸지 못하게 한다. 답변이 진행 중이면 내보내기를 시작하지 않는다.
// 감자 밖의 프로그램이 바꾸는 것은 막을 수 없으므로, 만드는 도중 바뀌면 감지해서 멈춘다 (tools/gamja-zip.js의 verify)
const EXPORT_TMP = path.join(DATA_DIR, 'export-tmp');
const EXPORT_TTL_MS = 15 * 60 * 1000;
const EXPORT_RUN_MAX_MS = 10 * 60 * 1000; // 내보내기 한 번이 돌 수 있는 시간. 넘으면 내보내기 자체를 멈추고(임시 파일 삭제), 멈춘 뒤에 잠금을 푼다. 잠금이 시간만 지났다고 저절로 풀리지는 않는다
const exportLocks = new Map(); // 폴더 경로 -> { since }: 잠근 일 하나를 가리키는 표 (이 표 자체가 주인 증표다)
const exportJobs = new Map(); // token -> { file, name, size, made, exp, downloading, sid, done }: 만들어 둔 zip (동시에 EXPORT_MAX_JOBS개까지)
const exportKey = (dir) => path.resolve(String(dir || ''));
const exportFolderLocked = (dir) => exportLocks.has(exportKey(dir));
// 잠근다. 이미 잠겨 있으면 null. 돌려주는 release는 한 번만 듣고, 자기가 만든 잠금만 푼다 (늦게 도착한 옛 일의 release가 새 일의 잠금을 풀 수 없다)
function exportLock(dir) {
  const k = exportKey(dir);
  if (exportLocks.has(k)) return null;
  const mine = { since: Date.now() };
  exportLocks.set(k, mine);
  let released = false;
  return () => {
    if (released) return false;
    released = true;
    if (exportLocks.get(k) !== mine) return false;
    exportLocks.delete(k);
    return true;
  };
}
// 내려받기 주소의 주인: 만든 기기의 로그인 쿠키에서 구한 값 (쿠키 자체는 저장하지 않는다)
const sessionKey = (req) => { const t = parseCookies(req)[COOKIE]; return t ? crypto.createHash('sha256').update('gamja-export:' + t).digest('hex') : ''; };
function runInFolder(dir) {
  const k = exportKey(dir);
  for (const room of projectRuns.keys()) {
    let c = null;
    try { c = resolveProject(room); } catch { continue; }
    if (c && exportKey(c) === k) return true;
  }
  return false;
}
const exportTmpBuilding = new Set(); // 지금 만드는 중인 임시 파일 이름 (주인 없는 파일로 보고 지우지 않게)
const EXPORT_MAX_JOBS = 2; // 만들어 둔 zip은 동시에 둘까지 (기기 둘이 거의 동시에 내보내도 서로 지우지 않게. 디스크는 최대 약 800MB)
function dropExportJob(t) { // 내려받는 중인 것은 지우지 않는다
  const j = exportJobs.get(t);
  if (!j || j.downloading > 0) return false;
  try { fs.rmSync(j.file, { force: true }); } catch { /* 다음에 다시 (시작·주기 정리) */ }
  exportJobs.delete(t);
  return true;
}
function trimExportJobs() { // 새로 만들기 전에: 자리를 만든다. 가장 오래된 것부터, 내려받는 중인 것은 빼고
  const order = [...exportJobs.entries()].sort((a, b) => a[1].made - b[1].made);
  for (const [t] of order) { if (exportJobs.size < EXPORT_MAX_JOBS) break; dropExportJob(t); }
  return exportJobs.size < EXPORT_MAX_JOBS;
}
function cleanExportTmp() { // 시작할 때와 주기적으로: 주인 없는 임시 파일, 기한이 지난 파일을 지운다 (내려받는 중인 것은 건너뜀)
  for (const [t, j] of exportJobs) if (j.exp < Date.now()) dropExportJob(t);
  let names = [];
  try { names = fs.readdirSync(EXPORT_TMP); } catch { return; }
  const live = new Set([...[...exportJobs.values()].map((j) => path.basename(j.file)), ...exportTmpBuilding]);
  for (const n of names) if (!live.has(n)) { try { fs.rmSync(path.join(EXPORT_TMP, n), { force: true }); } catch { /* 다음에 */ } }
}
// 다 만든 zip을 가져오기와 같은 기준으로 다시 확인한다: 크기, 항목 이름·크기가 만들려던 것과 같은지, 압축률
function verifyExportZip(file, entries) {
  const bad = (msg) => new zipTool.ZipVerifyError('final-check', '', msg);
  const size = fs.statSync(file).size;
  if (size > EXPORT_LIMITS.upload) throw bad('완성된 zip이 한도 크기를 넘어요.');
  const idx = zipTool.readZipIndexEx(file);
  if (idx.length !== entries.length) throw bad('완성된 zip의 항목 수가 달라요.');
  const want = new Map(entries.map((e) => [e.name, e.data ? e.data.length : e.size]));
  let total = 0;
  for (const e of idx) {
    if (!want.has(e.name) || want.get(e.name) !== e.usize) throw bad(`완성된 zip의 항목이 달라요: ${e.name}`);
    want.delete(e.name);
    if (e.usize > EXPORT_LIMITS.file) throw bad('완성된 zip에 한도를 넘는 파일이 있어요.');
    if (e.method === 8 && e.usize > 1048576 && e.usize > EXPORT_LIMITS.ratio * Math.max(e.csize, 1)) throw bad('완성된 zip의 압축률이 한도를 넘어요.');
    total += e.usize;
  }
  if (want.size) throw bad('완성된 zip에 빠진 항목이 있어요.');
  if (total > EXPORT_LIMITS.total) throw bad('완성된 zip의 합계가 한도를 넘어요.');
  if (total > 1048576 && total > EXPORT_LIMITS.ratio * size) throw bad('완성된 zip의 전체 압축률이 한도를 넘어요.');
  return size;
}
const EXPORT_TIMEOUT_BODY = { error: '내보내기가 너무 오래 걸려서 멈췄어요. 잠시 뒤에 다시 해 주세요.', code: 'export-timeout' };
// 내보내기 중단 이유 → 사용자에게 보여 줄 코드
function exportFailure(e) {
  const code = e && e.code;
  if (code === 'source-changed') return { status: 409, code: 'export-source-changed', error: '내보내는 도중 파일이 바뀌었어요. 잠시 뒤에 다시 해 주세요.', file: e.entry };
  if (code === 'ratio') return { status: 413, code: 'export-ratio', error: '압축률이 가져오기 한도를 넘어서 내보낼 수 없어요.', file: e.entry };
  if (code === 'file-too-big' || code === 'total-too-big' || code === 'too-big') return { status: 413, code: 'export-too-big', error: '내보낼 결과물이 가져올 수 있는 크기를 넘어요.', max: EXPORT_LIMITS.upload };
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EIO' || code === 'EISDIR' || code === 'EPERM') return { status: 500, code: 'export-read-failed', error: '파일을 읽지 못해서 내보내지 못했어요.' };
  return { status: 500, code: 'export-failed', error: '내보내기에 실패했어요. 잠시 뒤에 다시 해 주세요.' };
}

function guardReceiveTime(req, res, p) {
  if (req.complete) return;
  const ms = p === '/api/rooms/import/inspect' ? RECV_MS.upload : RECV_MS.normal;
  const timer = setTimeout(() => {
    if (req.complete) return;
    try { if (!res.headersSent) { res.writeHead(408, { 'Content-Type': 'application/json', Connection: 'close' }); res.end(JSON.stringify({ error: '요청을 받는 데 너무 오래 걸려서 끊었어요.', code: 'request-timeout' })); } } catch { /* 이미 끊긴 연결 */ }
    req.destroy();
  }, ms);
  timer.unref();
  // 본문을 다 받기 전에 응답이 끝났다(로그인 안 됨 401, 다른 가져오기 진행 중 409, 한도 초과 413 등): 남은 본문은 필요 없으니
  // 응답이 나갈 시간(1.5초)만 주고 연결을 닫는다. 안 닫으면 올리는 쪽이 이 연결을 시간 제한이 올 때까지 붙잡고 있을 수 있다
  // 이때는 응답에 Connection: close를 붙여, 올리는 쪽이 이 연결을 다른 요청에 다시 쓰다가 같이 끊기는 일이 없게 한다
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = (...a) => { if (!req.complete && !res.headersSent) { try { res.setHeader('Connection', 'close'); } catch { /* 이미 보낸 뒤 */ } } return origWriteHead(...a); };
  res.once('finish', () => { if (!req.complete) setTimeout(() => { if (!req.complete) req.destroy(); }, 1500).unref(); });
  const clear = () => clearTimeout(timer);
  req.once('end', clear); req.once('close', clear); res.once('close', clear);
}
const server = http.createServer(HTTP_OPTS, async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  guardReceiveTime(req, res, p);
  // 브라우저로 쓰게 되면서 다른 사이트가 감자 콘솔 화면을 액자(iframe)에 넣어 누르게 속이는 일을 막는다.
  // 크루가 만든 결과물(/preview/)은 아래 previewHeaders가 따로 보안 헤더(sandbox 등)를 붙인다
  if (!p.startsWith('/preview/')) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
  // 로그인 시도 제한용 IP. 터널을 거치면 모두 127.0.0.1로 보이므로, 이 폰 안에서 온 요청일 때만
  // 터널이 알려 주는 실제 접속자 주소(cf-connecting-ip)를 믿는다
  const sockIp = req.socket.remoteAddress || '';
  const fromLocal = sockIp === '127.0.0.1' || sockIp === '::1' || sockIp === '::ffff:127.0.0.1';
  const ip = (fromLocal && req.headers['cf-connecting-ip']) || sockIp;
  // 이 폰 안에서 직접 연 화면인지 (감자 앱, 이 폰의 브라우저). 외부 접속 주소(터널)를 거친 요청은 포함하지 않는다
  const isLocal = fromLocal && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'];

  // 같은 와이파이 접속이 꺼져 있으면(기본) 이 폰 안의 요청과 개발자 모드의 터널만 받는다.
  // 새 폰 설치 주소(/install/…)는 30분짜리 토큰이 따로 지켜서 예외로 둔다
  if (!fromLocal && !settings.lanAccess && !p.startsWith('/install/')) {
    const msg = '같은 와이파이 접속이 꺼져 있어요. 이 폰의 감자 콘솔에서 더보기 → 외부 접속에서 켜 주세요. (Same-Wi-Fi access is off. Turn it on in the GAMJA console: More > External access.)';
    // code: 열려 있는 화면이 "접속이 끊겼어요"를 보여 주는 데 쓴다
    if (p.startsWith('/api/')) return send(res, 403, { error: msg, code: 'lan-off' });
    return send(res, 403, LAN_OFF_PAGE, { 'Content-Type': 'text/html; charset=utf-8' });
  }

  try {
    if (p === '/api/login' && req.method === 'POST') {
      if (tooManyAttempts(ip)) return send(res, 429, { error: `비밀번호를 여러 번 틀렸어요. ${waitMinutes(attempts, ip)}분 뒤에 다시 시도해 주세요.` });
      const body = await readBody(req);
      if (!safeEqual(body.password || '', PASSWORD)) {
        attempts.get(ip).push(Date.now());
        return send(res, 401, { error: '비밀번호가 틀렸습니다' });
      }
      attempts.delete(ip);
      const cookie = `${COOKIE}=${makeToken()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${COOKIE_SECURE ? '; Secure' : ''}`;
      return send(res, 200, { ok: true }, { 'Set-Cookie': cookie });
    }
    // 앱 → 브라우저 로그인: 감자 앱이 비밀번호로 한 번만 쓰는 표를 받아 브라우저로 열면, 브라우저가 로그인된 채로 감자 화면을 연다.
    // 이 폰 안(127.0.0.1)의 요청만 받고, 표는 60초 안에 한 번만 쓸 수 있다
    if (p === '/api/login-ticket' && req.method === 'POST') {
      if (!isLocalReq(req)) return send(res, 403, { error: '이 폰 안에서만 쓸 수 있어요' });
      if (tooManyAttempts(ip)) return send(res, 429, { error: '잠시 후 다시 시도해 주세요' });
      const body = await readBody(req);
      if (!safeEqual(body.password || '', PASSWORD)) {
        attempts.get(ip).push(Date.now());
        return send(res, 401, { error: '비밀번호가 틀렸습니다' });
      }
      const now = Date.now();
      for (const [t, exp] of loginTickets) if (exp < now) loginTickets.delete(t);
      if (loginTickets.size > 20) loginTickets.clear();
      const ticket = crypto.randomBytes(24).toString('base64url');
      loginTickets.set(ticket, now + 60e3);
      return send(res, 200, { ticket });
    }
    if (p === '/api/app-login' && req.method === 'GET') {
      const exp = loginTickets.get(url.searchParams.get('t') || '');
      loginTickets.delete(url.searchParams.get('t') || '');
      if (!isLocalReq(req) || !exp || exp < Date.now()) {
        return send(res, 403, '로그인 표가 없거나 만료됐어요. 감자 앱에서 "감자 열기"를 다시 눌러 주세요.', { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      const to = url.searchParams.get('to') || '/';
      const dest = /^\/(?!\/)[^\r\n\\]*$/.test(to) && !to.startsWith('/api/') ? to : '/'; // 이 감자알 안의 화면 주소만
      const cookie = `${COOKIE}=${makeToken()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${COOKIE_SECURE ? '; Secure' : ''}`;
      return send(res, 302, '', { Location: dest, 'Set-Cookie': cookie });
    }
    // 감자 앱의 "감자알 다시 시작": 이 폰 안에서, 비밀번호를 아는 요청만. start.sh 루프 아래에서 돌 때만 다시 켜진다
    if (p === '/api/self-restart' && req.method === 'POST') {
      if (!isLocalReq(req)) return send(res, 403, { error: '이 폰 안에서만 쓸 수 있어요' });
      if (tooManyAttempts(ip)) return send(res, 429, { error: '잠시 후 다시 시도해 주세요' });
      const body = await readBody(req);
      if (!safeEqual(body.password || '', PASSWORD)) {
        attempts.get(ip).push(Date.now());
        return send(res, 401, { error: '비밀번호가 틀렸습니다' });
      }
      if (!SUPERVISED) return send(res, 409, { error: '이 감자알은 스스로 다시 시작할 수 없어요' });
      send(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 300);
      return;
    }
    if (p === '/api/logout' && req.method === 'POST') {
      return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }
    if (p === '/api/me') {
      const authed = isAuthed(req);
      return send(res, 200, { authed, boot: BOOT_ID, lastUpdate: authed ? recentUpdates().at(-1) || null : null, sys: authed ? sysHealth() : undefined, maintenance: authed ? maint.publicInfo() : undefined, ai: authed ? { claude: claudeAvailable(), claudeInstalled: claudeInstalled(), claudeInstalling: claudeJob.installing, codex: false, codexLogin: codexAccount().ok } : undefined });
    }

    const inst = p.match(/^\/(install|bundle)\/([\w.-]+)$/);
    if (inst && req.method === 'GET') {
      if (!verifyInstallToken(inst[2])) return send(res, 403, 'echo "설치 링크가 만료됐어요. 감자 메뉴에서 새로 만들어 주세요."\n');
      if (inst[1] === 'bundle') return sendBundle(res);
      const host = String(req.headers.host || '');
      if (!/^[\w.:[\]-]+$/.test(host)) return send(res, 400, 'bad host');
      const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      return send(res, 200, installScript(`${proto}://${host}`, inst[2]), { 'Content-Type': 'text/x-shellscript; charset=utf-8' });
    }

    if (p.startsWith('/preview/') && req.method === 'GET') return servePreview(req, res, p);

    // 📣 유튜브 연결: 구글 로그인 뒤 이 폰의 브라우저가 돌아오는 곳. 로그인 쿠키 대신 연결을 시작할 때 만든 한 번용 state로 확인한다
    if (p === '/social/youtube/callback' && req.method === 'GET') {
      const q = url.searchParams;
      let ok = true, msg;
      try { const y = await social.ytFinish({ code: q.get('code'), state: q.get('state'), error: q.get('error') }); msg = y.channel ? `유튜브 채널 "${y.channel.title}"에 연결했어요.` : '유튜브에 연결했어요.'; }
      catch (e) { ok = false; msg = String(e.message || e); }
      const esc = (x) => String(x).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
      return send(res, ok ? 200 : 400, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GAMJA</title><body style="font-family:sans-serif;padding:32px;line-height:1.6;text-align:center"><p style="font-size:40px;margin:0">${ok ? '✅' : '⚠️'}</p><p>${esc(msg)}</p><p style="color:#888">${ok ? '이 창을 닫고 감자로 돌아가세요. / You can close this window and return to GAMJA.' : '감자에서 다시 시도해 주세요. / Please try again in GAMJA.'}</p></body>`, { 'Content-Type': 'text/html; charset=utf-8' });
    }

    // 🟢 크루의 gamja-make app 명령: 이 폰 안에서, 그 방의 열쇠를 가진 요청만 받는다 (로그인 쿠키 대신 방 열쇠)
    if (p === '/api/apps/ctl' && req.method === 'POST') {
      if (!isLocalReq(req)) return send(res, 403, { error: '이 폰 안에서만 쓸 수 있어요' });
      const body = await readBody(req, 64 * 1024);
      const room = typeof body.room === 'string' ? body.room : '';
      if (!room || !path.isAbsolute(room) || !safeEqual(String(body.key || ''), appKey(room)) || path.resolve(room) === __dirname) return send(res, 403, { error: '이 방의 열쇠가 맞지 않아요' });
      let realRoom, cwd;
      try { realRoom = fs.realpathSync(room); cwd = fs.realpathSync(String(body.cwd || room)); } catch { return send(res, 400, { error: '방 폴더를 찾을 수 없어요' }); }
      if (cwd !== realRoom && !cwd.startsWith(realRoom + path.sep)) return send(res, 400, { error: '방 폴더 안에서 실행해 주세요' });
      const a = body.action;
      let r;
      if (a === 'start') r = await appRunner.start({ room, cwd, cmd: Array.isArray(body.cmd) ? body.cmd.map(String) : [], port: body.port });
      else if (a === 'stop') r = await appRunner.stop(room);
      else if (a === 'restart') r = await appRunner.restart(room);
      else if (a === 'status') r = { app: appRunner.status(room) };
      else if (a === 'log') r = { app: appRunner.status(room), log: appRunner.tail(room, body.lines) };
      else return send(res, 400, { error: '알 수 없는 동작이에요' });
      return send(res, 200, r);
    }
    // ⏰ 크루의 gamja-make schedule/review 명령: 이 폰 안에서, 그 방의 예약 열쇠를 가진 요청만 받는다
    if (p === '/api/sched/ctl' && req.method === 'POST') {
      if (!isLocalReq(req)) return send(res, 403, { error: '이 폰 안에서만 쓸 수 있어요' });
      const body = await readBody(req, 64 * 1024);
      const project = typeof body.project === 'string' ? body.project : '';
      if (!safeEqual(String(body.key || ''), schedKey(project)))  /* 감자쑥쑥(기본 대화방)은 이름이 '' */ return send(res, 403, { error: '이 방의 열쇠가 맞지 않아요' });
      const r = schedCtl(project, body);
      return send(res, r.status, r.body);
    }
    // 🐙 크루의 git이 GitHub 열쇠를 받는 곳 (tools/git-cred.js). 이 폰 안에서, git 열쇠를 가진 요청만 받는다
    if (p === '/api/github/cred' && req.method === 'POST') {
      if (!isLocalReq(req)) return send(res, 403, { error: '이 폰 안에서만 쓸 수 있어요' });
      const body = await readBody(req, 8 * 1024);
      if (!safeEqual(String(req.headers['x-gamja-git-key'] || ''), GIT_KEY)) return send(res, 403, { error: '열쇠가 맞지 않아요' });
      if (!ghGitOn()) return send(res, 403, { error: '더보기 › GitHub에서 "크루가 GitHub에 올리고 받기"가 꺼져 있어요' });
      if (gh.authBad) return send(res, 403, { error: GH_AUTH_MSG });
      const m = String(body.path || '').replace(/^\/+/, '').replace(/\.git\/?$/, '').match(/^([\w.-]+)\/([\w.-]+)$/);
      const g = ghGit();
      if (g.mode !== 'all') {
        const full = m ? `${m[1]}/${m[2]}`.toLowerCase() : '';
        if (!full || !g.repos.some((r) => r.full.toLowerCase() === full)) {
          return send(res, 403, { error: `${m ? m[1] + '/' + m[2] : '이 저장소'}는 쓸 수 있는 저장소가 아니에요. 더보기 › GitHub › 쓸 수 있는 저장소에서 골라 주세요` });
        }
      }
      return send(res, 200, { username: 'x-access-token', password: gh.token });
    }
    if (p.startsWith('/api/')) {
      if (!isAuthed(req)) return send(res, 401, { error: '로그인이 필요합니다' });
      { // 점검 중이면 새 사용자 작업을 막는다 (로그인 확인 뒤라서 인증 없이는 상태도 알 수 없다). 막지 않은 변경 요청은 끝날 때까지 작업으로 센다
        const mb = maint.check(req.method, p);
        if (mb) return send(res, mb.status, mb.body, mb.headers);
        const kind = kindOfRequest(req.method, p);
        if (kind) activity.trackRes(res, kind, { path: p });
      }
      if (p === '/api/maintenance' && req.method === 'GET') return send(res, 200, { ...maint.publicInfo(), activity: activity.snapshot() });
      if (importFlow.guard(req, res, p)) return; // 가져오기 복구 중(503)·마무리 중(409)
      if (p === '/api/preview-files' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        // 새 방(방 폴더가 있는 방)은 크루가 아니라 방에 속한 결과물만 보여 준다. 삭제된 크루의 보관 대화("~…")도 방 폴더가 남아 있으면 볼 수 있다
        let rd = roomDirName(project);
        if (!rd && project.startsWith('~')) {
          try {
            const id = project.slice(1);
            const af = path.join(ARCHIVE_DIR, `${id}.json`);
            if (/^[\w.%-]+__[\w.%-]+$/.test(id) && path.dirname(af) === ARCHIVE_DIR) {
              const d = JSON.parse(fs.readFileSync(af, 'utf8')).dir;
              if (typeof d === 'string' && ROOM_DIR_RE.test(d)) rd = d;
            }
          } catch { /* 보관 대화를 못 읽으면 결과물이 없는 것으로 */ }
          if (!rd) return send(res, 400, { error: '이 보관 대화에는 따로 남은 결과물이 없어요' });
        }
        if (rd) {
          const key = roomPreviewKey(rd);
          return send(res, 200, { project: key, files: listResults(path.join(ROOMS_DIR, rd)), token: makePreviewToken(key), lan: lanOrigins() });
        }
        // 예전 방: 크루 폴더(감자 톡톡은 gamjaTT)의 결과물
        const talk = crewOf(project) === ''; // 감자 톡톡: 결과물 전용 폴더(gamjaTT)
        if (talk) fs.mkdirSync(TALK_DIR, { recursive: true });
        const crew = talk ? TALK_DIR_NAME : crewOf(project);
        const dir = talk ? TALK_DIR : resolveProject(crew); // 크루 폴더
        if (!dir || !crew) return send(res, 400, { error: '크루 방에서 열어 주세요' });
        return send(res, 200, { project: crew, files: listResults(dir), token: makePreviewToken(crew), lan: lanOrigins() });
      }
      // 🟢 결과물 화면의 켜 둔 앱 줄: 상태 보기 · 끄기 · 다시 켜기 · 기록
      if (p === '/api/apps' && req.method === 'GET') {
        const room = resolveProject(url.searchParams.get('project') || '');
        if (!room) return send(res, 200, { app: null });
        return send(res, 200, { app: appRunner.status(room), ...(url.searchParams.get('log') ? { log: appRunner.tail(room, 80) } : {}) });
      }
      if (p === '/api/apps/action' && req.method === 'POST') {
        const body = await readBody(req);
        const room = resolveProject(String(body.project || ''));
        if (!room) return send(res, 400, { error: '알 수 없는 방이에요' });
        if (body.action === 'stop') return send(res, 200, await appRunner.stop(room));
        if (body.action === 'restart') return send(res, 200, await appRunner.restart(room));
        return send(res, 400, { error: '알 수 없는 동작이에요' });
      }
      if (p === '/api/install-link' && req.method === 'POST') {
        const host = String(req.headers.host || '');
        if (!/^[\w.:[\]-]+$/.test(host)) return send(res, 400, { error: '접속 주소를 알 수 없어요' });
        const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
        return send(res, 200, { command: `pkg install -y curl && curl -fsSL ${proto}://${host}/install/${makeInstallToken()} | bash` });
      }
      if (p === '/api/projects' && req.method === 'GET') {
        const names = listProjects();
        const crews = {};
        for (const n of names) crews[n] = crewTplInfo(n);
        return send(res, 200, { root: CREWS_DIR, projects: names, crews });
      }
      if (p === '/api/chats' && req.method === 'GET') {
        // 💬 채팅 목록: 크루마다 마지막 말, 시간, 작업 중 여부, 최근 답변 시각(안 읽음 계산용)을 한 번에 알려 준다
        const rids = [];
        for (const crew of ['', ...listProjects()]) {
          rids.push(crew);
          for (const r of roomFilesOf(crew)) if (r.rid !== crew) rids.push(r.rid); // 같은 크루의 다른 채팅방들
        }
        const chats = rids.map((name) => {
          const loaded = peekConv(name);
          const conv = loaded || { messages: [] };
          const talk = conv.messages.filter((m) => m.role === 'user' || m.role === 'bot' || m.role === 'error');
          const last = talk[talk.length - 1];
          const run = projectRuns.get(name);
          return {
            name,
            damaged: !loaded, // 대화 파일을 읽지 못한 방: 목록에는 남기고(지우기 가능), 열면 안내가 나온다
            extra: name.includes('@'), // 크루의 첫 방이 아닌 방 (만들어진 순간부터 목록에 보인다)
            crew: crewOf(name), // 이 방이 속한 크루 (새 방 "@번호"는 아이디에서 알 수 없어 알려 준다)
            members: Array.isArray(conv.participants) && conv.participants.length ? conv.participants : [crewOf(name)], // 참여자(크루) 목록
            archived: !!conv.archived, // 보관한 방: 채팅 목록에서 빠지고 "보관한 채팅"에서만 보인다
            agent: publicAgent(conv), // 이 방 참여자의 두뇌·대화명 (아직 안 정한 방은 null)
            group: publicGroup(conv), // 그룹 방의 참여자 목록 (방장 표시 포함). 혼자 방은 null
            ts: last ? last.ts : 0,
            last: last ? { role: last.role, text: String(last.text || '').slice(0, 160) } : null,
            running: !!run,
            status: run && run.live && run.live.status ? String(run.live.status).slice(0, 60) : '',
            botTs: conv.messages.filter((m) => m.role === 'bot' && m.ts).slice(-9).map((m) => m.ts),
          };
        });
        // 삭제된 크루의 남은 대화: 방은 그대로 목록에 남고 읽기만 된다. 대화가 한 번도 없던 크루(빈 보관 파일)와 휴지통 폴더가 없어진 크루는 방으로 만들지 않는다
        // 크루 탭의 "삭제한 크루 복구하기"(/api/trash)에서도 복구하거나 완전히 지울 수 있다
        try {
          for (const f of fs.readdirSync(ARCHIVE_DIR)) {
            const m = /^(\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d)__(.+)\.json$/.exec(f);
            if (!m) continue;
            let rid;
            try { rid = decodeURIComponent(m[2]); } catch { continue; }
            const crew = crewOf(rid);
            if (!crew || !fs.existsSync(path.join(TRASH_DIR, `${crew}_${m[1]}`))) continue;
            const file = path.join(ARCHIVE_DIR, f);
            let mtime = 0;
            try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
            let entry = archiveChatCache.get(f);
            if (!entry || entry.mtime !== mtime) { // 보관 파일은 바뀌지 않으니 한 번만 읽는다
              let conv;
              const rd = readConvPath(file); // 너무 크거나 깨진 보관 파일은 목록에서만 건너뛴다 (파일은 그대로)
              if (rd.state !== 'ok') continue;
              conv = rd.conv;
              const talk = (conv.messages || []).filter((x) => x.role === 'user' || x.role === 'bot' || x.role === 'error');
              const last = talk[talk.length - 1];
              entry = { mtime, count: talk.length, ts: last ? last.ts : 0, last: last ? { role: last.role, text: String(last.text || '').slice(0, 160) } : null };
              archiveChatCache.set(f, entry);
            }
            if (!entry.count) continue;
            chats.push({
              name: `~${f.slice(0, -5)}`, archive: f.slice(0, -5), crew,
              ts: entry.ts, last: entry.last, running: false, status: '', botTs: [],
            });
          }
        } catch { /* 보관함이 아직 없으면 건너뛴다 */ }
        return send(res, 200, { chats, seen: publicSeen(), ui: publicUi() });
      }
      // 기기 간 공유 화면 정보 올리기: 항목마다 더 늦은 시각이 이긴다
      if (p === '/api/ui-state' && req.method === 'POST') {
        const b = await readBody(req);
        let changed = false;
        for (const c of (Array.isArray(b.changes) ? b.changes : []).slice(0, 300)) {
          if (!c || !UI_MAPS.has(c.map) || typeof c.key !== 'string' || c.key.length > 200 || isQuarantinedName(c.key) || typeof c.ts !== 'number' || !Number.isFinite(c.ts)) continue;
          if (c.v !== null && JSON.stringify(c.v === undefined ? null : c.v).length > 8000) continue; // 너무 큰 값은 받지 않는다
          const m = uiState[c.map] || (uiState[c.map] = {});
          if (c.ts > ((m[c.key] && m[c.key].ts) || 0)) { m[c.key] = { v: c.v === undefined ? null : c.v, ts: c.ts }; changed = true; }
        }
        if (changed) saveUi();
        return send(res, 200, { ui: publicUi() });
      }
      // ⏰ 예약된 일: 방 설정에서 보기·멈추기·시각 바꾸기·지우기, 대화 속 카드에 답하기
      if (p.startsWith('/api/sched') && req.method === 'POST' && !sameOriginReq(req)) return send(res, 403, { error: '다른 사이트에서 온 요청이라 막았어요.' });
      if (p === '/api/sched' && req.method === 'GET') {
        if (url.searchParams.get('all') === '1') return send(res, 200, { items: sched.items.map((it) => ({ ...schedPublic(it), project: it.project })) }); // 더보기 › 예약된 일 (모든 방)
        const project = url.searchParams.get('project') || '';
        return send(res, 200, { items: sched.items.filter((it) => it.project === project).map(schedPublic) });
      }
      if (p === '/api/sched/update' && req.method === 'POST') {
        const b = await readBody(req);
        const project = String(b.project || '');
        const i = sched.items.findIndex((it) => it.project === project && it.id === String(b.id || ''));
        if (i < 0) return send(res, 404, { error: '그런 예약이 없어요' });
        const it = sched.items[i];
        if (b.remove) sched.items.splice(i, 1);
        else {
          if (typeof b.paused === 'boolean') it.paused = b.paused;
          if (b.time !== undefined) {
            const m = String(b.time).match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
            if (!m) return send(res, 400, { error: '시각은 09:00처럼 써 주세요' });
            it.time = `${m[1].padStart(2, '0')}:${m[2]}`;
          }
          if (b.days !== undefined) {
            const d = parseDays(b.days);
            if (!d || !d.length) return send(res, 400, { error: '요일을 하나 이상 골라 주세요' });
            it.days = d;
          }
        }
        saveSched();
        return send(res, 200, { items: sched.items.filter((x) => x.project === project).map(schedPublic) });
      }
      if (p === '/api/sched/card' && req.method === 'GET') { // 올리는 중인 카드의 진행 상황
        const c = sched.cards[url.searchParams.get('id') || ''];
        if (!c || c.project !== (url.searchParams.get('project') || '')) return send(res, 404, { error: '이미 지나간 카드예요' });
        return send(res, 200, { card: cardView(c) });
      }
      // 📣 게시 계정 연결 (더보기 › 유튜브 연결·인스타 연결). 비밀값은 받기만 하고 화면에 돌려주지 않는다
      if (p.startsWith('/api/social/') && req.method === 'POST' && !sameOriginReq(req)) return send(res, 403, { error: '다른 사이트에서 온 요청이라 막았어요.' });
      if (p === '/api/social/status' && req.method === 'GET') return send(res, 200, social.status());
      if (p.startsWith('/api/social/') && req.method === 'POST') {
        const b = await readBody(req, 16 * 1024);
        try {
          if (p === '/api/social/youtube/setup') return send(res, 200, social.ytSetup(b));
          if (p === '/api/social/youtube/finish') { await social.ytFinishUrl(b.url); return send(res, 200, social.status()); }
          if (p === '/api/social/instagram/connect') { await social.igConnect(b); return send(res, 200, social.status()); }
          if (p === '/api/social/settings') return send(res, 200, social.setOpts(b));
          if (p === '/api/social/disconnect') return send(res, 200, social.disconnect(String(b.which || '')));
        } catch (e) { return send(res, 400, { error: String(e.message || e) }); }
        return send(res, 404, { error: '알 수 없는 요청' });
      }
      if (p === '/api/sched/answer' && req.method === 'POST') {
        const b = await readBody(req);
        const r = schedAnswer(String(b.project || ''), String(b.id || ''), String(b.action || ''));
        return send(res, r.status, r.body);
      }
      // 🔐 막힌 명령 허용 (카드의 버튼): 감자알이 기록해 둔 막힌 명령의 id로만 허용할 수 있다
      if (p.startsWith('/api/perm/') && req.method === 'POST' && !sameOriginReq(req)) return send(res, 403, { error: '다른 사이트에서 온 요청이라 막았어요.' });
      if (p === '/api/perm/answer' && req.method === 'POST') {
        const b = await readBody(req);
        const project = String(b.project || '');
        if (!resolveProject(project)) return send(res, 400, { error: '알 수 없는 프로젝트' });
        const mode = String(b.mode || '');
        if (!['once', 'no'].includes(mode)) return send(res, 400, { error: '알 수 없는 선택이에요.' }); // "항상 허용"은 없다
        const conv = loadConv(project);
        let entry = null;
        for (const m of conv.messages.slice(-60).reverse()) {
          entry = (m.denied || []).find((d) => d.id === String(b.id || ''));
          if (entry) break;
        }
        if (!entry) return send(res, 404, { error: '그 요청을 찾을 수 없어요. (이미 처리했거나 오래된 요청이에요)' });
        if (mode !== 'no') {
          const c = classifyCommand(entry.cmd); // 허용하는 순간에 한 번 더 살핀다
          if (mode === 'once' ? !c.once : !c.always) return send(res, 403, { error: '이 명령은 이 방식으로 허용할 수 없어요.' });
          const crew = crewOf(project);
          if (c.direct) {
            // 이어진 명령: 감자알이 사용자가 본 그대로 한 번 실행하고, 결과를 다음 메시지에 붙여 크루에게 전한다
            entry.answered = mode; // 실행하는 동안 같은 카드를 또 누르지 못하게 먼저 표시
            saveConv(project);
            const r = await runApproved(entry.cmd, resolveProject(project));
            const list = permResults.get(project) || [];
            list.push(`[사용자가 허용한 명령을 감자알이 대신 실행했어요. 다시 실행하지 말고 이 결과로 이어서 일해 주세요]\n명령:\n${entry.cmd}\n종료 코드: ${r.code}\n결과:\n${r.out || '(출력 없음)'}`);
            permResults.set(project, list.slice(-5));
            return send(res, 200, { ok: true, ran: true });
          }
          const prev = permOnce.get(crew);
          const rules = prev && prev.until > Date.now() ? prev.rules : []; // 카드를 여러 개 허용하면 규칙을 함께 쓴다
          permOnce.set(crew, { rules: [...rules, c.onceRule], until: Date.now() + 10 * 60e3 });
        }
        entry.answered = mode;
        saveConv(project);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/perm' && req.method === 'GET') {
        return send(res, 200, { rules: Object.entries(perms).flatMap(([crew, list]) => list.map((x) => ({ crew, rule: x.rule, cmd: x.cmd, ts: x.ts }))) });
      }
      if (p === '/api/perm/remove' && req.method === 'POST') {
        const b = await readBody(req);
        const crew = String(b.crew ?? '');
        if (perms[crew]) {
          perms[crew] = perms[crew].filter((x) => x.rule !== String(b.rule || ''));
          if (!perms[crew].length) delete perms[crew];
          savePerms();
        }
        return send(res, 200, { ok: true });
      }
      // 예전 규칙 초기화 안내: 한 번만 보여 준다 (알림 확인 표식을 남긴다)
      if (p === '/api/perm/migration-notice' && req.method === 'GET') {
        let mig = null;
        try { mig = JSON.parse(fs.readFileSync(PERM_MIG_FILE, 'utf8')); } catch { /* 없음 */ }
        return send(res, 200, { show: !!(mig && mig.done && mig.count > 0 && !mig.notified), count: mig ? mig.count : 0 });
      }
      if (p === '/api/perm/migration-notice/ack' && req.method === 'POST') {
        try {
          const mig = JSON.parse(fs.readFileSync(PERM_MIG_FILE, 'utf8'));
          mig.notified = true;
          writeFileAtomic(PERM_MIG_FILE, JSON.stringify(mig, null, 2));
        } catch { /* 없으면 할 일 없음 */ }
        return send(res, 200, { ok: true });
      }
      if (p === '/api/perm/restore-backup' && req.method === 'POST') {
        if (!isLocalReq(req)) return send(res, 403, { error: '권한 되돌리기는 이 폰 안에서만 할 수 있어요.' });
        const b = await readBody(req);
        if (b.confirm !== true) return send(res, 400, { error: '되돌리려면 확인이 필요해요 (confirm).' });
        try {
          const r = restorePermBackup();
          const proj = String(b.project || '');
          if (resolveProject(proj)) addNotice(proj, `🔐 예전 "항상 허용" 백업(${r.file})에서 권한 규칙 ${r.count}개를 되돌렸어요.`);
          console.log(`권한 백업을 되돌렸어요: ${r.file} (${r.count}개)`);
          return send(res, 200, { ok: true, ...r });
        }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      // 읽음 기록 공유: 방마다 "마지막으로 읽은 답의 시각"을 모든 기기가 같이 쓴다 (더 늦은 시각만 남긴다)
      if (p === '/api/seen' && req.method === 'POST') {
        const b = await readBody(req);
        let changed = false;
        for (const [room, ts] of Object.entries(b.seen && typeof b.seen === 'object' ? b.seen : {}).slice(0, 200)) {
          if (typeof ts !== 'number' || !Number.isFinite(ts) || room.length > 200 || isQuarantinedName(room)) continue;
          if (ts > (seenMap[room] || 0)) { seenMap[room] = ts; changed = true; }
        }
        if (changed) saveSeen();
        return send(res, 200, { seen: publicSeen() });
      }
      // 걸린 시간 기록: 화면이 "누른 뒤 다 그려지기까지"를 알려 주면 data/perf.jsonl에 한 줄씩 남긴다 (속도 개선 효과 확인용)
      if (p === '/api/perf' && req.method === 'POST') {
        const b = await readBody(req);
        const kind = ['list', 'room', 'room-same'].includes(b.kind) ? b.kind : '';
        const ms = Number(b.ms), n = Number(b.n) || 0;
        if (kind && Number.isFinite(ms) && ms >= 0 && ms < 60000) {
          try {
            try { if (fs.statSync(PERF_LOG).size > 512 * 1024) fs.renameSync(PERF_LOG, PERF_LOG + '.old'); } catch {}
            fs.appendFileSync(PERF_LOG, JSON.stringify({ ts: new Date().toISOString(), kind, ms: Math.round(ms), n: Math.min(Math.max(0, Math.round(n)), 100000) }) + '\n');
          } catch {}
        }
        return send(res, 200, { ok: true });
      }
      // 삭제한 크루 목록 (크루 탭의 "삭제한 크루 복구하기"): 같은 때 지워진 한 크루가 한 줄. 30일 안에 복구할 수 있다
      if (p === '/api/trash' && req.method === 'GET') {
        const found = new Map();
        let files = [];
        try { files = fs.readdirSync(ARCHIVE_DIR); } catch { files = []; }
        for (const f of files) {
          const m = /^(\d{4})-(\d\d)-(\d\d)-(\d\d)-(\d\d)-(\d\d)__(.+)\.json$/.exec(f);
          if (!m) continue;
          let rid;
          try { rid = decodeURIComponent(m[7]); } catch { continue; }
          const crew = crewOf(rid);
          if (!crew) continue; // 크루 없이 있던 방은 되살릴 크루가 없다
          const stamp = f.slice(0, 19);
          let conv = {};
          const rdA = readConvPath(path.join(ARCHIVE_DIR, f));
          conv = rdA.conv || {}; // 읽지 못한 기록은 요약만 0개로 보인다 (파일은 그대로)
          const key = `${stamp}|${crew}`;
          const e = found.get(key) || {
            id: '', crew, deletedAt: new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(), messages: 0,
            hasFolder: fs.existsSync(path.join(TRASH_DIR, `${crew}_${stamp}`)),
            tpl: '',
          };
          try { const cf = JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, `${stamp}__${encodeURIComponent(crew)}.conf`), 'utf8')); if (cf && cf.tpl && typeof cf.tpl.id === 'string') e.tpl = cf.tpl.id; } catch { /* 보관한 설정이 없으면 템플릿은 모른다 */ }
          if (rdA.state === 'failed') e.damaged = true; // 읽지 못하는 기록: 목록에 보여 주고 30일이 지나도 자동으로 지우지 않는다
          e.messages += (conv.messages || []).filter((x) => x.role === 'user' || x.role === 'bot').length;
          if (!e.id || rid === crew) e.id = f.slice(0, -5);
          found.set(key, e);
        }
        const items = [...found.values()].sort((a, b) => b.deletedAt - a.deletedAt);
        return send(res, 200, { items });
      }
      // 삭제한 크루를 지금 완전히 지운다 (휴지통 폴더와 보관된 대화). 되돌릴 수 없다
      if (p === '/api/trash/purge' && req.method === 'POST') {
        const m = /^(\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d)__([\w.%-]+)$/.exec(String((await readBody(req)).id || ''));
        if (!m) return send(res, 400, { error: '알 수 없는 항목이에요.' });
        let rid;
        try { rid = decodeURIComponent(m[2]); } catch { return send(res, 400, { error: '알 수 없는 항목이에요.' }); }
        const crew = crewOf(rid);
        if (!isProjectName(crew)) return send(res, 400, { error: '알 수 없는 항목이에요.' });
        let files = [];
        try { files = fs.readdirSync(ARCHIVE_DIR); } catch { files = []; }
        for (const f of files) {
          const mm = /^(.+?)__(.+)\.(json|conf)$/.exec(f);
          if (!mm || mm[1] !== m[1]) continue;
          let r2;
          try { r2 = decodeURIComponent(mm[2]); } catch { continue; }
          if (crewOf(r2) === crew) fs.rmSync(path.join(ARCHIVE_DIR, f), { force: true });
        }
        const trashRoot = TRASH_DIR;
        const dir = path.join(trashRoot, `${crew}_${m[1]}`);
        if (path.dirname(dir) === trashRoot && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        return send(res, 200, { ok: true });
      }
      if ((p === '/api/archive/delete' || p === '/api/archive/restore') && req.method === 'POST') {
        const readBodyOnce = await readBody(req);
        const id = String(readBodyOnce.id || '');
        const file = path.join(ARCHIVE_DIR, `${id}.json`);
        if (!/^[\w.%-]+__[\w.%-]+$/.test(id) || path.dirname(file) !== ARCHIVE_DIR || !fs.existsSync(file)) return send(res, 404, { error: '그 대화를 찾을 수 없어요.' });
        if (p === '/api/archive/delete') { fs.rmSync(file, { force: true }); return send(res, 200, { ok: true }); }
        // 복구: 휴지통의 크루 폴더와, 그 크루가 지워질 때 함께 보관된 모든 채팅방 대화·모델 설정을 되돌린다.
        // 같은 이름의 크루가 이미 있으면 newName(새 이름)으로 복구한다
        const b = await readBodyOnce;
        let rid;
        try { rid = decodeURIComponent(id.slice(id.indexOf('__') + 2)); } catch { rid = ''; }
        const crew = crewOf(rid);
        const stamp = id.slice(0, id.indexOf('__'));
        if (!isProjectName(crew)) return send(res, 400, { error: '크루 이름을 알 수 없어요.' });
        const newName = b.newName === undefined || String(b.newName) === '' ? crew : String(b.newName);
        if (!isProjectName(newName)) return send(res, 400, { error: '이름은 영문·숫자·한글·-·_ 로 40자까지 쓸 수 있어요.' });
        if (isReservedCrewName(newName)) return send(res, 400, { error: '감자가 쓰는 이름이라 크루 이름으로 쓸 수 없어요.' });
        const trashDir = path.join(TRASH_DIR, `${crew}_${stamp}`);
        const dest = path.join(CREWS_DIR, newName);
        // roomsOnly: 크루(폴더)는 이미 있고 옛 대화방만 되살린다 (같은 크루를 다시 추가했을 때, 보관 폴더가 없어졌거나 더 오래된 보관분일 때)
        const roomsOnly = b.roomsOnly === true;
        if (roomsOnly) { if (!fs.existsSync(dest)) return send(res, 404, { error: '크루를 찾을 수 없어요.' }); }
        else {
          if (fs.existsSync(dest)) return send(res, 409, { error: `같은 이름('${newName}')의 크루가 이미 있어요.` });
          if (!fs.existsSync(trashDir)) return send(res, 404, { error: '보관된 크루 폴더가 없어요. (30일이 지나면 폴더는 정리돼요)' });
          fs.renameSync(trashDir, dest);
          clearCrewPerms(crew, newName); // 복구해도 권한은 0에서 시작 (되살리지 않는다)
        }
        fs.mkdirSync(CONV_DIR, { recursive: true });
        const rooms = [];
        for (const f of fs.readdirSync(ARCHIVE_DIR)) {
          const m = /^(.+?)__(.+)\.json$/.exec(f);
          if (!m || m[1] !== stamp) continue;
          let r;
          try { r = decodeURIComponent(m[2]); } catch { continue; }
          if (crewOf(r) !== crew) continue;
          let to = newName + r.slice(crew.length);
          let from = r;
          let cv = null;
          cv = readConvPath(path.join(ARCHIVE_DIR, f)).conv || null; // 읽지 못한 기록은 고쳐 쓰지 않고 그대로 옮긴다
          const orig = cv && typeof cv.archivedFrom === 'string' && /^@[a-z0-9]{3,8}$/.test(cv.archivedFrom) ? cv.archivedFrom : '';
          if (orig) { to = orig; from = orig; } // 새 방은 원래 아이디(@번호)로 되돌린다
          if (roomsOnly && !orig && fs.existsSync(convFile(to))) continue; // 이미 있는 첫 방은 덮어쓰지 않는다 (그 옛 대화는 읽기 전용으로 남는다)
          fs.rmSync(convFile(to), { force: true });
          fs.renameSync(path.join(ARCHIVE_DIR, f), convFile(to));
          convCache.delete(to);
          if (orig && cv) { // 속한 크루를 복구한 이름으로 맞춘다
            delete cv.archivedFrom;
            cv.crew = newName;
            if (Array.isArray(cv.participants)) cv.participants = cv.participants.map((c) => (c === crew ? newName : c));
            if (Array.isArray(cv.members)) for (const m of cv.members) if (m.crew === crew) m.crew = newName;
            try { fs.writeFileSync(convFile(to), JSON.stringify(cv)); } catch { /* 기록용이라 실패해도 복구는 계속 */ }
          }
          rooms.push({ id: f.slice(0, -5), from, to });
        }
        const confFile = path.join(ARCHIVE_DIR, `${stamp}__${encodeURIComponent(crew)}.conf`);
        if (!roomsOnly) { try { projectConf[newName] = JSON.parse(fs.readFileSync(confFile, 'utf8')); saveProjectConf(); } catch { /* 보관한 설정이 없으면 기본값 */ } }
        if (!roomsOnly || !fs.readdirSync(ARCHIVE_DIR).some((x) => x.startsWith(`${stamp}__`) && x.endsWith('.json'))) fs.rmSync(confFile, { force: true });
        return send(res, 200, { project: newName, rooms });
      }
      // 같은 크루의 새 채팅방 만들기 / 크루의 첫 방이 아닌 방 지우기
      if (p === '/api/rooms' && req.method === 'POST') {
        // 채팅방은 참여자(크루) 목록을 가진다. 둘 이상이면 그룹 채팅 (handleGroupChat)
        const body = await readBody(req);
        const crews = Array.isArray(body.crews) ? body.crews.map(String) : [String(body.crew ?? '')];
        if (!crews.length) return send(res, 400, { error: '참여할 크루를 골라 주세요.' });
        // 그룹 방은 한 크루로 방을 만든 뒤 방 설정에서 초대해서 만든다 (그 크루가 방장)
        if (crews.length > 1) return send(res, 400, { error: '한 크루로 방을 만든 뒤 방 설정에서 초대해 주세요.' });
        if (crews.length > MAX_ROOM_MEMBERS) return send(res, 400, { error: `한 방에는 크루를 ${MAX_ROOM_MEMBERS}명까지 넣을 수 있어요.` });
        if (new Set(crews).size !== crews.length || crews.some((c) => c.includes('@') || !resolveProject(c))) return send(res, 400, { error: '알 수 없는 크루' });
        // 한 명이면 그 크루의 방, 여러 명이면 어느 크루에도 속하지 않는 그룹 방이다 (참여한 크루 하나를 지워도 방은 그대로 남는다)
        const crew = crews.length === 1 ? crews[0] : '';
        // 방 아이디는 크루 이름과 상관없는 "@번호"이고, 어느 크루의 방인지는 대화 파일의 crew에 적는다
        let rid;
        do { rid = `@${Math.random().toString(36).slice(2, 7).padEnd(5, '0')}`; } while (fs.existsSync(convFile(rid)));
        const brain = BRAINS.includes(body.brain) ? body.brain : 'claude';
        if (brain === 'codex' && !codexReady()) return send(res, 400, { error: 'Codex가 연결되어 있지 않아요. 더보기 → AI → Codex에서 먼저 연결해 주세요.' });
        const conv = loadConv(rid);
        conv.participants = crews;
        if (crew) conv.crew = crew;
        if (crews.length === 1) conv.agent = { brain, nick: randomNick(conv) }; // 이 방 참여자의 두뇌 (첫 메시지를 보내면 고정된다)와 두 글자 대화명
        if (crews.length === 1) conv.dir = `chat-${rid.slice(1)}`; // 이 방 전용 작업 폴더 (그룹 방은 아직 따로 두지 않는다)
        // 크루 만들기 도우미 방: 감자쑥쑥 방에 표시를 달고, 도우미가 첫 질문을 먼저 건넨다 (지침은 MAKER_PROMPT)
        if (body.maker && crew === '') {
          conv.maker = true;
          conv.messages.push({ role: 'bot', text: body.lang === 'en' ? MAKER_GREET_EN : MAKER_GREET, ts: Date.now() });
        }
        saveConv(rid); // 빈 대화 파일이 곧 방이다
        if (conv.dir) { try { fs.mkdirSync(resolveProject(rid), { recursive: true }); } catch (e) { console.error('방 폴더 만들기 실패:', e.message); } }
        return send(res, 200, { room: rid, members: crews });
      }
      // 채팅방 참여자: 초대(add {crew, brain, nick?}) · 내보내기(remove 참여자 id) · 방장 정하기(leader 참여자 id). "@번호" 방에서만.
      // 처음 초대하면 그 방의 원래 크루가 방장이 되어 하던 일을 그대로 잇는다. 같은 크루를 다른 두뇌로 또 넣을 수 있다. 한 명만 남으면 다시 혼자 방이 된다
      if (p === '/api/rooms/members' && req.method === 'POST') {
        if (!GROUP_CHAT_ENABLED) return send(res, 400, { error: '그룹 채팅은 준비 중이에요.' });
        const b = await readBody(req);
        const room = String(b.room || '');
        if (!room.startsWith('@') || !resolveProject(room)) return send(res, 400, { error: '이 방에는 참여자를 초대할 수 없어요. 새 채팅방을 만들어 주세요.' });
        if (projectRuns.has(room)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 해 주세요.' });
        const names = b.names && typeof b.names === 'object' ? b.names : {};
        const conv = loadConv(room);
        if (!isGroup(conv) && !crewOf(room) && !(Array.isArray(conv.participants) && conv.participants.length > 1)) return send(res, 400, { error: '이 방에는 참여자를 초대할 수 없어요. 새 채팅방을 만들어 주세요.' });
        // 먼저 모두 확인하고 나서 바꾼다 (중간에 실패해도 방이 반쯤 바뀌지 않게)
        let add = null;
        if (b.add && typeof b.add === 'object') {
          const crew = String(b.add.crew || '');
          if (!crew || crew.includes('@') || !listProjects().includes(crew)) return send(res, 400, { error: '알 수 없는 크루' });
          const brain = BRAINS.includes(b.add.brain) ? b.add.brain : 'claude';
          if (brain === 'codex' && !codexReady()) return send(res, 400, { error: 'Codex가 연결되어 있지 않아요. 더보기 → AI → Codex에서 먼저 연결해 주세요.' });
          const count = isGroup(conv) ? conv.members.length : Math.max(1, (conv.participants || []).length);
          if (count >= MAX_ROOM_MEMBERS) return send(res, 400, { error: `한 방에는 ${MAX_ROOM_MEMBERS}명까지 참여할 수 있어요.` });
          add = { crew, brain, nick: b.add.nick };
        }
        const wasGroup = isGroup(conv);
        if ((b.remove !== undefined || b.leader !== undefined) && !wasGroup) return send(res, 400, { error: '그룹 방이 아니에요.' });
        const target = (id) => conv.members.find((m) => m.id === String(id));
        if (b.remove !== undefined) {
          const m = target(b.remove);
          if (!m) return send(res, 404, { error: '이 방의 참여자가 아니에요.' });
          if (m.id === conv.leader) return send(res, 400, { error: '방장은 내보낼 수 없어요. 먼저 다른 참여자를 방장으로 정해 주세요.' });
        }
        if (b.leader !== undefined && !target(b.leader)) return send(res, 404, { error: '이 방의 참여자가 아니에요.' });
        if (!add && b.remove === undefined && b.leader === undefined) return send(res, 400, { error: '바꿀 내용이 없어요.' });

        ensureMembers(conv, room, names);
        const notes = [];
        if (add) {
          conv.memberSeq = Math.max(conv.memberSeq || 0, conv.members.length) + 1;
          const id = `#${conv.memberSeq}`;
          const m = { id, crew: add.crew, brain: add.brain };
          m.nick = uniqueNick(conv, cleanNick(add.nick) || randomNick(conv), id);
          fillColors(conv);
          m.color = pickColor(conv);
          conv.members.push(m);
          notes.push(`${m.nick} 님이 참여했어요`);
        }
        if (b.remove !== undefined) {
          const m = target(b.remove);
          conv.members = conv.members.filter((x) => x.id !== m.id);
          notes.push(`${m.nick} 님이 나갔어요`);
        }
        if (b.leader !== undefined) {
          const m = target(b.leader);
          if (m.id !== conv.leader) {
            conv.leader = m.id;
            // 방장의 기억(이어가기)은 사람마다 따로라 새로 시작한다. 첫 메시지에 최근 대화를 붙여 준다
            if (conv.sessionId || conv.codexThread) conv.recap = 'leader';
            delete conv.sessionId; delete conv.codexThread;
            conv.brain = m.brain;
            notes.push(`${m.nick} 님이 방장이 됐어요`);
          }
        }
        if (conv.members.length > 1) {
          if (!wasGroup) { conv.leaderSeen = Date.now(); ensureRoomDir(conv, room); } // 지금까지의 대화는 방장의 기억에 있다
          syncLeader(conv);
        } else ungroup(conv);
        for (const t of notes) conv.messages.push({ role: 'notice', text: t, ts: Date.now() });
        saveConv(room);
        return send(res, 200, { group: publicGroup(conv), agent: publicAgent(conv), members: conv.participants });
      }
      // 채팅방 보관·꺼내기: 파일은 그 자리에 두고 대화 파일에 표시만 한다 (아이디·폴더·두뇌·기억이 그대로라 꺼내면 이어서 대화한다)
      if (p === '/api/rooms/archive' && req.method === 'POST') {
        const b = await readBody(req);
        const room = String(b.room || '');
        if (!room || room.startsWith('~') || !resolveProject(room)) return send(res, 400, { error: '보관할 수 없는 방이에요.' });
        if (b.on && projectRuns.has(room)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 보관해 주세요.' });
        const conv = loadConv(room);
        if (b.on) conv.archived = Date.now(); else delete conv.archived;
        if (!saveConv(room)) return send(res, 500, { error: '저장하지 못했어요.' });
        return send(res, 200, { ok: true, archived: !!conv.archived });
      }
      // 채팅방 삭제: 대화 기록과 방 폴더(결과물)를 바로 지운다. 복구할 수 없다 (보관은 /api/rooms/archive)
      // 크루의 첫 방(아이디 = 크루 이름)은 대화 기록만 지운다. 그 방이 일하던 곳은 크루 폴더라 크루와 함께 남는다
      if (p === '/api/rooms/delete' && req.method === 'POST') {
        const room = String((await readBody(req)).room || '');
        if (!room || room.startsWith('~') || !resolveProject(room)) return send(res, 400, { error: '지울 수 없는 방이에요.' });
        if (projectRuns.has(room)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 지워 주세요.' });
        const dirName = roomDirName(room);
        if (dirName) {
          const dir = path.join(ROOMS_DIR, dirName);
          try { await appRunner.forget(dir); } catch { /* 켜 둔 앱이 없으면 그냥 지운다 */ }
          if (path.dirname(dir) === ROOMS_DIR) fs.rmSync(dir, { recursive: true, force: true });
        }
        fs.rmSync(convFile(room), { force: true });
        convCache.delete(room);
        forgetRoomUi(room);
        return send(res, 200, { ok: true });
      }
      // 지운 채팅방 목록 (채팅 탭 아래의 "삭제한 채팅 복구하기")
      if (p === '/api/roomtrash' && req.method === 'GET') {
        const items = [];
        let names = [];
        try { names = fs.readdirSync(ROOM_TRASH_DIR); } catch { names = []; }
        for (const n of names) {
          const m = /^(\d{4})-(\d\d)-(\d\d)-(\d\d)-(\d\d)-(\d\d)__(.+)$/.exec(n);
          if (!m) continue;
          let rid;
          try { rid = decodeURIComponent(m[7]); } catch { continue; }
          let conv = {};
          let damaged = '';
          { const rd = readConvPath(path.join(ROOM_TRASH_DIR, n, 'conv.json'));
            if (rd.state === 'ok') conv = rd.conv;
            else if (rd.state === 'failed') damaged = rd.reason || 'io';
            else if (fs.existsSync(path.join(ROOM_TRASH_DIR, n, 'folder'))) damaged = 'missing'; // 대화 파일 없이 폴더만 남은 상자도 지우지 않고 보여 준다
            else continue; }
          const talk = (conv.messages || []).filter((x) => x.role === 'user' || x.role === 'bot');
          const last = talk[talk.length - 1];
          items.push({
            id: n, room: rid, crew: crewOf(rid), crewAlive: !!resolveProject(rid),
            deletedAt: new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(),
            messages: talk.length, last: last ? String(last.text || '').slice(0, 120) : '',
            ...(damaged ? { damaged: true, reason: damaged } : {}),
          });
        }
        items.sort((a, b) => b.deletedAt - a.deletedAt);
        return send(res, 200, { items });
      }
      if ((p === '/api/roomtrash/restore' || p === '/api/roomtrash/purge') && req.method === 'POST') {
        const id = String((await readBody(req)).id || '');
        const m = /^\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d__([\w.%-]+)$/.exec(id);
        const box = path.join(ROOM_TRASH_DIR, id);
        if (!m || path.dirname(box) !== ROOM_TRASH_DIR || !fs.existsSync(box)) return send(res, 404, { error: '휴지통에서 그 채팅을 찾지 못했어요. (30일이 지나면 완전히 지워져요)' });
        if (p === '/api/roomtrash/purge') { fs.rmSync(box, { recursive: true, force: true }); return send(res, 200, { ok: true }); }
        let rid;
        try { rid = decodeURIComponent(m[1]); } catch { return send(res, 400, { error: '알 수 없는 항목이에요.' }); }
        if (!resolveProject(rid)) return send(res, 409, { error: '이 채팅이 속한 크루가 지워져 있어요. 크루를 먼저 복구해 주세요.' });
        if (fs.existsSync(convFile(rid))) return send(res, 409, { error: '같은 이름의 채팅이 이미 있어요.' });
        let conv = {};
        { const rd = readConvPath(path.join(box, 'conv.json')); if (rd.state !== 'ok') return send(res, 423, { error: '대화 기록을 읽지 못했어요. 휴지통의 원본은 그대로 두었어요.', code: 'conv-unreadable', reason: rd.reason || 'missing' }); conv = rd.conv; }
        const dir = typeof conv.dir === 'string' && ROOM_DIR_RE.test(conv.dir) ? conv.dir : '';
        const back = dir ? path.join(ROOMS_DIR, dir) : '';
        if (back && fs.existsSync(path.join(box, 'folder'))) {
          if (fs.existsSync(back)) return send(res, 409, { error: '이 채팅의 폴더 자리에 이미 다른 폴더가 있어요.' });
          fs.mkdirSync(ROOMS_DIR, { recursive: true });
          fs.renameSync(path.join(box, 'folder'), back);
        }
        fs.mkdirSync(CONV_DIR, { recursive: true });
        fs.renameSync(path.join(box, 'conv.json'), convFile(rid));
        convCache.delete(rid);
        fs.rmSync(box, { recursive: true, force: true });
        return send(res, 200, { ok: true, room: rid });
      }
      if (p === '/api/history' && req.method === 'GET' && url.searchParams.get('archive')) {
        // 삭제된 크루의 남은 대화 (읽기 전용 채팅방)
        const id = url.searchParams.get('archive');
        const file = path.join(ARCHIVE_DIR, `${id}.json`);
        if (!/^[\w.%-]+__[\w.%-]+$/.test(id) || path.dirname(file) !== ARCHIVE_DIR || !fs.existsSync(file)) return send(res, 404, { error: '그 대화를 찾을 수 없어요.' });
        const rd = readConvPath(file);
        if (rd.state !== 'ok') return send(res, 423, { error: '이 대화 파일을 읽을 수 없어요. 원본은 그대로 두었어요.', code: 'conv-unreadable', reason: rd.reason || 'missing' }); // 읽지 못한 것을 빈 대화로 보여 주지 않는다
        const conv = rd.conv;
        return send(res, 200, { sessionId: null, messages: conv.messages || [], running: false, runId: null, live: null, archived: true });
      }
      if (p === '/api/history' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        if (!resolveProject(project)) return send(res, 400, { error: '알 수 없는 프로젝트' });
        const conv = loadConv(project);
        const run = projectRuns.get(project);
        // tail=N: 긴 방은 최근 N개만 보낸다 (처음 열 때 수백 KB를 받지 않도록). 화면의 "이전 대화 불러오기"가 tail 없이 다시 받아 간다
        const tail = Math.max(0, Math.min(2000, Number(url.searchParams.get('tail')) || 0));
        const partial = tail > 0 && conv.messages.length > tail;
        // 기록이 화면이 이미 가진 것과 같으면(rev가 같으면) 대화 전체를 다시 보내지 않는다. 긴 방에서 답을 기다리는 동안 1.5초마다 수백 KB를 주고받아 느려지던 것을 막는다
        const rev = `${conv.updatedAt || 0}:${conv.messages.length}:${Object.keys(TOOLKITS).filter((k) => kitInstalled(k)).join(',')}:${partial ? 't' + tail : 'all'}`;
        const same = url.searchParams.get('rev') === rev;
        // 이미 설치된 도구의 "설치" 버튼은 보여 주지 않는다
        const messages = same ? undefined : (partial ? conv.messages.slice(-tail) : conv.messages)
          .map((m) => (m.install ? { ...m, install: m.install.filter((k) => TOOLKITS[k.id] && !kitInstalled(k.id)) } : m));
        return send(res, 200, {
          sessionId: conv.sessionId,
          rev,
          same,
          partial,
          hiddenCount: partial ? conv.messages.length - tail : 0,
          messages,
          running: !!run,
          runId: run ? run.runId : null,
          live: run ? run.live : null,
          prefs: conv.prefs || {}, // 이 방만의 설정 (읽어주기·목소리·글자 크기). 없는 항목은 더보기의 기본값을 따른다
          agent: publicAgent(conv), // 이 방 참여자의 두뇌·생각 깊이·대화명
          group: publicGroup(conv), // 그룹 방의 참여자 목록
          maker: !!conv.maker, // 크루 만들기 도우미 방 (나가거나 크루를 추가하면 지운다)
        });
      }
      // 채팅방 참여자 정보: 두뇌(첫 메시지 전까지만 바꿀 수 있다)·생각 깊이·대화명. 고를 수 있는 값과 더보기 › AI의 기본값도 함께
      if (p === '/api/room-agent' && req.method === 'GET') {
        const room = url.searchParams.get('room') || '';
        if (room.startsWith('~') || !resolveProject(room)) return send(res, 400, { error: '알 수 없는 방이에요.' });
        const conv = fs.existsSync(convFile(room)) ? peekConv(room) : null;
        const ready = codexReady();
        // 그룹 방: member=참여자 id면 그 참여자의 정보
        const g = isGroup(conv) ? publicGroup(conv) : null;
        const gm = g && url.searchParams.get('member') ? g.find((m) => m.id === url.searchParams.get('member')) : null;
        return send(res, 200, {
          agent: gm ? { brain: gm.brain, model: gm.model, effort: gm.effort, nick: gm.nick, locked: gm.locked } : publicAgent(conv),
          member: gm || null,
          group: g,
          claude: { model: settings.model || '', effort: settings.effort || '', efforts: EFFORTS.filter(Boolean) },
          codex: { ready, models: ready ? codexModels() : [], defaults: ready ? codexDefaults() : {}, model: settings.cxModel || '', effort: settings.cxEffort || '' },
        });
      }
      if (p === '/api/room-agent' && req.method === 'POST') {
        const b = await readBody(req);
        const room = String(b.room ?? '');
        if (room.startsWith('~') || !resolveProject(room)) return send(res, 400, { error: '알 수 없는 방이에요.' });
        if (projectRuns.has(room)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 바꿔 주세요.' });
        const conv = loadConv(room);
        // 그룹 방: member=참여자 id (없으면 방장). 방장을 바꾸면 방의 두뇌(conv.agent)도 따라 바뀐다
        const mem = isGroup(conv) ? (b.member !== undefined ? conv.members.find((m) => m.id === String(b.member)) : leaderOf(conv)) : null;
        if (isGroup(conv) && !mem) return send(res, 404, { error: '이 방의 참여자가 아니에요.' });
        const a = mem ? agentPart(mem) : agentOk(conv.agent) ? { ...conv.agent } : legacyAgent(crewOf(room));
        if (b.brain !== undefined) {
          if (!BRAINS.includes(b.brain)) return send(res, 400, { error: '알 수 없는 두뇌' });
          if (b.brain !== a.brain) {
            if (a.since) return send(res, 409, { error: '대화를 시작한 방의 두뇌는 바꿀 수 없어요. 다른 두뇌로 새 채팅방을 만들어 주세요.' });
            if (b.brain === 'codex' && !codexReady()) return send(res, 400, { error: 'Codex가 연결되어 있지 않아요. 더보기 → AI → Codex에서 먼저 연결해 주세요.' });
            a.brain = b.brain; delete a.model; delete a.effort; // 두뇌가 바뀌면 그 두뇌의 기본값부터
          }
        }
        if (b.effort !== undefined) {
          const effort = String(b.effort || '');
          if (a.brain === 'claude' ? !EFFORTS.includes(effort) : !/^([a-z]{1,12})?$/.test(effort)) return send(res, 400, { error: '알 수 없는 생각 깊이' });
          if (effort) a.effort = effort; else delete a.effort;
        }
        if (b.nick !== undefined) {
          const nick = cleanNick(b.nick);
          if (mem) a.nick = uniqueNick(conv, nick || (b.names && b.names[mem.crew]) || mem.crew, mem.id); // 그룹에서는 @로 부르므로 대화명이 늘 있어야 한다
          else a.nick = nick || randomNick(conv); // 비우면 두 글자 이름을 새로 붙인다 (크루 이름이 두 줄에 겹쳐 보이지 않게)
        }
        if (mem) {
          for (const k of MEMBER_AGENT_KEYS) delete mem[k];
          Object.assign(mem, a);
          syncLeader(conv);
          saveConv(room);
          const gm = publicGroup(conv).find((m) => m.id === mem.id);
          return send(res, 200, { agent: { brain: gm.brain, model: gm.model, effort: gm.effort, nick: gm.nick, locked: gm.locked }, member: gm, group: publicGroup(conv) });
        }
        conv.agent = a;
        saveConv(room);
        return send(res, 200, { agent: publicAgent(conv) });
      }
      // 방별 설정 저장: 이 방에서만 더보기 기본값보다 우선한다. 보낸 항목만 남기고 나머지는 "기본값 따르기"
      if (p === '/api/room-prefs' && req.method === 'POST') {
        const b = await readBody(req);
        const room = String(b.room ?? '');
        if (!resolveProject(room)) return send(res, 400, { error: '알 수 없는 방이에요.' });
        const raw = b.prefs && typeof b.prefs === 'object' ? b.prefs : {};
        const prefs = {};
        if (typeof raw.tts === 'boolean') prefs.tts = raw.tts;
        if ([0.5, 0.75, 1, 1.25, 1.5, 2].includes(Number(raw.zoom))) prefs.zoom = Number(raw.zoom);
        if (typeof raw.voice === 'string' && raw.voice.length <= 300) prefs.voice = raw.voice;
        const conv = loadConv(room);
        if (Object.keys(prefs).length) conv.prefs = prefs; else delete conv.prefs;
        saveConv(room);
        return send(res, 200, { ok: true, prefs });
      }
      if (p === '/api/upload' && req.method === 'POST') {
        const cwd = resolveProject(url.searchParams.get('project') || '');
        if (!cwd) return send(res, 400, { error: '알 수 없는 프로젝트' });
        if (exportFolderLocked(cwd)) return send(res, 409, { error: '이 채팅을 내보내는 중이에요. 잠시 뒤에 올려 주세요.', code: 'export-running' });
        // 일반 파일은 화면이 원래 이름을 X-Gamja-File 머리글에 담아 보낸다
        const orig = req.headers['x-gamja-file'];
        const ext = orig ? '' : IMAGE_TYPES[String(req.headers['content-type'] || '').split(';')[0].trim()];
        if (!orig && !ext) return send(res, 400, { error: '이 형식은 첨부할 수 없어요' });
        // 영상(화면 녹화 등)은 커서 100MB까지 받는다. 크루는 영상 도구로 장면을 뽑아 본다
        const video = !!orig && VIDEO_FILE_RE.test(safeFileName(orig));
        const limit = !orig ? 10e6 : video ? MAX_VIDEO_BYTES : MAX_FILE_BYTES;
        let data;
        try { data = await readRaw(req, limit); }
        catch { return send(res, 413, { error: `파일이 너무 커요 (${Math.round(limit / 1e6)}MB까지)` }); }
        if (!data.length) return send(res, 400, { error: '빈 파일이에요' });
        const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const name = orig ? `${stamp}-${safeFileName(orig)}` : `${stamp}.${ext}`;
        fs.writeFileSync(path.join(uploadDir(cwd), name), data);
        return send(res, 200, { name });
      }
      if (p === '/api/uploads' && req.method === 'GET') {
        const cwd = resolveProject(url.searchParams.get('project') || '');
        const name = url.searchParams.get('name');
        if (!cwd || !(isUploadName(name) || isFileUploadName(name))) return send(res, 400, { error: '잘못된 요청' });
        const file = path.join(cwd, UPLOAD_DIR, name);
        if (!isUploadName(name)) {
          // 일반 파일: 원래 이름으로 내려받게 한다
          return fs.stat(file, (err, st) => {
            if (err || !st.isFile()) return send(res, 404, { error: '파일이 없어요' });
            const shown = name.replace(/^\d+-[a-f0-9]{8}-/, '');
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size,
              'Content-Disposition': `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(shown)}`,
              'Cache-Control': 'private, max-age=31536000, immutable' });
            fs.createReadStream(file).pipe(res);
          });
        }
        return fs.readFile(file, (err, data) => {
          if (err) return send(res, 404, { error: '이미지가 없어요' });
          const type = Object.keys(IMAGE_TYPES).find((t) => IMAGE_TYPES[t] === path.extname(name).slice(1));
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable' });
          res.end(data);
        });
      }
      if (p === '/api/projects' && req.method === 'POST') {
        // 새 프로젝트 만들기
        const { name } = await readBody(req);
        if (!isProjectName(name)) return send(res, 400, { error: '이름은 영문·숫자·한글·-·_ 로 40자까지 쓸 수 있어요.' });
        if (isReservedCrewName(name)) return send(res, 400, { error: '감자가 쓰는 이름이라 크루 이름으로 쓸 수 없어요.' });
        const dir = path.join(CREWS_DIR, name);
        if (fs.existsSync(dir)) return send(res, 409, { error: '같은 이름의 프로젝트가 이미 있어요.' });
        fs.mkdirSync(dir, { recursive: true });
        clearCrewPerms(name); // 새 크루는 권한 0에서 시작
        return send(res, 200, { project: name });
      }
      if (p === '/api/project-settings' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        const dir = resolveCrew(project);
        if (!dir) return send(res, 400, { error: '알 수 없는 프로젝트' });
        let instructions = '';
        try { instructions = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'); } catch {}
        return send(res, 200, {
          project, instructions, info: project ? crewTplInfo(project) : null, // 크루는 지침만. 두뇌·모델·생각 깊이는 채팅방의 참여자가 갖는다
          locked: !project || holdsApp(dir), // 루트·GAMJA 폴더는 이름 바꾸기·삭제 불가
        });
      }
      if (p === '/api/project-settings' && req.method === 'POST') {
        const b = await readBody(req);
        const project = String(b.project || '');
        const dir = resolveCrew(project);
        if (!dir) return send(res, 400, { error: '알 수 없는 프로젝트' });
        if (exportFolderLocked(dir)) return send(res, 409, { error: '이 크루의 폴더를 내보내는 중이에요. 잠시 뒤에 저장해 주세요.', code: 'export-running' }); // 지침(CLAUDE.md)은 내보내는 폴더 안의 파일이다
        // 프로젝트 지침 = 그 폴더의 CLAUDE.md (Claude Code가 자동으로 읽음). 비우면 파일을 지운다
        const md = path.join(dir, 'CLAUDE.md');
        const text = String(b.instructions || '').slice(0, 50000);
        if (text.trim()) fs.writeFileSync(md, text.endsWith('\n') ? text : text + '\n');
        else fs.rmSync(md, { force: true });
        const newTpl = cleanTpl(b.tpl); // 시험한 템플릿으로 새로 만들 때만 온다: 어떤 버전의 지침으로 만들었는지 기록
        if (newTpl && text.trim()) projectConf[project] = { ...projectConf[project], tpl: { ...newTpl, hash: instrHash(text.endsWith('\n') ? text : text + '\n') } };
        saveProjectConf();
        return send(res, 200, { ok: true });
      }
      if (p === '/api/crew-index' && req.method === 'GET') {
        const idx = await getCrewsIndex(url.searchParams.get('refresh') === '1');
        return send(res, 200, { at: idx.at, crews: idx.crews });
      }
      if (p === '/api/crew-update' && req.method === 'POST') {
        // 지침 업데이트: 지금 지침을 백업하고 새 버전 지침으로 바꾼다 (사용자가 누를 때만)
        const b = await readBody(req);
        const project = String(b.project || '');
        const dir = resolveCrew(project);
        if (!project || !dir || holdsApp(dir)) return send(res, 400, { error: '이 크루는 업데이트할 수 없어요.' });
        if (exportFolderLocked(dir)) return send(res, 409, { error: '이 크루의 폴더를 내보내는 중이에요. 잠시 뒤에 해 주세요.', code: 'export-running' });
        const tpl = cleanTpl(b.tpl);
        let text0;
        if (b.remote === true) { // GitHub 크루 목록에서 받는다
          try { text0 = tpl ? await fetchCrewInstructions(tpl.id, tpl.ver) : ''; } catch (e) { return send(res, 502, { error: e.message }); }
        } else text0 = String(b.instructions || '').slice(0, 50000);
        if (!tpl || !text0.trim()) return send(res, 400, { error: '새 지침을 받지 못했어요.' });
        const text = text0.endsWith('\n') ? text0 : text0 + '\n';
        const bdir = crewBackupDir(project);
        fs.mkdirSync(bdir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(bdir, `${stamp}.json`), JSON.stringify({ ts: Date.now(), instructions: readInstr(dir), tpl: (projectConf[project] && projectConf[project].tpl) || null }));
        for (const old of crewBackups(project).slice(0, -3)) fs.rmSync(path.join(bdir, old), { force: true }); // 최근 3개만
        fs.writeFileSync(path.join(dir, 'CLAUDE.md'), text);
        projectConf[project] = { ...projectConf[project], tpl: { ...tpl, hash: instrHash(text) } };
        saveProjectConf();
        return send(res, 200, { ok: true, info: crewTplInfo(project) });
      }
      if (p === '/api/crew-update-undo' && req.method === 'POST') {
        // 마지막 업데이트 되돌리기: 가장 최근 백업의 지침과 버전 기록으로 돌린다
        const b = await readBody(req);
        const project = String(b.project || '');
        const dir = resolveCrew(project);
        if (!project || !dir || holdsApp(dir)) return send(res, 400, { error: '이 크루는 되돌릴 수 없어요.' });
        if (exportFolderLocked(dir)) return send(res, 409, { error: '이 크루의 폴더를 내보내는 중이에요. 잠시 뒤에 해 주세요.', code: 'export-running' });
        const list = crewBackups(project);
        if (!list.length) return send(res, 404, { error: '되돌릴 백업이 없어요.' });
        const file = path.join(crewBackupDir(project), list[list.length - 1]);
        let bk;
        try { bk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return send(res, 500, { error: '백업 파일을 읽지 못했어요.' }); }
        if (String(bk.instructions || '').trim()) fs.writeFileSync(path.join(dir, 'CLAUDE.md'), String(bk.instructions));
        else fs.rmSync(path.join(dir, 'CLAUDE.md'), { force: true });
        projectConf[project] = { ...projectConf[project] };
        if (bk.tpl) projectConf[project].tpl = bk.tpl; else delete projectConf[project].tpl;
        saveProjectConf();
        fs.rmSync(file, { force: true });
        return send(res, 200, { ok: true, info: crewTplInfo(project) });
      }
      if ((p === '/api/projects/rename' || p === '/api/projects/delete') && req.method === 'POST') {
        const b = await readBody(req);
        const project = String(b.project || '');
        const dir = resolveCrew(project);
        if (!project || !dir) return send(res, 400, { error: '이 프로젝트는 바꿀 수 없어요.' });
        if (holdsApp(dir)) return send(res, 400, { error: 'GAMJA 앱이 들어 있는 폴더라 이름을 바꾸거나 지울 수 없어요.' });
        if ([...projectRuns.keys()].some((k) => crewOf(k) === project)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 해 주세요.' });
        const rooms = roomFilesOf(project); // 이 크루의 모든 채팅방 (첫 방 + 다른 방들)
        if (p === '/api/projects/rename') {
          const newName = String(b.newName || '');
          if (!isProjectName(newName)) return send(res, 400, { error: '이름은 영문·숫자·한글·-·_ 로 40자까지 쓸 수 있어요.' });
          if (isReservedCrewName(newName)) return send(res, 400, { error: '감자가 쓰는 이름이라 크루 이름으로 쓸 수 없어요.' });
          const newDir = path.join(CREWS_DIR, newName);
          if (fs.existsSync(newDir)) return send(res, 409, { error: '같은 이름의 프로젝트가 이미 있어요.' });
          fs.renameSync(dir, newDir);
          for (const r of rooms) { // 대화 기록도 함께
            if (r.rid.startsWith('@')) { // 새 방: 아이디는 그대로, 속한 크루만 새 이름으로
              const cv = loadConv(r.rid);
              cv.crew = newName;
              if (Array.isArray(cv.participants)) cv.participants = cv.participants.map((c) => (c === project ? newName : c));
              saveConv(r.rid);
              continue;
            }
            fs.renameSync(r.file, convFile(newName + r.rid.slice(project.length)));
            convCache.delete(r.rid);
          }
          // 그룹 방의 참여자 자리도 새 이름으로 (다른 크루가 방장인 방 포함)
          try {
            for (const f of fs.readdirSync(CONV_DIR)) {
              if (!f.startsWith('p_%40') || !f.endsWith('.json')) continue;
              const rid = `@${f.slice(5, -5)}`;
              if (!ROOM_SUFFIX.test(rid.slice(1)) || isQuarantinedName(rid)) continue;
              const cv = peekConv(rid);
              if (!cv) continue;
              let changed = false;
              for (const m of Array.isArray(cv.members) ? cv.members : []) if (m.crew === project) { m.crew = newName; changed = true; }
              if (Array.isArray(cv.participants) && cv.participants.includes(project)) { cv.participants = cv.participants.map((c) => (c === project ? newName : c)); changed = true; }
              if (changed) saveConv(rid);
            }
          } catch (e) { console.error('그룹 방 참여자 이름 바꾸기 실패:', e.message); }
          if (projectConf[project]) { projectConf[newName] = projectConf[project]; delete projectConf[project]; saveProjectConf(); }
          try { if (fs.existsSync(crewBackupDir(project))) fs.renameSync(crewBackupDir(project), crewBackupDir(newName)); } catch { /* 백업을 못 옮겨도 이름 바꾸기는 계속 */ }
          clearCrewPerms(project, newName); // 이름이 바뀌면 옛 이름·새 이름 권한을 모두 비운다
          return send(res, 200, { project: newName });
        }
        // 삭제: 이 크루가 들어가 있는 채팅방(진행 중·보관)이 하나라도 있으면 지울 수 없다. 없으면 크루 폴더와 지침을 바로 지운다 (복구할 수 없다)
        const use = crewRoomUsage(project);
        if (use.rooms) return send(res, 409, { error: `이 크루가 들어가 있는 채팅방이 ${use.rooms}개 있어요${use.archived ? ` (보관 ${use.archived}개 포함)` : ''}. 채팅방을 먼저 삭제하면 크루를 지울 수 있어요.`, code: 'crew-has-rooms', rooms: use.rooms, archived: use.archived });
        fs.rmSync(dir, { recursive: true, force: true });
        for (const r of rooms) { fs.rmSync(r.file, { force: true }); convCache.delete(r.rid); } // 목록에 안 보이던 빈 첫 방의 대화 파일
        forgetRoomUi(project);
        clearCrewPerms(project); // 삭제된 크루의 권한은 남기지 않는다
        try { fs.rmSync(crewBackupDir(project), { recursive: true, force: true }); } catch { /* 지침 백업이 없으면 그대로 */ }
        delete projectConf[project];
        saveProjectConf();
        return send(res, 200, { ok: true });
      }
      // 채팅 내보내기: 대화 + 방 폴더의 결과물 + 크루 지침을 zip 하나로 내려받는다 (최대 1GB). ?check=1이면 크기만 확인한다
      if (p === '/api/rooms/export' && req.method === 'GET') {
        const room = url.searchParams.get('room') || '';
        if (!resolveProject(room) || !crewOf(room)) return send(res, 400, { error: '내보낼 수 없는 방이에요.' });
        const conv = loadConv(room);
        const members = (Array.isArray(conv.participants) && conv.participants.length ? conv.participants : [crewOf(room)]).filter((c) => typeof c === 'string' && !c.includes('@'));
        if (members.length > 1) return send(res, 400, { error: '그룹 채팅은 아직 내보낼 수 없어요.' });
        const messages = conv.messages.filter((m) => (m.role === 'user' || m.role === 'bot' || m.role === 'notice') && typeof m.text === 'string')
          .map((m) => ({ role: m.role, text: m.text, ts: m.ts || 0 }));
        if (!messages.length) return send(res, 400, { error: '아직 내보낼 대화가 없어요.' });
        const dirName = roomDirName(room);
        const roomDir = dirName ? path.join(ROOMS_DIR, dirName) : '';
        const legacy = !(roomDir && fs.existsSync(roomDir)); // 방 전용 폴더가 없는 옛 방은 크루 폴더에서 일했으므로 그 파일을 담는다
        const crewDir = crewDirOf(room);
        const srcDir = legacy ? (crewDir && fs.existsSync(crewDir) ? crewDir : '') : roomDir;
        const isCheck = !!url.searchParams.get('check');
        const isPrepare = !!url.searchParams.get('prepare');
        let exportRelease = () => {};
        let timedOut = false;
        let cancelBuild = null; // 만들기를 멈추는 함수 (만들기를 시작하면 채운다)
        let abortPre = () => {};
        const aborted = new Promise((_, rej) => { abortPre = () => rej(new Error('export-aborted')); });
        aborted.catch(() => {}); // 쓰이지 않아도 처리되지 않은 거절로 남지 않게
        // 답변이 진행 중이면 결과물 파일이 계속 바뀌므로 시작하지 않는다. 시작한 뒤에는 폴더를 잠가서, 감자 안의 일(답변·사진 올리기)이 끼어들지 못하게 한다
        if (srcDir && runInFolder(srcDir)) return send(res, 409, { error: '답변이 진행 중이라 지금은 내보낼 수 없어요. 끝난 뒤에 해 주세요.', code: 'export-busy' });
        if (srcDir && !isCheck) {
          const release = exportLock(srcDir);
          if (!release) return send(res, 409, { error: '이 채팅을 이미 내보내는 중이에요. 잠시 뒤에 다시 해 주세요.', code: 'export-running' });
          // 잠금은 이 요청이 끝나는 곳(아래 finally)에서만 푼다. 연결이 끊겨도 만들기는 계속되므로, 끊김은 푸는 이유가 아니다.
          // 시간 제한: 넘으면 내보내기 자체를 멈추고, 멈춘 뒤 finally에서 푼다
          const runTimer = setTimeout(() => { timedOut = true; abortPre(); if (cancelBuild) cancelBuild(); }, EXPORT_RUN_MAX_MS);
          if (runTimer.unref) runTimer.unref();
          exportRelease = () => { clearTimeout(runTimer); release(); };
        }
        try {
          const files = [];
          let bytes = 0;
          let tooBig = false;
          let bigFile = '';
          const walk = (d, rel) => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
              if (tooBig) return;
              const name = e.name;
              if (e.isSymbolicLink() || name === 'node_modules' || name === '.git' || name === CREW_WT_DIR || name === '.env' || GH_SECRET.test(name)) continue;
              if (legacy && d === srcDir && (name === 'CLAUDE.md' || name.startsWith('.') || ROOM_DIR_RE.test(name))) continue;
              const abs = path.join(d, name);
              if (e.isDirectory()) walk(abs, `${rel}${name}/`);
              else if (e.isFile()) {
                const st0 = fs.statSync(abs);
                const size = st0.size;
                bytes += size;
                if (size > EXPORT_LIMITS.file) bigFile = `${rel}${name}`;
                if (bytes > EXPORT_LIMITS.total) { tooBig = true; return; }
                files.push({ abs, rel: `${rel}${name}`, size, mtimeMs: st0.mtimeMs });
              }
            }
          };
          try { if (srcDir) walk(srcDir, ''); } catch { /* 읽을 수 없는 폴더는 건너뛴다 */ }
          const mb = (n) => Math.round(n / 1048576);
          const tooLarge = (code, extra = {}) => send(res, 413, { error: '내보낼 결과물이 가져올 수 있는 크기를 넘어요.', code, max: EXPORT_LIMITS.upload, ...extra });
          if (tooBig) return tooLarge('export-too-big', { size: bytes });
          if (bigFile) return tooLarge('export-file-too-big', { file: bigFile, max: EXPORT_LIMITS.file });
          // 가져오기가 거절할 이름·개수가 있으면 처음부터 만들지 않는다 (만들어도 다시 가져올 수 없다)
          if (files.length + 4 > EXPORT_LIMITS.entries) return send(res, 413, { error: '파일이 너무 많아요.', code: 'export-too-many', max: EXPORT_LIMITS.entries });
          const seenNames = new Set();
          for (const f of files) {
            const rel = `folder/${f.rel}`;
            const np = !zipTool.safeRel(rel) ? 'unsafe-name' : zipScan.nameProblem(rel);
            const dk = zipScan.dupKey(rel);
            if (np) return send(res, 422, { error: '이름이 문제가 되는 파일이 있어요.', code: 'export-bad-name', file: f.rel });
            if (seenNames.has(dk)) return send(res, 422, { error: '이름이 겹치는 파일이 있어요.', code: 'export-bad-name', file: f.rel });
            seenNames.add(dk);
          }
          let crewMd = '';
          try { crewMd = fs.readFileSync(path.join(crewDir || '', 'CLAUDE.md'), 'utf8').slice(0, 50000); } catch { /* 지침이 없는 크루 */ }
          let meta = null;
          try {
            const raw = JSON.parse(url.searchParams.get('meta') || 'null');
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              meta = {};
              for (const [k, v] of Object.entries(raw).slice(0, 10)) if (typeof v === 'string') meta[String(k).slice(0, 30)] = v.slice(0, 500);
            }
          } catch { /* 이름·아이콘 정보는 없어도 된다 */ }
          // 인계 노트: 내려받을 파일을 만들 때(prepare)만 쓴다. 이 방의 대화를 Claude가 한 장으로 정리해 zip에 담으면, 가져오는 감자가 그대로 읽는다
          let handoffBuf = null;
          if (isPrepare) {
            const talk = messages.filter((m) => (m.role === 'user' || m.role === 'bot') && m.text);
            const lines = talk.map((m) => `${m.role === 'user' ? '사용자' : '크루'}: ${m.text.replace(/\s+/g, ' ').slice(0, 800)}`);
            let transcript = lines.join('\n');
            if (transcript.length > 40000) transcript = '(앞부분 생략)\n' + transcript.slice(-40000);
            const hid = `handoff-export-${Date.now()}`;
            const sumDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamja-hnote-'));
            try {
              const sum = await Promise.race([askSummary({
                cwd: sumDir, noTools: true,
                prompt: `아래는 사용자와 크루의 지난 대화예요. 다른 폰의 감자에서 새 채팅방을 열어 바로 이어서 일할 수 있도록 인계 노트를 써 주세요.\n"목표", "정해진 것(규칙·합의·결정)", "진행 상황", "다음 할 일" 네 부분으로 쓰고, 사용자가 정한 규칙과 호칭은 빠뜨리지 마세요. 6000자 안으로 쓰세요.\n\n===== 대화 기록 =====\n${transcript}\n===== 대화 기록 끝 =====`,
                system: '당신은 대화를 인계 노트로 정리하는 도우미예요. 인사말 없이 노트 본문만 써요. 파일을 만들거나 명령을 실행하지 않아요.',
                model: settings.model, effort: settings.effort, runId: hid,
              }), aborted]);
              if (sum && sum.text && !sum.error && !sum.stopped) handoffBuf = Buffer.from(sum.text.trim().slice(0, 6000));
            } catch (e) { if (timedOut) return send(res, 503, EXPORT_TIMEOUT_BODY); /* 노트를 못 만들어도 내보내기는 계속 (받는 감자가 가져올 때 요약한다) */ }
            finally { running.delete(hid); try { fs.rmSync(sumDir, { recursive: true, force: true }); } catch { /* 임시 폴더라 남아도 된다 */ } }
          }
          const manifest = {
            format: 'gamja-room', version: 1, exportedAt: new Date().toISOString(), crew: members[0] || crewOf(room),
            title: String(url.searchParams.get('title') || '').slice(0, 80), meta, legacy, files: files.length, handoff: !!handoffBuf,
          };
          const convBuf = Buffer.from(JSON.stringify({ messages, prefs: conv.prefs && typeof conv.prefs === 'object' ? conv.prefs : null }));
          if (convBuf.length > EXPORT_LIMITS.conv) return tooLarge('export-conv-too-big', { size: convBuf.length, max: EXPORT_LIMITS.conv });
          const entries = [
            { name: 'gamja-room.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
            { name: 'conversation.json', data: convBuf },
            ...(handoffBuf ? [{ name: 'handoff.md', data: handoffBuf }] : []),
            ...(crewMd ? [{ name: 'crew/CLAUDE.md', data: Buffer.from(crewMd) }] : []),
            ...files.map((f) => ({ name: `folder/${f.rel}`, file: f.abs, size: f.size, mtimeMs: f.mtimeMs })),
          ];
          // 압축률: 가져오기는 1MB 넘는 파일이 압축된 크기의 100배를 넘거나, 전체가 zip 크기의 100배를 넘으면 거절한다.
          // 같은 글자가 반복되는 큰 파일·대화는 이 검사에 걸리므로, 내보내기도 같은 기준으로 미리 보고 처음부터 알린다.
          // 싸게 표본으로 훑어 보고(40배 넘으면 위험 후보), 후보만 실제로 줄여 본다
          {
            const RATIO = EXPORT_LIMITS.ratio;
            let compTotal = 0;
            let rawTotal = 0;
            const bad = (file) => tooLarge('export-too-compressible', { file, size: 0 });
            const one = async (name, size, src, isFile) => {
              rawTotal += size;
              if (size <= 1048576) { compTotal += size; return null; }
              let c;
              const r = isFile ? zipTool.sampleRatio(src, size) : 0;
              if (!isFile || r > 40) c = await zipTool.deflatedSize(src);
              else c = Math.ceil(size / Math.max(r, 1));
              compTotal += c;
              return size > RATIO * Math.max(c, 1) ? name : null;
            };
            const hit = await one('conversation.json', convBuf.length, convBuf, false);
            if (hit) return bad(hit);
            // 시간 제한이 되면 읽기가 멈춰 있어도 기다리지 않고 멈춘다 (원본은 읽기만 한다)
            try { for (const f of files) { const h = await Promise.race([one(f.rel, f.size, f.abs, true), aborted]); if (h) return bad(h); } }
            catch (e) { if (timedOut) return send(res, 503, EXPORT_TIMEOUT_BODY); throw e; }
            if (rawTotal > 1048576 && rawTotal > RATIO * Math.max(compTotal, 1)) return bad('');
          }
          // 압축이 하나도 안 된다고 가정한 최대 크기. 이것이 400MB 이하면 어떤 경우에도 가져올 수 있는 크기다
          const bound = zipTool.zipSizeUpperBound(entries.map((e) => ({ nameBytes: Buffer.byteLength(e.name), size: e.data ? e.data.length : e.size })));
          if (url.searchParams.get('check')) {
            if (bound > EXPORT_LIMITS.upload) return tooLarge('export-too-big', { size: bound });
            return send(res, 200, { bytes, files: files.length, bound, max: EXPORT_LIMITS.upload });
          }
          if (bound > EXPORT_LIMITS.upload) return tooLarge('export-too-big', { size: bound });
          const stamp = new Date().toLocaleString('sv-SE').replace(/[: ]/g, '-').slice(0, 16);
          if (isPrepare) {
            // 먼저 임시 파일로 끝까지 만들고 확인한 뒤에 내려받게 한다: 도중에 문제가 생기면 원인을 알려 줄 수 있고, 내려받는 속도와 상관없이 폴더 잠금이 짧게 끝난다
            cleanExportTmp();
            if (!trimExportJobs()) { return send(res, 409, { error: '다른 내보내기 파일을 내려받는 중이에요. 끝난 뒤에 다시 해 주세요.', code: 'export-running' }); }
            if (timedOut) return send(res, 503, EXPORT_TIMEOUT_BODY);
            fs.mkdirSync(EXPORT_TMP, { recursive: true });
            const token = crypto.randomBytes(16).toString('hex');
            const file = path.join(EXPORT_TMP, `${token}.zip`);
            exportTmpBuilding.add(`${token}.zip`);
            const ws = fs.createWriteStream(file);
            const ended = new Promise((ok2, bad2) => { ws.once('finish', ok2); ws.once('error', bad2); ws.once('close', () => bad2(new Error('쓰기가 끊겼어요.'))); });
            ended.catch(() => {});
            cancelBuild = () => ws.destroy(); // 시간이 지나면 쓰기를 끊는다 → 만들기가 멈추고 아래 catch에서 임시 파일을 지운다
            try {
              await zipTool.writeZip(ws, entries, { maxBytes: EXPORT_LIMITS.upload, verify: { ratio: EXPORT_LIMITS.ratio, fileMax: EXPORT_LIMITS.file, totalMax: EXPORT_LIMITS.total } });
              ws.end();
              await ended;
              cancelBuild = null;
              const size = verifyExportZip(file, entries);
              exportJobs.set(token, { file, name: `gamja-chat-${stamp}.zip`, size, made: Date.now(), exp: Date.now() + EXPORT_TTL_MS, downloading: 0, done: false, sid: sessionKey(req) });
              return send(res, 200, { token, bytes: size, files: files.length });
            } catch (e) {
              ws.destroy();
              try { fs.rmSync(file, { force: true }); } catch { /* 시작할 때 정리한다 */ }
              const f = timedOut ? { status: 503, ...EXPORT_TIMEOUT_BODY } : exportFailure(e);
              crashLog(`내보내기 중단(${timedOut ? 'timeout' : e.code || 'error'}${e.entry ? ': ' + e.entry : ''}): ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`);
              console.error(`내보내기 중단(${timedOut ? 'timeout' : e.code || 'error'}${e.entry ? ': ' + e.entry : ''}): ${e.message}`);
              return send(res, f.status, { error: f.error, code: f.code, file: f.file, max: f.max });
            } finally { cancelBuild = null; exportTmpBuilding.delete(`${token}.zip`); }
          }
          if (timedOut) return send(res, 503, EXPORT_TIMEOUT_BODY);
          cancelBuild = () => res.destroy(); // 시간이 지나면 연결을 끊어 만들기를 멈춘다 (아래 catch)
          res.writeHead(200, {
            'Content-Type': 'application/zip', 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="gamja-chat-${stamp}.zip"; filename*=UTF-8''${encodeURIComponent(`gamja-chat-${stamp}.zip`)}`,
          });
          try { await zipTool.writeZip(res, entries, { maxBytes: EXPORT_LIMITS.upload, verify: { ratio: EXPORT_LIMITS.ratio, fileMax: EXPORT_LIMITS.file, totalMax: EXPORT_LIMITS.total } }); res.end(); }
          catch (e) {
            // 사전 확인 뒤에 파일이 바뀌었거나 한도를 넘으면 여기서 멈춘다. zip의 끝(중앙 디렉터리)을 쓰기 전이라 열 수 있는 zip은 만들어지지 않는다
            console.error(`내보내기 중단(${timedOut ? 'timeout' : e.code || 'error'}${e.entry ? ': ' + e.entry : ''}): ${e.message}`);
            res.destroy();
          } finally { cancelBuild = null; }
          return;
        } finally { exportRelease(); }
      }
      // 만들어 둔 내보내기 zip 내려받기 (prepare로 만든 것). 다 받으면 임시 파일을 지운다
      if (p === '/api/rooms/export/file' && req.method === 'GET') {
        const job = exportJobs.get(String(url.searchParams.get('token') || ''));
        if (!job || job.done || job.exp < Date.now() || !job.sid || !safeEqual(job.sid, sessionKey(req)) || !fs.existsSync(job.file)) return send(res, 404, { error: '내보낸 파일이 없어졌어요. 다시 내보내 주세요.', code: 'export-expired' });
        const token = String(url.searchParams.get('token'));
        let size;
        try { size = fs.statSync(job.file).size; } catch { return send(res, 404, { error: '내보낸 파일이 없어졌어요. 다시 내보내 주세요.', code: 'export-expired' }); }
        job.downloading++;
        let counted = true;
        res.once('close', () => { if (counted) { counted = false; job.downloading--; if (job.done && job.downloading === 0) dropExportJob(token); } });
        res.writeHead(200, {
          'Content-Type': 'application/zip', 'Cache-Control': 'no-store', 'Content-Length': size,
          'Content-Disposition': `attachment; filename="${job.name}"; filename*=UTF-8''${encodeURIComponent(job.name)}`,
        });
        const rs = fs.createReadStream(job.file);
        rs.on('error', () => res.destroy());
        res.once('close', () => rs.destroy());
        res.on('finish', () => { job.done = true; if (counted) { counted = false; job.downloading--; } dropExportJob(token); }); // 끝까지 보냈을 때만 이 파일만 지운다. 끊기면 기한(15분) 안에는 다시 받을 수 있다
        rs.pipe(res);
        return;
      }
      // 채팅 가져오기 (2단계): 검사 → 미리보기 → 설치/취소. 항상 새 크루로 설치한다 (tools/import-flow.js)
      if (await importFlow.handle(req, res, p, url)) return;
      // 새 채팅으로 이어가기: 이 방의 대화를 요약한 인계 노트와 결과물(복사)을 가진 새 방을 만든다. 이전 방은 그대로 둔다
      if (p === '/api/rooms/continue' && req.method === 'POST') {
        const reqBody = await readBody(req);
        const room = String(reqBody.room ?? '');
        if (!resolveProject(room)) return send(res, 400, { error: '알 수 없는 방이에요.' });
        if (projectRuns.has(room)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 해 주세요.' });
        const old = loadConv(room);
        const members = (Array.isArray(old.participants) && old.participants.length ? old.participants : [crewOf(room)]).filter((c) => typeof c === 'string' && !c.includes('@') && resolveProject(c));
        if (members.length !== 1) return send(res, 400, { error: '그룹 채팅은 아직 이어가기를 지원하지 않아요.' });
        const lines = old.messages.filter((m) => (m.role === 'user' || m.role === 'bot') && m.text)
          .map((m) => `${m.role === 'user' ? '사용자' : '크루'}: ${String(m.text).replace(/\s+/g, ' ').slice(0, 600)}`);
        if (!lines.length) return send(res, 400, { error: '아직 이어갈 대화가 없어요.' });
        const oldDirName = roomDirName(room);
        const oldDir = oldDirName ? path.join(ROOMS_DIR, oldDirName) : '';
        // 옛 방(방 전용 폴더가 없는 방)은 크루 폴더에서 일했으므로, 이어갈 때 크루 폴더의 파일을 복사한다
        const legacy = !(oldDir && fs.existsSync(oldDir));
        const crewDir = legacy ? crewDirOf(room) : null;
        const srcDir = legacy ? (crewDir && fs.existsSync(crewDir) ? crewDir : '') : oldDir;
        if (reqBody.check) return send(res, 200, { legacy: !!srcDir && legacy });
        // 1) 인계 노트: Claude에게 요약을 맡긴다 (읽기만). 실패하면 최근 대화를 그대로 붙인다
        const recentLines = lines.slice(-10);
        let transcript = lines.join('\n');
        if (transcript.length > 24000) transcript = '(앞부분 생략)\n' + transcript.slice(-24000);
        const hid = `handoff-${Date.now()}`;
        const sum = await askSummary({
          cwd: oldDir && fs.existsSync(oldDir) ? oldDir : WORK_BASE,
          prompt: `아래는 사용자와 크루의 지난 대화예요. 새 채팅방에서 바로 이어서 일할 수 있도록 인계 노트를 써 주세요.\n"목표", "정해진 것", "진행 상황", "다음 할 일", "만든 파일" 다섯 부분으로 각 1~4줄, 전체 900자 안쪽으로 써요. 대화에 없는 내용은 지어내지 말고, 파일을 고치거나 명령을 실행하지 않아요.\n\n${transcript}`,
          system: '당신은 대화를 인계 노트로 정리하는 도우미예요. 인사말 없이 노트 본문만 써요.',
          model: settings.model, effort: settings.effort, runId: hid,
        });
        running.delete(hid);
        const summarized = !!(sum.text && !sum.error && !sum.stopped);
        const note = summarized ? sum.text.slice(0, 3000) : `(자동 요약에 실패해서 최근 대화를 그대로 붙였어요)\n${recentLines.join('\n')}`;
        // 2) 새 방 (같은 크루, 새 작업 폴더)
        const crew = members[0];
        let rid;
        do { rid = `@${Math.random().toString(36).slice(2, 7).padEnd(5, '0')}`; } while (fs.existsSync(convFile(rid)));
        const conv = loadConv(rid);
        conv.participants = [crew];
        if (crew) conv.crew = crew;
        if (old.prefs) conv.prefs = { ...old.prefs }; // 방 설정도 그대로 이어간다
        if (agentOk(old.agent)) { conv.agent = { ...old.agent }; delete conv.agent.since; } // 두뇌·생각 깊이·대화명도 (새 방의 첫 메시지에서 다시 고정)
        conv.dir = `chat-${rid.slice(1)}`;
        const newDir = path.join(ROOMS_DIR, conv.dir);
        try { fs.mkdirSync(newDir, { recursive: true }); } catch (e) { console.error('방 폴더 만들기 실패:', e.message); }
        // 3) 결과물 복사: 방 전용 폴더가 있으면 그 폴더를, 옛 방이면 크루 폴더를 복사한다.
        //    크루 폴더에서 복사할 때는 CLAUDE.md(크루 지침, 감자알이 매번 따로 읽어 넣는다)·숨김 파일·다른 방 폴더를 뺀다. 너무 크면 건너뛴다
        let copied = 0;
        let skippedBig = false;
        if (srcDir) {
          const MAX_BYTES = ZIP_MAX_BYTES;
          const skip = (s) => {
            const name = path.basename(s);
            if (name === 'node_modules' || name === '.git' || name === CREW_WT_DIR) return true;
            if (!legacy) return false;
            if (s === srcDir) return false;
            if (name.startsWith('.')) return true;
            if (path.dirname(s) === srcDir && (name === 'CLAUDE.md' || ROOM_DIR_RE.test(name))) return true;
            return false;
          };
          let bytes = 0;
          const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (skip(f)) continue; if (e.isDirectory()) walk(f); else if (e.isFile()) { bytes += fs.statSync(f).size; copied++; } } };
          try { walk(srcDir); } catch { /* 읽을 수 없으면 아래에서 건너뛴다 */ }
          if (bytes > MAX_BYTES) { skippedBig = true; copied = 0; } else {
            try { fs.cpSync(srcDir, newDir, { recursive: true, filter: (s) => !skip(s) }); } catch (e) { console.error('결과물 복사 실패:', e.message); copied = 0; }
          }
        }
        conv.handoff = note; // 새 방의 첫 메시지에 붙여서 Claude에게 맥락을 넘긴다
        conv.messages.push({ role: 'notice', text: `📎 이전 채팅에서 이어왔어요${copied ? ` (결과물 ${copied}개 복사)` : ''}\n\n${note}`, ts: Date.now() });
        saveConv(rid);
        old.messages.push({ role: 'notice', text: '➡ 새 채팅으로 이어갔어요. 이 방은 그대로 남아 있어요.', ts: Date.now() });
        saveConv(room);
        return send(res, 200, { room: rid, members: [crew], summarized, copied, skippedBig });
      }
      if (p === '/api/compact' && req.method === 'POST') {
        // 🗜 대화 압축: Claude Code의 /compact 명령으로 오래된 대화를 요약본으로 바꾼다 (화면의 기록은 그대로)
        const { project = '' } = await readBody(req);
        if (!resolveProject(project)) return send(res, 400, { error: '알 수 없는 프로젝트' });
        if (projectRuns.has(project)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 해 주세요.' });
        if (roomBrain(project) === 'codex') return send(res, 400, { error: 'Codex 크루는 대화가 길어지면 스스로 압축해요.' });
        if (!loadConv(project).sessionId) return send(res, 400, { error: '아직 압축할 대화가 없어요.' });
        handleChat(null, nullRes(), { message: '/compact', project }, { label: '🗜 대화를 압축하는 중... (오래된 대화를 요약본으로 바꿔요)', compact: true });
        return send(res, 200, { ok: true });
      }
      if (p === '/api/tunnel' && req.method === 'GET') {
        if (tunnel.status === 'on' && !pidAlive(tunnel.pid)) stopTunnel(); // 터널이 혼자 꺼졌으면 정리
        return send(res, 200, { ...tunnel, weakPassword: PASSWORD.length < 12, pro: true }); // SSL Connect는 암호로 막으므로 Pro가 아니어도 연다
      }
      if (p === '/api/tunnel/auth' && req.method === 'POST') { // SSL Connect 메뉴 암호 확인 (암호 = 감자 비밀번호 + 11!!)
        const { pin } = await readBody(req);
        const want = Buffer.from('eea5246c22d4184ef8b4716c8d5b53067f4e172352e9ae2f27bc0ac583fc93bb', 'hex'); // 고정 암호의 scrypt 해시 (암호 원문은 코드에 넣지 않는다)
        const got = crypto.scryptSync(String(pin || ''), 'gamja-ssl-connect', 32);
        if (Date.now() < tunnelPinLockUntil) return send(res, 429, { error: '암호를 여러 번 틀렸어요. 잠시 뒤에 다시 해 주세요.' });
        if (!want.length || want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
          if (++tunnelPinFails >= 5) { tunnelPinFails = 0; tunnelPinLockUntil = Date.now() + 60000; }
          return send(res, 403, { error: '암호가 맞지 않아요.' });
        }
        tunnelPinFails = 0;
        tunnelUnlockUntil = Date.now() + 10 * 60000;
        return send(res, 200, { ok: true });
      }
      if (p === '/api/tunnel' && req.method === 'POST') {
        const { on } = await readBody(req);
        if (on && tunnel.status !== 'on' && tunnel.status !== 'starting' && Date.now() > tunnelUnlockUntil) return send(res, 403, { error: '암호를 먼저 입력해 주세요.' });
        if (on) startTunnel(); else stopTunnel(); // 켜기는 오래 걸리므로 기다리지 않고, 화면이 상태를 따라감
        return send(res, 200, { ...tunnel });
      }
      // 같은 와이파이 접속: 켜면 같은 와이파이의 PC·아이폰·다른 폰이 이 폰의 주소로 접속할 수 있다 (기본 꺼짐)
      if (p === '/api/lan' && req.method === 'GET') {
        return send(res, 200, { enabled: !!settings.lanAccess, addresses: lanOrigins(), pro: PRO_MODE });
      }
      if (p === '/api/lan' && req.method === 'POST') {
        if (!isLocal && !settings.lanAccess) return send(res, 403, { error: '이 폰에서만 바꿀 수 있어요.' });
        const turnOn = !!(await readBody(req)).on;
        settings = { ...settings, lanAccess: turnOn };
        if (!turnOn) settings.remoteRevokedAt = Date.now(); // 끄는 순간 다른 기기의 로그인은 모두 풀린다 (다시 켜면 비밀번호를 새로 입력)
        saveSettings();
        return send(res, 200, { enabled: settings.lanAccess, addresses: lanOrigins() });
      }
      if (p === '/api/settings' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        const conv = resolveProject(project) ? loadConv(project) : null;
        return send(res, 200, {
          settings,
          models: MODELS,
          usage: { conversation: conv?.usage || { in: 0, out: 0 }, today: usage.days[today()] || { in: 0, out: 0 } },
          context: conv?.context ?? null, // 지금 대화 길이(토큰), 0 = 방금 압축함, null = 아직 모름
          info: {
            gamjaVersion: JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version,
            pro: PRO_MODE, // 개발자·Pro 모드인지 (감자알 로그, 외부 접속 주소 같은 개발자용 화면을 보여 준다)
            build: RUNNING_BUILD, // 감자 앱 설치본의 빌드 번호 (개발용은 0)
            updates: updatesWithNotes(), // 최근 자동 업데이트 기록 (최신이 먼저) + 그 버전에서 바뀐 내용
            local: isLocal, // 이 폰 안에서 연 화면인지 (비밀번호 바꿀 때 현재 비밀번호를 묻지 않음)
            claudeVersion,
            model: lastModel,
            account: claudeAccount(),
          },
        });
      }
      if (p === '/api/github/status' && req.method === 'GET') {
        return send(res, 200, {
          connected: !!gh, login: gh ? gh.login : '', repo: gh ? gh.repo : GH_REPO, lastSync: gh ? gh.lastSync : 0,
          lastCount: gh ? gh.lastCount : 0, lastError: gh ? gh.lastError : '', skipped: gh ? gh.skipped || [] : [], syncing: ghSyncing,
          pending: ghDevice ? { user_code: ghDevice.user_code, verification_uri: ghDevice.verification_uri, expiresAt: ghDevice.expiresAt, error: ghDevice.error } : null,
          backup: !!gh && gh.backup !== false, authBad: !!gh && !!gh.authBad,
          git: { ...ghGit(), name: ghName(), email: ghEmail(), installed: kitInstalled('git'), installing: toolInstall.kit === 'git', installError: toolInstall.error },
        });
      }
      if (p === '/api/github/settings' && req.method === 'POST') {
        if (!gh) return send(res, 400, { error: 'GitHub에 연결돼 있지 않아요' });
        const b = await readBody(req, 64 * 1024);
        const g = ghGit();
        if (typeof b.gitOn === 'boolean') g.on = b.gitOn;
        if (b.mode === 'all' || b.mode === 'pick') g.mode = b.mode;
        if (typeof b.askPublic === 'boolean') g.askPublic = b.askPublic;
        if (Array.isArray(b.repos)) {
          const known = new Map([...g.repos, ...ghRepoCache.list].map((r) => [r.full.toLowerCase(), r])); // 목록에 있는 저장소만 (공개 여부를 알아야 해서)
          g.repos = b.repos.map((f) => known.get(String(f).toLowerCase())).filter(Boolean).slice(0, 200);
        }
        if (typeof b.backup === 'boolean') gh.backup = b.backup;
        gh.git = g;
        saveGh();
        if (g.on) {
          ghEnsureId().catch(() => {});
          if (g.mode === 'all') ghListRepos().catch(() => {}); // 크루에게 공개 저장소를 알려 주려고
          // 켰는데 git이 없으면 저장 도구를 바로 설치한다 (다른 설치나 답변이 진행 중이면 화면의 설치 버튼으로)
          if (!kitInstalled('git') && !toolInstall.kit && !projectRuns.size) installKit('git');
        }
        return send(res, 200, { ok: true });
      }
      if (p === '/api/github/repos' && req.method === 'GET') {
        if (!gh) return send(res, 400, { error: 'GitHub에 연결돼 있지 않아요' });
        try { return send(res, 200, { repos: await ghListRepos(url.searchParams.get('fresh') === '1') }); }
        catch (e) { return send(res, 502, { error: e.name === 'TimeoutError' ? 'GitHub 응답이 늦어요. 잠시 뒤 다시 시도해 주세요' : e.message }); }
      }
      if (p === '/api/github/repos' && req.method === 'POST') {
        if (!gh) return send(res, 400, { error: 'GitHub에 연결돼 있지 않아요' });
        const b = await readBody(req);
        const name = String(b.name || '').trim();
        if (!/^[\w.-]{1,100}$/.test(name) || /^\.+$/.test(name)) return send(res, 400, { error: '저장소 이름은 영문·숫자·- _ . 만 쓸 수 있어요' });
        const r = await ghApi('POST', '/user/repos', { name, private: b.private !== false, auto_init: true, description: 'GAMJA 크루와 함께 만드는 저장소' });
        if (r.status !== 201) return send(res, r.status === 422 ? 409 : 502, { error: r.status === 422 ? '같은 이름의 저장소가 이미 있어요' : ghErr('저장소를 만들지 못했어요', r.status) });
        const item = { full: r.data.full_name, private: !!r.data.private };
        ghRepoCache.list.unshift(item);
        const g = ghGit();
        if (!g.repos.some((x) => x.full === item.full)) g.repos.unshift(item);
        gh.git = g; saveGh();
        return send(res, 200, { repo: item });
      }
      if (p === '/api/github/start' && req.method === 'POST') {
        if (gh && !gh.authBad) return send(res, 409, { error: '이미 연결돼 있어요' }); // 열쇠가 거절된 경우만 다시 연결
        try { await ghStart(); } catch (e) { return send(res, 502, { error: e.message }); }
        return send(res, 200, { ok: true });
      }
      if (p === '/api/github/sync' && req.method === 'POST') {
        if (!gh) return send(res, 400, { error: 'GitHub에 연결돼 있지 않아요' });
        githubSync(null, '지금 기록하기');
        return send(res, 200, { ok: true });
      }
      if (p === '/api/github/disconnect' && req.method === 'POST') {
        gh = null; ghDevice = null; saveGh(); // 폰에 저장한 열쇠를 지운다. GitHub 쪽 승인 취소는 github.com/settings/applications 에서
        return send(res, 200, { ok: true });
      }
      if (p === '/api/auto-update' && req.method === 'POST') {
        // 자동 업데이트 켜기·끄기 (끄면 3시간마다 하는 확인만 멈추고, 🔄로 직접 확인하는 것은 그대로 된다)
        const b = await readBody(req);
        settings = { ...settings, autoUpdate: !!b.on };
        saveSettings();
        return send(res, 200, { ok: true, autoUpdate: settings.autoUpdate });
      }
      if (p === '/api/update-check' && req.method === 'POST') {
        // 🔄 감자알 업데이트 지금 확인: 3시간을 기다리지 않고 바로 확인하고, 새 버전이 있으면 받아서 재시작한다
        if (!SUPERVISED || !fs.existsSync(BUILD_FILE) || AUTO_UPDATE_OFF) return send(res, 200, { status: 'off' }); // 개발용 감자알은 자동 업데이트가 꺼져 있다
        if (checkingUpdate) return send(res, 200, { status: 'checking' });
        checkingUpdate = true;
        try { return send(res, 200, { status: await updateOnce() }); }
        catch (e) { return send(res, 200, { status: 'error', error: e.message }); }
        finally { checkingUpdate = false; }
      }
      if (p === '/api/tools' && req.method === 'GET') {
        return send(res, 200, {
          kits: Object.entries(TOOLKITS).map(([id, k]) => ({ id, name: k.name, desc: k.desc, size: k.size, installed: kitInstalled(id) })),
          installing: toolInstall.kit, error: toolInstall.error, log: toolInstall.log.slice(-5),
        });
      }
      if (p === '/api/tools/install' && req.method === 'POST') {
        const { kit } = await readBody(req);
        if (!TOOLKITS[kit]) return send(res, 400, { error: '알 수 없는 도구예요' });
        if (kitInstalled(kit)) return send(res, 200, { ok: true, already: 'installed' });
        if (toolInstall.kit === kit) return send(res, 200, { ok: true, already: 'installing' });
        if (toolInstall.kit) return send(res, 409, { error: '다른 도구를 설치하는 중이에요. 끝난 뒤에 눌러 주세요.' });
        if (projectRuns.size) return send(res, 409, { error: '답변이 진행 중이에요. 끝난 뒤에 설치해 주세요.' });
        installKit(kit);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/password' && req.method === 'POST') {
        // 🔒 로그인 비밀번호 바꾸기: 현재 비밀번호를 확인하고 .env의 APP_PASSWORD 줄만 바꾼 뒤 다시 켠다 (모든 기기가 로그아웃됨)
        const b = await readBody(req);
        // 이 폰 안에서 직접 연 화면(감자 앱 등)은 이미 로그인돼 있고 ⋮ → 다른 기기에서 접속에서 비밀번호를 볼 수 있어서 현재 비밀번호를 묻지 않는다.
        // 그래서 현재 비밀번호를 추측할 일이 없는 이 폰 안의 화면에는 시도 횟수 제한을 걸지 않는다 (다른 곳에서 로그인에 실패한 기록 때문에 막히지 않게)
        if (!isLocal) {
          if (tooManyAttempts(ip, pwAttempts)) return send(res, 429, { error: `현재 비밀번호를 여러 번 틀렸어요. ${waitMinutes(pwAttempts, ip)}분 뒤에 다시 시도해 주세요.` });
          if (!safeEqual(String(b.current || ''), PASSWORD)) {
            recentFails(pwAttempts, ip).push(Date.now());
            return send(res, 403, { error: '현재 비밀번호가 맞지 않아요.' }); // 401은 화면이 로그아웃으로 처리하므로 403
          }
        }
        const next = String(b.next || '');
        // .env는 시작 스크립트가 그대로 읽는 파일이라, 쉘이 특별하게 다루는 글자($ ` ; 따옴표 공백 등)는 받지 않는다
        if (!/^[A-Za-z0-9._@#%+=:,\/^!-]{8,64}$/.test(next)) {
          return send(res, 400, { error: '새 비밀번호는 8~64자이고, 영문·숫자와 . _ - @ # % + = : , / ^ ! 만 쓸 수 있어요.' });
        }
        if (next === PASSWORD) return send(res, 400, { error: '지금 비밀번호와 같아요.' });
        if (projectRuns.size) return send(res, 409, { error: '답변이 진행 중이에요. 끝난 뒤에 바꿔 주세요.' });
        const envFile = path.join(__dirname, '.env');
        if (!fs.existsSync(envFile)) return send(res, 400, { error: '.env 파일 없이 실행 중이라 여기서 바꿀 수 없어요.' });
        const line = `APP_PASSWORD=${next}`;
        const lines = fs.readFileSync(envFile, 'utf8').split('\n');
        let found = false;
        const out = lines.map((l) => (/^APP_PASSWORD=/.test(l) ? ((found = true), line) : l));
        if (!found) { if (out.at(-1) === '') out.splice(out.length - 1, 0, line); else out.push(line); }
        const tmpEnv = envFile + '.tmp';
        fs.writeFileSync(tmpEnv, out.join('\n'), { mode: 0o600 });
        fs.renameSync(tmpEnv, envFile);
        send(res, 200, { ok: true, restarting: SUPERVISED });
        if (SUPERVISED) exitForRestart('', '🔒 비밀번호를 바꿨어요. 모든 기기에서 새 비밀번호로 다시 로그인해 주세요.');
        return;
      }
      if (p === '/api/settings' && req.method === 'POST') {
        const b = await readBody(req);
        const model = String(b.model || '');
        if (!MODELS.includes(model)) return send(res, 400, { error: '알 수 없는 모델' });
        const autocompact = String(b.autocompact || '');
        if (!AUTOCOMPACT.includes(autocompact)) return send(res, 400, { error: '알 수 없는 압축 설정' });
        const effort = String(b.effort || '');
        if (!EFFORTS.includes(effort)) return send(res, 400, { error: '알 수 없는 생각 깊이' });
        settings = {
          ...settings, // 같은 와이파이 접속 같은 다른 설정은 그대로 둔다
          nickname: String(b.nickname || '').trim().slice(0, 30),
          style: String(b.style || '').trim().slice(0, 200),
          model,
          autocompact,
          effort,
        };
        saveSettings();
        return send(res, 200, { ok: true, settings });
      }
      if (p === '/api/events' && req.method === 'GET') {
        // 🔔 감자 앱이 몇 초마다 묻는다: since 이후에 끝난 답변들
        const since = Number(url.searchParams.get('since')) || 0;
        return send(res, 200, { now: Date.now(), events: doneEvents.filter((e) => e.ts > since && !isQuarantinedName(e.project)), seen: publicSeen() }); // seen: 사용자가 방별로 마지막에 읽은 답의 시각 (감자 앱이 이미 읽은 답의 알림을 지울 때 쓴다)
      }
      if (p === '/api/status' && req.method === 'GET') {
        // 화면이 4초마다 확인하는 가벼운 상태 (새 메시지·진행 중 작업이 생겼는지)
        const project = url.searchParams.get('project') || '';
        if (!resolveProject(project)) return send(res, 400, { error: '알 수 없는 프로젝트' });
        return send(res, 200, { count: loadConv(project).messages.length, running: projectRuns.has(project), boot: BOOT_ID });
      }
      if (p.startsWith('/api/history/') && req.method === 'POST') {
        const body = await readBody(req, 20e6);
        const project = String(body.project || '');
        if (!resolveProject(project)) return send(res, 400, { error: '알 수 없는 프로젝트' });
        if (projectRuns.has(project)) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 다시 해 주세요.' });
        const conv = loadConv(project);
        if (p === '/api/history/reset') {
          // 새 대화 (Codex의 기억도 새로. 두뇌·대화명은 그대로)
          conv.sessionId = null;
          delete conv.codexThread;
          conv.messages = [];
        } else if (p === '/api/history/resume') {
          // 터미널 등에서 시작한 기존 세션 이어가기
          if (!isUuid(body.sessionId)) return send(res, 400, { error: '세션 ID 형식이 아니에요.' });
          conv.sessionId = body.sessionId;
          conv.messages = [{ role: 'notice', text: `🔗 기존 세션을 이어갑니다: ${body.sessionId}\n(이전 메시지는 화면에 없지만 Claude는 맥락을 기억합니다)`, ts: Date.now() }];
        } else if (p === '/api/history/import') {
          // 이전 버전(브라우저 저장) 기록 옮기기: 서버 기록이 비어 있을 때만
          if (!conv.messages.length && !conv.sessionId) {
            conv.messages = (Array.isArray(body.messages) ? body.messages : []).map(cleanMessage).filter(Boolean);
            if (isUuid(body.sessionId)) conv.sessionId = body.sessionId;
          }
        } else {
          return send(res, 404, { error: 'not found' });
        }
        saveConv(project);
        return send(res, 200, { sessionId: conv.sessionId, messages: conv.messages, running: false });
      }
      if (p === '/api/usage/now' && req.method === 'GET') {
        const d = url.searchParams.get('last') ? lastClaudeUsage() : await claudeNowUsage();
        // a: 계정 구분값 (계정 번호를 줄여 섞은 것). 화면은 지난번에 본 계정과 다르면 불러오는 중 표시를 보여 준다
        const acct = currentClaudeAcct();
        return send(res, 200, { d, a: acct ? crypto.createHash('sha256').update(acct).digest('hex').slice(0, 12) : '' });
      }
      // 채팅방 입력창 위 말풍선: 이 방 두뇌(Claude/Codex)의 지금 계정 5시간·주간 사용량과 계정 목록 (2개 이상이면 계정 변경 버튼)
      if (p === '/api/usage/room' && req.method === 'GET') {
        const room = url.searchParams.get('room') || '';
        const brain = roomBrain(room);
        const one = async (b) => {
          if (b === 'codex') {
            const accounts = listCodexAccounts(), usage = codexAccountsUsage(), cur = accounts.find((x) => x.active);
            return { brain: b, now: cur ? usage[cur.id] || null : null, accounts, usage };
          }
          const accounts = listClaudeAccounts(), d = await claudeNowUsage();
          return { brain: b, now: d ? { d: { pct: d.pct, resetsAt: d.resetsAt, idle: !!d.idle }, w: d.w || null, stale: !!d.stale } : null, accounts };
        };
        const out = await one(brain);
        // 그룹 방: 참여자들이 쓰는 두뇌마다 지금 계정의 사용량과 그 두뇌를 쓰는 참여자 대화명 (화면은 80%부터 경고 줄을 띄운다)
        let conv = null;
        try { conv = fs.existsSync(convFile(room)) ? peekConv(room) : null; } catch { /* 격리된 방 */ }
        if (isGroup(conv)) {
          const by = {};
          for (const m of conv.members) (by[m.brain === 'codex' ? 'codex' : 'claude'] ||= []).push(m.nick || m.crew);
          out.group = true;
          out.brains = [];
          for (const b of Object.keys(by)) {
            const x = b === brain ? { brain: out.brain, now: out.now, accounts: out.accounts, usage: out.usage } : await one(b);
            if (x.accounts.length) out.brains.push({ ...x, members: by[b] });
          }
        }
        return send(res, 200, out);
      }
      // [변경] 시트의 두뇌 탭: 그 두뇌의 계정 목록과 계정별 사용량 (Claude는 계정마다 물어봐서 조금 걸린다)
      if (p === '/api/usage/accounts' && req.method === 'GET') {
        if (url.searchParams.get('brain') === 'codex') {
          if (!codexInstalled()) return send(res, 200, { brain: 'codex', ready: false, accounts: [], usage: {} });
          return send(res, 200, { brain: 'codex', ready: codexReady(), accounts: listCodexAccounts(), usage: codexAccountsUsage() });
        }
        saveCurrentAccount();
        return send(res, 200, { brain: 'claude', ready: true, accounts: listClaudeAccounts(), usage: await claudeAccountsUsage() });
      }
      if (p === '/api/auth/claude/accounts' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.action === 'usage') { saveCurrentAccount(); return send(res, 200, { usage: await claudeAccountsUsage() }); }
        if (b.action === 'switch') {
          if (projectRuns.size) return send(res, 409, { error: '답변이 진행 중이에요. 끝난 뒤에 바꿔 주세요.' });
          try { switchClaudeAccount(String(b.id || '')); } catch (e) { return send(res, 400, { error: e.message }); }
        } else if (b.action === 'remove') {
          const id = String(b.id || '');
          if (!/^[0-9a-f-]{36}$/.test(id)) return send(res, 400, { error: '알 수 없는 계정' });
          // 지금 쓰는 계정도 지울 수 있다: 다른 계정이 있으면 그 계정으로 바꾸고, 마지막 계정이면 로그아웃한다
          const all = listClaudeAccounts();
          let next = null;
          if (all.find((x) => x.id === id)?.active) {
            if (projectRuns.size) return send(res, 409, { error: '답변이 진행 중이에요. 끝난 뒤에 지워 주세요.' });
            next = all.find((x) => !x.active) || null;
            try {
              if (next) switchClaudeAccount(next.id);
              else claudeSignOut();
            } catch (e) { return send(res, 400, { error: e.message }); }
          }
          try { fs.unlinkSync(path.join(ACCT_DIR, id + '.json')); } catch {}
          return send(res, 200, { accounts: listClaudeAccounts(), switched: next ? next.email : '', signedOut: !!(all.find((x) => x.id === id)?.active && !next) });
        }
        return send(res, 200, { accounts: listClaudeAccounts() });
      }
      if (p === '/api/auth/codex' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.action === 'install') codexInstall();
        else if (b.action === 'login') { if (!codexInstalled()) return send(res, 400, { error: 'Codex를 먼저 설치해 주세요.' }); codexLoginStart(); }
        else if (b.action === 'stop') codexLoginStop();
        else if (b.action === 'logout') { codexLoginStop(); await new Promise((r) => codexLogout(r)); }
        else if (b.action === 'switch') { try { switchCodexAccount(String(b.id || '')); } catch (err) { return send(res, 400, { error: err.message }); } }
        else if (b.action === 'remove') {
          const id = String(b.id || '');
          if (!/^\w{1,40}$/.test(id)) return send(res, 400, { error: '알 수 없는 계정' });
          // 지금 쓰는 계정도 지울 수 있다: 다른 계정이 있으면 그 계정으로 바꾸고, 마지막 계정이면 로그아웃한다
          if (id === saveCodexAccount()) {
            if (projectRuns.size) return send(res, 409, { error: '답변이 진행 중이에요. 끝난 뒤에 지워 주세요.' });
            const next = cxAcctFiles().map((n) => n.slice(0, -5)).find((x) => x !== id);
            if (next) { try { switchCodexAccount(next); } catch (err) { return send(res, 400, { error: err.message }); } }
            else { codexLoginStop(); await new Promise((r) => codexLogout(r)); fs.rmSync(CODEX_AUTH, { force: true }); }
          }
          try { fs.unlinkSync(path.join(CX_ACCT_DIR, id + '.json')); } catch {}
        } else if (b.action === 'usage') return send(res, 200, { usage: codexAccountsUsage() });
        return send(res, 200, codexState());
      }
      // 더보기 › AI › Codex 대화 설정: 감자 전체의 Codex 모델·생각 깊이·압축 (크루 설정이 있으면 크루 설정이 먼저)
      if (p === '/api/codex/settings') {
        if (req.method === 'POST') {
          const b = await readBody(req);
          const cxModel = String(b.cxModel || ''), cxEffort = String(b.cxEffort || ''), cxCompact = String(b.cxCompact || '');
          if (cxModel && !/^[\w.-]{1,60}$/.test(cxModel)) return send(res, 400, { error: '알 수 없는 모델' });
          if (cxEffort && !/^[a-z]{1,12}$/.test(cxEffort)) return send(res, 400, { error: '알 수 없는 생각 깊이' });
          if (cxCompact && !CX_COMPACT[cxCompact]) return send(res, 400, { error: '알 수 없는 압축 설정' });
          settings = { ...settings, cxModel, cxEffort, cxCompact };
          saveSettings();
        }
        const project = url.searchParams.get('project') || '';
        const conv = resolveProject(project) && roomBrain(project) === 'codex' ? loadConv(project) : null;
        return send(res, 200, {
          cxModel: settings.cxModel || '', cxEffort: settings.cxEffort || '', cxCompact: settings.cxCompact || '',
          defaults: codexDefaults(), models: codexModels(),
          context: conv ? codexContext(conv.codexThread) : null, codexRoom: !!conv,
        });
      }
      // Claude Code 설치 (더보기 › AI › Claude): action install | status
      if (p === '/api/auth/claude/install' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.action === 'install') claudeInstall();
        return send(res, 200, claudeInstallState());
      }
      // Claude 로그인 (웹에서): 감자 앱의 로그인 화면과 같은 흐름. 공식 Claude Code 화면을 가상 터미널로 띄우고, 화면 글자를 읽어 단계를 알려 준다
      if (p === '/api/auth/claude/cli' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.action === 'start') {
          if (!claudeInstalled()) return send(res, 400, { error: CLAUDE_MISSING });
          saveCurrentAccount(); // 새 계정으로 로그인하기 전에 지금 계정을 보관해 둔다
          cliLoginStart(!!b.relogin);
        } else if (b.action === 'key') {
          cliLoginKey(String(b.k || ''), String(b.text || ''), !!b.submit);
        } else if (b.action === 'stop') {
          cliLoginStop();
          return send(res, 200, { ok: true });
        }
        return send(res, 200, cliLoginState());
      }
      if (p === '/api/admin/restart' && req.method === 'POST') {
        // 수동 재시작 (검사 후)
        const { project = 'gamja' } = await readBody(req);
        if (!resolveProject(project)) return send(res, 400, { error: '알 수 없는 프로젝트' });
        if (projectRuns.size) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 다시 해 주세요.' });
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(RESTART_FLAG, '수동 재시작');
        const r = await restartIfRequested(project, () => {});
        return send(res, 200, { ok: r.status === 'restart' });
      }
      if (p === '/api/admin/rollback' && req.method === 'POST') {
        const { project = 'gamja', force = false } = await readBody(req);
        if (!resolveProject(project)) return send(res, 400, { error: '알 수 없는 프로젝트' });
        if (!SUPERVISED) return send(res, 400, { error: 'start.sh로 실행된 서버에서만 되돌릴 수 있어요.' });
        if (projectRuns.size) {
          // 평소에는 답변이 끝난 뒤에만 되돌린다 (되돌리면 감자알이 다시 켜져서 답변이 끊기므로). 비상일 때는 사용자가 고르면 진행 중인 답변을 모두 멈추고 되돌린다
          if (!force) return send(res, 409, { error: '응답이 진행 중이에요. 끝난 뒤에 다시 해 주세요.' });
          for (const child of running.values()) { child.stoppedByUser = true; try { child.kill('SIGINT'); } catch {} }
          for (let i = 0; i < 40 && projectRuns.size; i++) await new Promise((r) => setTimeout(r, 100)); // 멈추고 지금까지의 글이 기록에 저장되길 잠깐 기다린다
          for (const child of running.values()) { try { child.kill('SIGKILL'); } catch {} }
          for (let i = 0; i < 20 && projectRuns.size; i++) await new Promise((r) => setTimeout(r, 100));
        }
        if (!rollback(project)) return send(res, 400, { error: '되돌릴 이전 버전이 아직 없어요.' });
        return send(res, 200, { ok: true });
      }
      if (p === '/api/chat' && req.method === 'POST') {
        if (restarting) return send(res, 503, { error: '서버가 재시작 중이에요. 잠시 후 다시 보내 주세요.' });
        const chatBody = await readBody(req);
        { const mb = maint.chatBlocked(chatBody.project); if (mb) return send(res, mb.status, mb.body, mb.headers); }
        { let cwd0 = null; try { cwd0 = resolveProject(String(chatBody.project || '')); } catch { cwd0 = null; }
          if (cwd0 && exportFolderLocked(cwd0)) return send(res, 409, { error: '이 채팅을 내보내는 중이에요. 잠시 뒤에 보내 주세요.', code: 'export-running' }); }
        return handleChat(req, res, chatBody);
      }
      if (p === '/api/stop' && req.method === 'POST') {
        const { runId } = await readBody(req);
        const child = running.get(runId);
        if (child) {
          child.stoppedByUser = true;
          child.kill('SIGINT');
          setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 3000);
        }
        return send(res, 200, { ok: !!child });
      }
      return send(res, 404, { error: 'not found' });
    }

    // 앱 사용 통계 설정 (analytics.js보다 먼저 읽힌다): 폰마다 한 번 만든 임의의 번호와 개발폰 표시
    if (p === '/ga-config.js' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(`window.GAMJA_GA=${JSON.stringify(gaConfig())};`);
    }
    if (req.method === 'GET') return serveStatic(req, res, p);
    send(res, 405, 'method not allowed');
  } catch (e) {
    if (e && e.code === 'GAMJA_CONV_UNREADABLE') { if (!res.headersSent) send(res, 423, { error: e.message, code: 'conv-unreadable', reason: e.reason }); else res.end(); return; }
    if (e && e.code === 'GAMJA_LOCKED') { if (!res.headersSent) send(res, 423, { error: e.message, code: 'locked' }); else res.end(); return; }
    if (!res.headersSent) send(res, 400, { error: e.message });
    else res.end();
  }
});

// 지운 크루의 폴더(휴지통 ~/projects/.trash)와 남겨 둔 대화(보관함)는 30일이 지나면 완전히 지운다.
// 지운 때는 이름 끝의 "YYYY-MM-DD-HH-MM-SS"로 안다. 이 모양이 아닌 파일은 건드리지 않는다
const TRASH_DAYS = 30;
function purgeTrash() {
  const limit = Date.now() - TRASH_DAYS * 86400000;
  const stampTime = (s) => {
    const m = /(\d{4})-(\d\d)-(\d\d)-(\d\d)-(\d\d)-(\d\d)/.exec(s);
    return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
  };
  // 읽을 수 없는 대화(깨진 JSON·크기 초과·읽기 오류)와 그 곁의 폴더는 30일이 지나도 지우지 않는다. 사용자가 직접 지우거나 관리자가 처리할 때까지 보존
  const held = new Set(); // 지우지 않을 크루 폴더 이름 "크루_시각"
  const keep = (dir, n) => {
    const full = path.join(dir, n);
    if (dir === ROOM_TRASH_DIR) {
      const r = readConvPath(path.join(full, 'conv.json'));
      return r.state === 'failed' || (r.state === 'missing' && fs.existsSync(path.join(full, 'folder')));
    }
    if (dir === ARCHIVE_DIR) {
      if (!/\.json$/.test(n)) return false;
      if (readConvPath(full).state === 'failed') return true;
      const m = /^(\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d)__(.+)\.json$/.exec(n); // 같은 크루·같은 때에 지워진 다른 기록도, 읽을 수 없는 기록이 있으면 함께 둔다
      if (!m) return false;
      let rid; try { rid = decodeURIComponent(m[2]); } catch { return false; }
      const crew = crewOf(rid);
      return !!crew && held.has(`${crew}_${m[1]}`);
    }
    if (dir === TRASH_DIR) {
      if (held.has(n)) return true;
      if (/\.conversation\.json$/.test(n)) return readConvPath(full).state === 'failed';
    }
    return false;
  };
  {
    let af = [];
    try { af = fs.readdirSync(ARCHIVE_DIR); } catch { af = []; }
    for (const f of af) {
      const m = /^(\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d)__(.+)\.json$/.exec(f);
      if (!m || readConvPath(path.join(ARCHIVE_DIR, f)).state !== 'failed') continue;
      let rid; try { rid = decodeURIComponent(m[2]); } catch { continue; }
      const crew = crewOf(rid);
      if (crew) held.add(`${crew}_${m[1]}`);
    }
  }
  const sweep = (dir, pick) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const t = pick(n);
      if (t && t < limit) {
        if (keep(dir, n)) { console.error(`휴지통 정리: 읽을 수 없는 대화라 지우지 않고 보존해요: ${n}`); continue; }
        try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch { /* 못 지우면 다음에 다시 */ }
      }
    }
  };
  sweep(TRASH_DIR, (n) => {
    const m = /_(\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d)(\.conversation\.json)?$/.exec(n);
    return m ? stampTime(m[1]) : 0;
  });
  sweep(ROOM_TRASH_DIR, (n) => (/^\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d__/.test(n) ? stampTime(n) : 0));
  // 삭제한 크루의 대화방은 30일이 지나도 지우지 않는다 (읽기 전용으로 남고, 지우려면 채팅방 삭제). 폴더(TRASH_DIR)만 정리한다.
  // 대화가 한 번도 없던 크루의 빈 보관 표시와, 대화가 모두 사라진 뒤 남은 설정 파일만 30일 뒤 치운다
  {
    let af = [];
    try { af = fs.readdirSync(ARCHIVE_DIR); } catch { af = []; }
    const jsonOf = (n) => { const mm = /^(.+?)__(.+)\.json$/.exec(n); if (!mm) return null; try { return { stamp: mm[1], crew: crewOf(decodeURIComponent(mm[2])) }; } catch { return null; } };
    for (const n of af) {
      const m = /^(\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d)__(.+)\.(json|conf)$/.exec(n);
      if (!m || !(stampTime(m[1]) < limit)) continue;
      let rid; try { rid = decodeURIComponent(m[2]); } catch { continue; }
      const full = path.join(ARCHIVE_DIR, n);
      try {
        if (m[3] === 'conf') { if (!af.some((x) => { const j = jsonOf(x); return j && j.stamp === m[1] && j.crew === rid; })) fs.rmSync(full, { force: true }); continue; }
        if (rid !== crewOf(rid)) continue;
        const rd = readConvPath(full);
        if (rd.state === 'failed') continue;
        if (!((rd.conv || {}).messages || []).some((x) => x.role === 'user' || x.role === 'bot')
          && !af.some((x) => { const j = jsonOf(x); return x !== n && j && j.stamp === m[1] && j.crew === rid; })) fs.rmSync(full, { force: true });
      } catch { /* 못 지우면 다음에 다시 */ }
    }
  }
}

// 채팅방 삭제가 "바로 지우기"로 바뀌기 전에 휴지통(roomtrash)에 들어간 방: 대화가 있으면 원래 자리로 돌려놓고 "보관됨"으로 바꾼다.
// 대화가 없거나, 크루가 없어졌거나, 자리가 이미 차 있으면 그대로 둔다 (예전처럼 30일 뒤 정리된다)
function migrateRoomTrash() {
  let names = [];
  try { names = fs.readdirSync(ROOM_TRASH_DIR); } catch { return; }
  for (const n of names) {
    try {
      const m = /^\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d__([\w.%-]+)$/.exec(n);
      if (!m) continue;
      const rid = decodeURIComponent(m[1]);
      const box = path.join(ROOM_TRASH_DIR, n);
      const rd = readConvPath(path.join(box, 'conv.json'));
      if (rd.state !== 'ok' || !(rd.conv.messages || []).some((x) => x.role === 'user' || x.role === 'bot')) continue;
      const crew = rid.startsWith('@') ? (typeof rd.conv.crew === 'string' ? rd.conv.crew : '') : crewOf(rid);
      if (!crew || !listProjects().includes(crew) || fs.existsSync(convFile(rid))) continue;
      const dir = typeof rd.conv.dir === 'string' && ROOM_DIR_RE.test(rd.conv.dir) ? rd.conv.dir : '';
      if (dir && fs.existsSync(path.join(box, 'folder'))) {
        if (fs.existsSync(path.join(ROOMS_DIR, dir))) continue;
        fs.mkdirSync(ROOMS_DIR, { recursive: true });
        fs.renameSync(path.join(box, 'folder'), path.join(ROOMS_DIR, dir));
      }
      const conv = { ...rd.conv, archived: rd.conv.archived || Date.now() };
      fs.mkdirSync(CONV_DIR, { recursive: true });
      fs.writeFileSync(convFile(rid) + '.tmp', JSON.stringify(conv));
      fs.renameSync(convFile(rid) + '.tmp', convFile(rid));
      convCache.delete(rid);
      fs.rmSync(box, { recursive: true, force: true });
      console.log(`휴지통의 채팅방을 보관함으로 옮겼어요: ${rid}`);
    } catch (e) { console.error(`휴지통 채팅방 옮기기 실패(${n}):`, e.message); }
  }
}

// 예전에 설치한 폰(.env에 PORT=3000)은 26514로 옮긴다: .env의 PORT 줄만 바꾸고 끝내면, start.sh 루프가 3초 뒤 새 포트로 다시 띄운다 (앱도 .env를 읽어서 같은 포트로 붙는다)
if (PORT === 3000 && SUPERVISED) {
  try {
    const envPath = path.join(__dirname, '.env');
    const before = fs.readFileSync(envPath, 'utf8');
    const after = before.replace(/^PORT=3000[ \t\r]*$/m, 'PORT=26514');
    if (after !== before) {
      fs.writeFileSync(envPath + '.tmp', after, { mode: 0o600 });
      fs.renameSync(envPath + '.tmp', envPath);
      console.log('포트를 3000에서 26514로 옮겨요. 곧 다시 시작해요.');
      process.exit(0);
    }
  } catch (e) { console.error(`포트 옮기기에 실패했어요(3000 그대로 쓰고 26514도 함께 열어요): ${e.message}`); }
}
// 옮기지 못한 경우를 위해: 3000으로 떠 있으면 26514도 같이 연다
if (PORT === 3000) {
  const alt = http.createServer(HTTP_OPTS, server.listeners('request')[0]);
  alt.on('error', (e) => console.error(`보조 포트 26514를 열지 못했어요: ${e.message}`));
  alt.listen(26514, HOST);
}

server.listen(PORT, HOST, () => {
  console.log(`Claude Chat: http://${HOST}:${PORT}  (${GAMJA_HOME ? `home: ${GAMJA_HOME}` : `projects: ${PROJECTS_DIR}`}, code ${RUNNING_HASH})`);
  if (GAMJA_HOME) { // 새 구조의 폴더를 미리 만들어 둔다
    for (const d of [DATA_DIR, CREWS_DIR, WORK_BASE, TRASH_DIR]) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) { console.error(`폴더를 만들지 못했어요: ${d} (${e.message})`); } }
  }
  loadProjectConf(); // 두뇌 옮기기가 크루 설정을 읽어야 하므로 먼저 읽는다
  migrateRoomTrash();
  migrateCrewBrains();
  migrateNicks();
  purgeTrash();
  cleanExportTmp();
  setInterval(writeActivityState, 500).unref();
  importFlow.startup(); // 가져오기 임시 파일 정리 (2단계)
  importFlow.recover().catch((e) => console.error('가져오기 복구 오류:', e.message)); // 끝나기 전에는 관련 API가 503 (3단계)
  setInterval(purgeTrash, 6 * 3600 * 1000).unref();
  // ⏰ 예약된 일: 켜진 뒤 1분(재시작 보고가 먼저 돌게) 뒤부터 30초마다 본다. 검사용 임시 감자알은 돌리지 않는다
  if (SUPERVISED) setTimeout(() => { schedTick(); setInterval(schedTick, 30000).unref(); }, 60000).unref();
  setInterval(cleanExportTmp, 5 * 60 * 1000).unref(); // 내려받지 않고 남은 임시 zip을 기한(15분)이 지나면 지운다
  // 재시작/복구 결과를 채팅에 알림
  let pending = null;
  try { pending = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')); } catch {}
  fs.rmSync(PENDING_FILE, { force: true });
  const freshNotes = syncWhatsNew(!!(pending && pending.update)); // 이번에 들어온 "바뀐 내용" (업데이트 기록에 붙인다)
  const project = pending && resolveProject(pending.project) ? pending.project : 'gamja';
  const depth = pending ? (pending.depth || 0) + 1 : 1;
  if (fs.existsSync(ROLLBACK_NOTE)) {
    fs.rmSync(ROLLBACK_NOTE, { force: true });
    if (resolveProject(project)) {
      addNotice(project, '⚠️ 새 코드로 띄운 서버가 계속 죽어서, 마지막으로 잘 돌던 버전으로 자동 복구했어요.');
      // 알림과 같은 순간에 실행을 등록해야, 화면이 언제 기록을 읽어도 "진행 중"으로 보인다
      runAuto(project, AUTO_MSG.rolledBack(), depth, '🤖 복구 사실을 Claude에게 전달했어요. 원인을 살피는 중...');
    }
  } else if (pending && pending.update) {
    recordUpdate(pending.update, freshNotes); // 자동 업데이트는 대화에 안내를 남기지 않고, 화면의 짧은 알림과 설정의 업데이트 기록으로 알린다
  } else if (pending && resolveProject(project)) {
    addNotice(project, `${pending.text} (코드 ${RUNNING_HASH})`);
    // Claude가 직접 "반영 완료"를 보고하도록 결과를 전달
    if (pending.followUp) runAuto(project, AUTO_MSG.restarted(RUNNING_HASH), depth, '🤖 Claude가 반영 결과를 확인하는 중...');
  }
  setTimeout(saveStableVersion, 30000).unref();
  startAutoUpdate();
  startNodeUpgrade();
  setTimeout(prepareDefaultKits, 90 * 1000).unref(); // 시작하고 1분 반쯤 뒤, 그리고 답변이 없을 때마다 조용히 확인
  setInterval(prepareDefaultKits, 15 * 60 * 1000).unref();
  readClaudeInfo();
  loadProjectConf();
  migrateRoomDirs();
  loadTunnelState(); // 재시작 전에 켜 둔 터널이 아직 살아 있으면 그 주소를 그대로 쓴다
  appRunner.restore().catch((e) => console.error('켜 둔 앱을 다시 켜지 못했어요:', e.message)); // 재시작 전에 켜 두었던 앱
});

// 감자알이 왜 꺼졌는지 남긴다 (이사오기 올리기 중 끊김 원인을 찾기 위한 기록). 꺼지는 동작은 그대로다
function crashLog(msg) { try { fs.appendFileSync(path.join(DATA_DIR, 'import-debug.log'), `${new Date().toISOString()} pid=${process.pid} ${msg}\n`); } catch {} }
process.on('uncaughtException', (e, origin) => { crashLog(`오류로 꺼짐(${origin}): ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`); console.error(e); process.exit(1); });
process.on('exit', (code) => { try { appRunner.killAll(); } catch {} crashLog(`꺼짐 code=${code}`); });
function shutdown(sig) {
  crashLog(`신호 받음 ${typeof sig === 'string' ? sig : ''}`);
  for (const c of running.values()) c.kill('SIGINT');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
