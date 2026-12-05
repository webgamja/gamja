#!/usr/bin/env node
// gamja-make: 크루(Claude)가 문서·그림·영상·소리 파일을 만들 때 쓰는 한 가지 명령.
// 안전 규칙: ① 이 크루 폴더(현재 폴더) 안의 파일만 읽고 쓴다 ② 정해 둔 프로그램을 정해 둔 방법으로만 부른다 (쉘을 쓰지 않는다) ③ 점(.)으로 시작하는 파일은 다루지 않는다.
// 의존성 없음 (Node 기본 기능만). 필요한 프로그램(pandoc, rsvg-convert, ffmpeg, python3)은 감자의 "도구 상자"에서 설치한다.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CWD = process.cwd();
function die(msg) { console.error(`오류: ${msg}`); process.exit(1); }

// 이 크루 폴더 안의 파일 경로만 받는다 (.., 바깥 경로, 숨김 파일은 막는다)
function inside(p, { mustExist = false } = {}) {
  if (!p) die('파일 이름이 빠졌어요.');
  const abs = path.resolve(CWD, p);
  if (abs !== CWD && !abs.startsWith(CWD + path.sep)) die(`이 크루 폴더 안의 파일만 쓸 수 있어요: ${p}`);
  // 방 폴더 안쪽 경로만 본다 (채팅방 폴더는 /root/projects/.rooms/… 처럼 점 폴더 안에 있다)
  if (path.relative(CWD, abs).split(path.sep).some((s) => s.startsWith('.') && s !== '')) die(`점(.)으로 시작하는 파일·폴더는 쓸 수 없어요: ${p}`);
  if (mustExist && !fs.existsSync(abs)) die(`파일이 없어요: ${p}`);
  return abs;
}
const ext = (p) => path.extname(p).toLowerCase();
function need(cmd, kit) {
  const r = spawnSync('which', [cmd], { encoding: 'utf8' });
  if (r.status !== 0) die(`"${cmd}"이(가) 설치돼 있지 않아요. 사용자에게 "더보기 → 도구 상자 → ${kit}"를 설치해 달라고 알려 주세요.`);
}
function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 10 * 60 * 1000 });
  if (r.error) die(`${cmd} 실행에 실패했어요: ${r.error.message}`);
  if (r.status !== 0) die(`${cmd}가 실패했어요.\n${String(r.stderr || r.stdout).slice(-1200)}`);
}
function capture(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 60 * 1000 });
  if (r.error || r.status !== 0) die(`${cmd}가 실패했어요.\n${String(r.stderr || (r.error && r.error.message) || '').slice(-600)}`);
  return r.stdout;
}
// 임시 폴더 (끝나면 지운다)
let TMP = '';
function tmpDir() {
  if (!TMP) { TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gamja-make-')); process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 무시 */ } }); }
  return TMP;
}
// 한글 글꼴 (문서·그림 도구가 같이 설치하는 Noto CJK)
const FONT_DIR = '/usr/share/fonts/opentype/noto';
const fontFile = (bold) => { const f = path.join(FONT_DIR, bold ? 'NotoSansCJK-Bold.ttc' : 'NotoSansCJK-Regular.ttc'); return fs.existsSync(f) ? f : ''; };
// 아이폰 사진(HEIC)은 먼저 JPG로 바꿔서 쓴다
let heicN = 0;
function readable(file) {
  if (!['.heic', '.heif'].includes(ext(file))) return file;
  need('heif-convert', '사진 도구');
  const out = path.join(tmpDir(), `heic-${++heicN}.jpg`);
  run('heif-convert', ['-q', '92', file, out]);
  return out;
}
// ImageMagick 글자: %는 특수 기호, 맨 앞 @는 "파일에서 읽기"라서 막는다
const imText = (s) => String(s).slice(0, 200).replace(/%/g, '%%').replace(/^@/, '\\@');
// 한 줄이 너무 길면 대략 n글자마다 줄을 바꾼다 (띄어쓰기 기준)
function wrap(s, n) {
  const out = []; let cur = '';
  for (const w of String(s).trim().split(/\s+/)) {
    if (cur && (cur + ' ' + w).length > n) { out.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w;
    while (cur.length > n + 4) { out.push(cur.slice(0, n)); cur = cur.slice(n); }
  }
  if (cur) out.push(cur);
  return out.slice(0, 4).join('\n');
}
// --이름 값 옵션을 뽑고 나머지 인자를 돌려준다
function takeOpts(args, names) {
  const opts = {}; const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      if (!names.includes(args[i])) die(`알 수 없는 옵션이에요: ${args[i]}`);
      if (i + 1 >= args.length) die(`${args[i]} 다음에 값이 빠졌어요.`);
      opts[args[i]] = args[++i];
    } else rest.push(args[i]);
  }
  return { opts, rest };
}
const outOk = (out) => { if (!fs.existsSync(out) || fs.statSync(out).size === 0) die('결과 파일이 만들어지지 않았어요.'); console.log(`만들었어요: ${path.relative(CWD, out)}`); };

// 한글 글꼴을 쓰도록 PDF용 스타일을 임시 파일로 만든다
function pdfCss() {
  const f = path.join(os.tmpdir(), `gamja-pdf-${process.pid}.css`);
  fs.writeFileSync(f, "@page { size: A4; margin: 20mm; } body { font-family: 'Noto Sans CJK KR', 'Noto Sans CJK', sans-serif; line-height: 1.6; font-size: 11pt; } table { border-collapse: collapse; } td, th { border: 1px solid #999; padding: 4px 8px; }");
  return f;
}

const PY_SHEET = [
  'import sys, csv',
  'from openpyxl import Workbook',
  'wb = Workbook(); ws = wb.active',
  "with open(sys.argv[1], newline='', encoding='utf-8-sig') as f:",
  '    for row in csv.reader(f):',
  '        out = []',
  '        for c in row:',
  '            try: out.append(float(c) if "." in c else int(c))',
  '            except ValueError: out.append(c)',
  '        ws.append(out)',
  'wb.save(sys.argv[2])',
].join('\n');

const PY_AUDIO = [
  'import sys, json, math, wave, struct',
  "data = json.load(open(sys.argv[1], encoding='utf-8'))",
  "bpm = data.get('bpm', 120) if isinstance(data, dict) else 120",
  "seq = data.get('notes', []) if isinstance(data, dict) else data",
  'rate = 22050',
  "names = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}",
  'def freq(n):',
  "    if not n or str(n).lower() in ('r', 'rest'): return 0",
  '    n = str(n); base = names[n[0].upper()]; i = 1',
  "    if len(n) > 1 and n[1] in '#b':",
  "        base += 1 if n[1] == '#' else -1; i = 2",
  '    octv = int(n[i:] or 4)',
  '    return 440.0 * 2 ** ((12 * (octv + 1) + base - 69) / 12)',
  'frames = bytearray(); spb = 60.0 / bpm',
  'for item in seq[:500]:',
  "    note = item.get('note') if isinstance(item, dict) else item[0]",
  "    beats = float(item.get('beats', 1) if isinstance(item, dict) else item[1])",
  '    f = freq(note); n = int(rate * spb * min(beats, 16))',
  '    for k in range(n):',
  '        env = min(1.0, k / 200, (n - k) / 400)',
  '        v = 0 if f == 0 else int(12000 * env * math.sin(2 * math.pi * f * k / rate))',
  "        frames += struct.pack('<h', v)",
  "w = wave.open(sys.argv[2], 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(bytes(frames)); w.close()",
].join('\n');

const HELP = `gamja-make 사용법 (이 크루 폴더 안의 파일만 다룰 수 있어요)

  doc <글.md> <결과.docx|pdf|html|pptx>   마크다운 글을 워드·PDF·웹·파워포인트 문서로 (제목은 #, 소제목은 ##. pptx는 ## 마다 한 장)
  sheet <표.csv> <결과.xlsx>               CSV 표를 엑셀 파일로
  image <그림.svg> <결과.png> [가로픽셀]    SVG 그림을 PNG로 (기본 가로 1080)
  video <결과.mp4> <한장당초> <소리파일|-> <사진1> <사진2> ...   사진을 이어 붙인 슬라이드 영상 (소리가 필요 없으면 -)
  reel <결과.mp4> <한장당초> <소리파일|-> <사진1> <사진2> ... [--text 자막.txt]
                                           세로 릴스·쇼츠 영상 (1080x1920). 흐린 배경 위에 사진, 장마다 부드러운 전환.
                                           자막.txt는 사진마다 한 줄씩 (빈 줄이면 그 사진은 자막 없음)
  photo <원본> <결과.jpg|png|webp> [--crop 1:1|4:5|9:16|16:9] [--resize 1080x1080|1080] [--text 글자] [--mark 워터마크]
                                           사진 자르기(가운데 기준)·크기 줄이기·아래쪽 글자·오른쪽 아래 워터마크. 아이폰 HEIC도 돼요.
                                           결과에는 촬영 위치 같은 정보를 남기지 않아요
  grid <결과.jpg> <열수> <사진1> <사진2> ...   사진 여러 장을 바둑판처럼 한 장으로 모으기 (최대 36장)
  qr <내용> <결과.png> [칸크기]            주소나 글을 QR 코드 그림으로 (칸크기 3~30, 기본 10). 내용에 띄어쓰기가 있으면 따옴표로 감싸기
  audio <악보.json> <결과.wav>             악보 JSON을 소리로. 예) {"bpm":120,"notes":[{"note":"C4","beats":1},{"note":"E4","beats":1},{"note":"rest","beats":0.5}]}
  saju <YYYY-MM-DD> <HH:MM|모름> [남|여]    사주(년·월·일·시 기둥, 오행, 십성, 대운)를 계산. 양력이 기본, 음력이면 --lunar (윤달은 --leap도). 예) saju 1990-05-15 14:30 남 / saju 1990-04-21 14:30 여 --lunar  (옵션: --lon 127 --tz 9 --zasi yaja|jo --no-correction)
  serve [옵션] -- <시작명령>               만든 웹 서버를 잠깐 켜서 확인하고 자동으로 끈다. 예) serve --path / --path /api/hello -- node server.js
                                           옵션: --path <주소> (여러 번 가능, 기본 /) --port <번호> (앱이 포트를 직접 정해 둘 때) --wait <초> (켜지길 기다리는 시간, 기본 20) --time <초> (전체 제한, 기본 60)
                                           시작명령은 node <파일> / npm start / npm run <이름> / python3 <파일> 만 돼요. 서버는 끝나면 반드시 꺼져요
  app start [--port 번호] -- <시작명령>    웹 서버를 계속 켜 두기 (감자알이 맡아서 대화와 상관없이 켜져 있어요. 포트를 안 쓰면 8080부터 빈 번호)
  app stop | status | log [줄수] | restart 끄기 / 상태 보기 / 서버 기록 마지막 부분 / 코드를 고친 뒤 다시 켜기
                                           한 방에 하나, 폰 전체에 3개까지. 앱이 스스로 꺼지면 다시 켜지 않아요 (status·log로 원인 확인)
  schedule add --time 09:00 --days 매일|평일|주말|월,수,금 --title <이름> [--no-confirm] -- <맡길 일>
  schedule add --in 3분 | --at 14:20 | --at "내일 09:00" --title <이름> -- <맡길 일>   한 번만 하는 예약 (하고 나면 지워져요)
                                           정해진 요일·시각에 이 방의 크루에게 일을 맡기는 예약. 등록 카드가 뜨고 사용자가 눌러야 등록돼요.
                                           기본으로 결과를 확인 카드(review)로 받아요. --no-confirm이면 확인 없이 일만 해요
  schedule list | remove <번호>            이 방의 예약 보기 / 지우기
  review --title <제목> --text <본문.md|글> [파일…]  게시·발송할 글과 사진·영상을 사용자에게 확인받는 카드. 확정 전에는 아무 데도 올리지 않아요
                                           --to youtube,instagram: 확정하면 감자알이 영상(mp4 하나)을 그곳에 올려요 (인스타는 릴스)
  help                                     이 설명

재료 파일(.md .csv .svg .json .txt)은 먼저 Write로 만든 뒤 위 명령을 실행하세요.`;


// 서버 시험: 이 크루 폴더에서 시작명령을 켜고, 응답을 확인하고, 반드시 끈다 (뒤에 남는 프로그램을 만들지 않는다)
function freePort() {
  return new Promise((ok, fail) => { const srv = require('net').createServer(); srv.once('error', fail); srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => ok(port)); }); });
}
function httpGet(port, urlPath) {
  return new Promise((ok) => {
    const req = require('http').get({ host: '127.0.0.1', port, path: urlPath, timeout: 8000, headers: { 'User-Agent': 'gamja-serve' } }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n <= 4000) chunks.push(c); });
      res.on('end', () => ok({ status: res.statusCode, type: String(res.headers['content-type'] || ''), bytes: n, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(); ok({ error: '8초 안에 답이 없어요' }); });
    req.on('error', (e) => ok({ error: e.code || e.message }));
  });
}
async function serveTest(args) {
  const sep = args.indexOf('--');
  if (sep < 0 || sep === args.length - 1) die('시작명령이 빠졌어요. 예) serve --path / -- node server.js');
  const opts = args.slice(0, sep);
  const cmdv = args.slice(sep + 1);
  const paths = []; let fixedPort = 0; let waitS = 20; let timeS = 60;
  for (let i = 0; i < opts.length; i++) {
    const o = opts[i], v = opts[i + 1];
    if (o === '--path') { if (!v || !v.startsWith('/')) die('--path 다음에는 /로 시작하는 주소가 와야 해요.'); paths.push(v); i++; }
    else if (o === '--port') { fixedPort = Number(v); if (!Number.isInteger(fixedPort) || fixedPort < 1024 || fixedPort > 65535) die('--port는 1024~65535 사이 숫자여야 해요.'); i++; }
    else if (o === '--wait') { waitS = Math.min(60, Math.max(3, Number(v) || 20)); i++; }
    else if (o === '--time') { timeS = Math.min(120, Math.max(10, Number(v) || 60)); i++; }
    else die(`알 수 없는 옵션이에요: ${o}`);
  }
  if (!paths.length) paths.push('/');
  // 시작명령: 정해 둔 프로그램만, 쉘 없이, 이 폴더 안의 파일만
  const [prog, ...rest] = cmdv;
  const cmdErr = require('./app-runner.js').checkStartCmd(cmdv, CWD); // 계속 켜 두기(app)와 같은 검사
  if (cmdErr) die(cmdErr);
  need(prog, '개발 도구');
  const port = fixedPort || await freePort();
  if (fixedPort && await httpGet(port, '/').then((r) => !r.error)) die(`${port}번 포트는 이미 쓰고 있어요. 다른 번호를 쓰거나 --port 없이 실행해 주세요.`);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG || 'C.UTF-8', TMPDIR: process.env.TMPDIR, NODE_ENV: 'development', PORT: String(port), HOST: '127.0.0.1' };
  const child = require('child_process').spawn(prog, rest, { cwd: CWD, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = ''; let exited = null;
  const grab = (c) => { log = (log + c).slice(-3000); };
  child.stdout.on('data', grab); child.stderr.on('data', grab);
  child.on('exit', (code, sig) => { exited = { code, sig }; });
  child.on('error', (e) => { exited = { code: -1, sig: e.message }; });
  const killAll = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* 이미 끝남 */ } setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ } }, 1500).unref(); };
  const hard = setTimeout(() => { console.error('오류: 전체 제한 시간이 지나서 서버를 끄고 멈췄어요.'); killAll(); setTimeout(() => process.exit(1), 1700); }, timeS * 1000);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { killAll(); setTimeout(() => process.exit(1), 1700); });
  process.on('exit', () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 끝남 */ } });
  console.log(`서버를 켜는 중: ${cmdv.join(' ')}  (포트 ${port}${fixedPort ? '' : ', PORT 환경변수로 전달'})`);
  // 켜질 때까지 기다린다 (어떤 응답이든 오면 켜진 것)
  let up = false;
  const t0 = Date.now();
  while (!exited && Date.now() - t0 < waitS * 1000) {
    const r = await httpGet(port, '/');
    if (!r.error) { up = true; break; }
    await new Promise((ok) => setTimeout(ok, 400));
  }
  let bad = 0;
  if (!up) {
    bad = 1;
    console.log(exited ? `서버가 바로 꺼졌어요 (종료 코드 ${exited.code}${exited.sig ? ', ' + exited.sig : ''}).` : `${waitS}초 안에 ${port}번 포트에서 응답이 오지 않았어요. 앱이 PORT 환경변수를 안 쓰면 --port 옵션으로 앱의 포트를 알려 주세요.`);
  } else {
    console.log(`켜졌어요 (${((Date.now() - t0) / 1000).toFixed(1)}초)`);
    for (const pth of paths) {
      const r = await httpGet(port, pth);
      if (r.error) { bad = 1; console.log(`GET ${pth} → 실패: ${r.error}`); continue; }
      if (r.status >= 500) bad = 1;
      const text = !r.type || /text|json|xml|javascript/.test(r.type) ? r.body.replace(/\s+/g, ' ').slice(0, 300) : `(${r.type || '알 수 없는 형식'})`;
      console.log(`GET ${pth} → ${r.status} ${r.type.split(';')[0]} ${r.bytes}바이트\n    ${text}`);
    }
  }
  if (log.trim()) console.log(`--- 서버가 남긴 글 (마지막 부분) ---\n${log.trim().slice(-1200)}\n---`);
  clearTimeout(hard);
  killAll();
  await new Promise((ok) => { const w = setInterval(() => { if (exited) { clearInterval(w); ok(); } }, 100); setTimeout(() => { clearInterval(w); ok(); }, 2500); });
  console.log('서버를 껐어요.');
  process.exit(bad);
}

// 계속 켜 두기: 감자알에게 부탁해서 켜고 끈다 (이 명령은 바로 끝나고, 앱은 감자알이 맡는다)
function appCtl(args) {
  const [action, ...rest] = args;
  if (!['start', 'stop', 'status', 'log', 'restart'].includes(action)) die('app 다음에는 start / stop / status / log / restart 중 하나를 써 주세요.');
  const url = process.env.GAMJA_APP_URL, room = process.env.GAMJA_APP_ROOM, key = process.env.GAMJA_APP_KEY;
  if (!url || !room || !key) die('이 방에서는 앱을 켜 둘 수 없어요. (감자 채팅방에서만 쓸 수 있어요. 감자를 업데이트했다면 새 대화에서 다시 해 주세요)');
  const body = { action, room, key, cwd: CWD };
  if (action === 'start') {
    const sep = rest.indexOf('--');
    if (sep < 0 || sep === rest.length - 1) die('시작명령이 빠졌어요. 예) app start --port 8080 -- node server.js');
    const opts = rest.slice(0, sep);
    for (let i = 0; i < opts.length; i++) {
      if (opts[i] === '--port') { body.port = Number(opts[++i]); if (!Number.isInteger(body.port)) die('--port 다음에는 숫자가 와야 해요.'); }
      else die(`알 수 없는 옵션이에요: ${opts[i]}`);
    }
    body.cmd = rest.slice(sep + 1);
    const bad = require('./app-runner.js').checkStartCmd(body.cmd, CWD);
    if (bad) die(bad);
  }
  if (action === 'log') body.lines = Number(rest[0]) || 60;
  const data = JSON.stringify(body);
  const u = new URL('/api/apps/ctl', url);
  const req = require('http').request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', timeout: 40000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
    let txt = '';
    res.on('data', (c) => { txt += c; });
    res.on('end', () => {
      let r; try { r = JSON.parse(txt); } catch { die(`감자알의 답을 읽지 못했어요 (${res.statusCode}).`); }
      const st = { running: '🟢 켜져 있어요', starting: '⏳ 켜는 중', stopping: '⏳ 끄는 중', stopped: '⚪ 꺼져 있어요', crashed: '🔴 꺼졌어요 (오류)' };
      const when = (ms) => (ms ? new Date(ms).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }) : '-');
      if (r.app) {
        const ap = r.app;
        console.log(`${st[ap.state] || ap.state}  포트 ${ap.port}  (http://localhost:${ap.port})`);
        console.log(`시작명령: ${ap.cmd}${ap.dir ? `  (폴더 ${ap.dir})` : ''}`);
        console.log(`켠 시각: ${when(ap.startedAt)}${ap.state === 'running' ? '' : `  · 꺼진 시각: ${when(ap.endedAt)}${ap.exitCode !== null ? ` · 종료 코드 ${ap.exitCode}` : ''}`}`);
        if (ap.note) console.log(`메모: ${ap.note}`);
      } else if (action === 'status') console.log('이 방에서 켠 앱이 없어요.');
      if (r.log !== undefined) console.log(r.log ? `--- 서버 기록 (마지막 부분) ---\n${r.log}\n---` : '(남은 기록이 없어요)');
      if (r.error) die(r.error);
      if (action === 'start' || action === 'restart') console.log('사용자는 폰 크롬에서 위 주소를 열면 돼요. 끄기 전까지 계속 켜져 있어요.');
      if (action === 'stop') console.log('앱을 껐어요.');
    });
  });
  req.on('timeout', () => { req.destroy(); die('감자알의 답이 늦어요. 잠시 뒤 app status로 확인해 주세요.'); });
  req.on('error', (e) => die(`감자알에 연결하지 못했어요: ${e.message}`));
  req.end(data);
}

// 예약된 일·확인 카드: 감자알에게 이 방의 열쇠로 부탁한다 (등록·확정은 사용자가 카드에서 누른다)
function schedPost(body, done) {
  const url = process.env.GAMJA_URL, project = process.env.GAMJA_SCHED_PROJECT, key = process.env.GAMJA_SCHED_KEY;
  if (!url || project === undefined || !key) die('이 방에서는 예약·확인 카드를 쓸 수 없어요. (감자를 업데이트했다면 새 대화에서 다시 해 주세요)');
  const data = JSON.stringify({ ...body, project, key, cwd: CWD });
  const u = new URL('/api/sched/ctl', url);
  const req = require('http').request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', timeout: 20000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
    let txt = '';
    res.on('data', (c) => { txt += c; });
    res.on('end', () => {
      let r; try { r = JSON.parse(txt); } catch { die(`감자알의 답을 읽지 못했어요 (${res.statusCode}).`); }
      if (r.error) die(r.error);
      done(r);
    });
  });
  req.on('timeout', () => { req.destroy(); die('감자알의 답이 늦어요. 잠시 뒤 다시 해 주세요.'); });
  req.on('error', (e) => die(`감자알에 연결하지 못했어요: ${e.message}`));
  req.end(data);
}
const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
const daysText = (d) => (d.length === 7 ? '매일' : d.join(',') === '1,2,3,4,5' ? '평일' : d.join(',') === '0,6' ? '주말' : d.map((i) => DAY_NAMES[i]).join(','));
function scheduleCmd(args) {
  const [action, ...rest] = args;
  if (action === 'list') return schedPost({ action: 'list' }, (r) => {
    if (!r.items.length) return console.log('이 방에 예약된 일이 없어요.');
    for (const it of r.items) console.log(`${it.id}  ${it.once ? '한 번 ' + it.once : daysText(it.days)} ${it.time}  ${it.title}${it.paused ? '  (멈춤)' : ''}${it.confirm ? '' : '  (확인 없이)'}\n    ${it.prompt.replace(/\s+/g, ' ').slice(0, 120)}`);
  });
  if (action === 'remove') {
    if (!rest[0]) die('지울 예약 번호를 써 주세요. schedule list로 볼 수 있어요.');
    return schedPost({ action: 'remove', id: rest[0] }, () => console.log('예약을 지웠어요.'));
  }
  if (action !== 'add') die('schedule 다음에는 add / list / remove 중 하나를 써 주세요.');
  const sep = rest.indexOf('--');
  if (sep < 0 || sep === rest.length - 1) die('맡길 일이 빠졌어요. 예) schedule add --time 09:00 --days 매일 --title "인스타 콘텐츠" -- "오늘의 감자 인스타 게시물을 만들어 줘"');
  const body = { action: 'add', prompt: rest.slice(sep + 1).join(' ') };
  const opts = rest.slice(0, sep);
  for (let i = 0; i < opts.length; i++) {
    const o = opts[i];
    if (o === '--time') body.time = opts[++i];
    else if (o === '--in') body.in = opts[++i];
    else if (o === '--at') body.at = opts[++i];
    else if (o === '--days') body.days = opts[++i];
    else if (o === '--title') body.title = opts[++i];
    else if (o === '--no-confirm') body.confirm = false;
    else die(`알 수 없는 옵션이에요: ${o}`);
  }
  if (!body.time && body.in === undefined && body.at === undefined) die('반복이면 --time 09:00 --days 매일, 한 번만이면 --in 3분 또는 --at 14:20 처럼 써 주세요.');
  schedPost(body, (r) => console.log(r.message));
}
function reviewCmd(args) {
  const body = { action: 'review', files: [] };
  for (let i = 0; i < args.length; i++) {
    const o = args[i];
    if (o === '--title') body.title = args[++i];
    else if (o === '--to') body.to = String(args[++i] || '').split(',');
    else if (o === '--text') {
      const v = args[++i] || '';
      const f = path.resolve(CWD, v);
      // 파일 이름이면 내용을 읽고, 아니면 글 그대로
      let st = null; try { st = fs.statSync(f); } catch { /* 글 그대로 */ }
      body.text = st && st.isFile() ? fs.readFileSync(f, 'utf8') : v;
    } else if (o.startsWith('--')) die(`알 수 없는 옵션이에요: ${o}`);
    else body.files.push(o);
  }
  schedPost(body, (r) => console.log(r.message));
}

const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'serve') { serveTest(a).catch((e) => die(e.message)); } else
if (cmd === 'app') { appCtl(a); } else
if (cmd === 'schedule') { scheduleCmd(a); } else
if (cmd === 'review') { reviewCmd(a); } else
switch (cmd) {
  case 'saju': { // 사주 계산은 외부 프로그램이 필요 없어서 도구 상자 설치 없이 쓸 수 있다
    try { console.log(require('./saju.js').run(a)); } catch (e) { die(e.message); }
    break;
  }
  case 'doc': {
    const [src, dest] = a;
    const input = inside(src, { mustExist: true });
    const out = inside(dest);
    const e = ext(dest);
    if (!['.docx', '.pdf', '.html', '.pptx'].includes(e)) die('결과 파일은 .docx .pdf .html .pptx 중 하나여야 해요.');
    need('pandoc', '문서 도구');
    if (e === '.pdf') {
      need('weasyprint', '문서 도구');
      run('pandoc', [input, '-o', out, '--pdf-engine=weasyprint', '--css', pdfCss(), '-s', '--metadata', `title=${path.basename(src, path.extname(src))}`]);
    } else if (e === '.html') {
      run('pandoc', [input, '-o', out, '-s', '--metadata', `title=${path.basename(src, path.extname(src))}`]);
    } else {
      run('pandoc', [input, '-o', out]);
    }
    outOk(out);
    break;
  }
  case 'sheet': {
    const [src, dest] = a;
    const input = inside(src, { mustExist: true });
    const out = inside(dest);
    if (ext(dest) !== '.xlsx') die('결과 파일은 .xlsx여야 해요.');
    need('python3', '문서 도구');
    run('python3', ['-c', PY_SHEET, input, out]);
    outOk(out);
    break;
  }
  case 'image': {
    const [src, dest, width] = a;
    const input = inside(src, { mustExist: true });
    const out = inside(dest);
    if (ext(src) !== '.svg' || ext(dest) !== '.png') die('image는 .svg를 .png로 바꿔요.');
    const w = Math.min(4000, Math.max(16, parseInt(width || '1080', 10) || 1080));
    need('rsvg-convert', '그림 도구');
    run('rsvg-convert', ['-w', String(w), input, '-o', out]);
    outOk(out);
    break;
  }
  case 'video': {
    const [dest, secs, audio, ...pics] = a;
    const out = inside(dest);
    if (ext(dest) !== '.mp4') die('결과 파일은 .mp4여야 해요.');
    if (!pics.length) die('사진을 한 장 이상 적어 주세요.');
    if (pics.length > 60) die('사진은 60장까지만 쓸 수 있어요.');
    const per = Math.min(30, Math.max(0.5, parseFloat(secs) || 3));
    need('ffmpeg', '영상·소리 도구');
    const files = pics.map((p) => inside(p, { mustExist: true }));
    const list = path.join(os.tmpdir(), `gamja-video-${process.pid}.txt`);
    // 마지막 사진은 한 번 더 적어 줘야 끝까지 보인다 (ffmpeg concat 규칙)
    const lines = files.flatMap((f) => [`file '${f.replace(/'/g, "'\\''")}'`, `duration ${per}`]);
    lines.push(`file '${files[files.length - 1].replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(list, lines.join('\n'));
    const args = ['-y', '-f', 'concat', '-safe', '0', '-i', list];
    if (audio && audio !== '-') args.push('-i', inside(audio, { mustExist: true }));
    args.push('-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p', '-r', '25');
    if (audio && audio !== '-') args.push('-shortest');
    args.push(out);
    run('ffmpeg', args);
    outOk(out);
    break;
  }
  case 'reel': {
    const { opts, rest } = takeOpts(a, ['--text']);
    const [dest, secs, audio, ...pics] = rest;
    const out = inside(dest);
    if (ext(dest) !== '.mp4') die('결과 파일은 .mp4여야 해요.');
    if (!pics.length) die('사진을 한 장 이상 적어 주세요.');
    if (pics.length > 60) die('사진은 60장까지만 쓸 수 있어요.');
    const per = Math.min(30, Math.max(1, parseFloat(secs) || 3));
    need('ffmpeg', '영상·소리 도구');
    const files = pics.map((p) => inside(p, { mustExist: true }));
    const audioIn = audio && audio !== '-' ? inside(audio, { mustExist: true }) : '';
    const caps = opts['--text'] ? fs.readFileSync(inside(opts['--text'], { mustExist: true }), 'utf8').split(/\r?\n/) : [];
    const font = fontFile(true);
    const dir = tmpDir();
    const fade = Math.min(0.4, per / 4);
    // 사진마다 짧은 영상 조각을 만들고 (흐린 배경 + 가운데 사진 + 앞뒤 전환 + 자막) 마지막에 이어 붙인다. 폰 메모리를 아끼려고 한 장씩.
    const segs = files.map((f, i) => {
      const seg = path.join(dir, `seg-${String(i).padStart(3, '0')}.mp4`);
      let vf = '[0:v]split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=12:2,scale=1080:1920,eq=brightness=-0.08[bg];'
        + '[b]scale=1080:1920:force_original_aspect_ratio=decrease[fg];'
        + `[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p,fade=t=in:st=0:d=${fade},fade=t=out:st=${(per - fade).toFixed(2)}:d=${fade}`;
      const cap = (caps[i] || '').trim();
      if (cap) {
        // 줄바꿈 글자가 네모로 보이는 글꼴이 있어서 줄마다 따로 그린다
        wrap(cap, 14).split('\n').forEach((ln, j) => {
          const tf = path.join(dir, `cap-${i}-${j}.txt`);
          fs.writeFileSync(tf, ln);
          vf += `,drawtext=${font ? `fontfile=${font}` : 'font=sans'}:textfile=${tf}:expansion=none:fontsize=64:fontcolor=white:box=1:boxcolor=black@0.45:boxborderw=20:x=(w-text_w)/2:y=h*0.72+${j * 104}`;
        });
      }
      run('ffmpeg', ['-y', '-loop', '1', '-framerate', '30', '-t', String(per), '-i', readable(f), '-filter_complex', vf, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-r', '30', seg]);
      return seg;
    });
    const list = path.join(dir, 'list.txt');
    fs.writeFileSync(list, segs.map((s) => `file '${s}'`).join('\n'));
    const total = per * files.length;
    const args = ['-y', '-f', 'concat', '-safe', '0', '-i', list];
    if (audioIn) args.push('-i', audioIn, '-map', '0:v', '-map', '1:a', '-af', `afade=t=out:st=${Math.max(0, total - 1.5).toFixed(2)}:d=1.5`, '-c:a', 'aac', '-b:a', '160k');
    args.push('-c:v', 'copy', '-t', String(total), '-movflags', '+faststart', out);
    run('ffmpeg', args);
    outOk(out);
    break;
  }
  case 'photo': {
    const { opts, rest } = takeOpts(a, ['--crop', '--resize', '--text', '--mark']);
    const [src, dest] = rest;
    const input = readable(inside(src, { mustExist: true }));
    const out = inside(dest);
    if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext(dest))) die('결과 파일은 .jpg .png .webp 중 하나여야 해요.');
    need('magick', '사진 도구');
    // 돌려 찍은 사진 방향을 먼저 바로잡은 크기
    let [w, h] = capture('magick', [input + '[0]', '-auto-orient', '-format', '%w %h', 'info:']).trim().split(/\s+/).map(Number);
    const args = [input + '[0]', '-auto-orient'];
    if (opts['--crop']) {
      const m = /^(\d{1,2}):(\d{1,2})$/.exec(opts['--crop']);
      if (!m || !+m[1] || !+m[2]) die('--crop은 1:1, 4:5, 9:16 처럼 써 주세요.');
      const r = m[1] / m[2];
      const cw = Math.min(w, Math.round(h * r)), ch = Math.min(h, Math.round(w / r));
      args.push('-gravity', 'center', '-crop', `${cw}x${ch}+0+0`, '+repage');
      w = cw; h = ch;
    }
    if (opts['--resize']) {
      const m = /^(\d{1,5})(?:x(\d{1,5}))?$/.exec(opts['--resize']);
      if (!m) die('--resize는 1080x1080 또는 1080 처럼 써 주세요.');
      const mw = Math.min(8000, +m[1]), mh = Math.min(8000, +(m[2] || m[1] * 100));
      const k = Math.min(1, mw / w, mh / h); // 키우지는 않는다
      args.push('-resize', m[2] ? `${mw}x${mh}>` : `${mw}>`);
      w = Math.round(w * k); h = Math.round(h * k);
    }
    const font = fontFile(true);
    const base = Math.min(w, h);
    if (opts['--text']) {
      args.push(...(font ? ['-font', font] : []), '-gravity', 'south', '-pointsize', String(Math.max(14, Math.round(base / 14))),
        '-fill', 'white', '-undercolor', '#00000088', '-annotate', `+0+${Math.round(h / 16)}`, imText(opts['--text']));
    }
    if (opts['--mark']) {
      args.push(...(font ? ['-font', font] : []), '-gravity', 'southeast', '-pointsize', String(Math.max(12, Math.round(base / 32))),
        '-undercolor', 'none', '-fill', '#FFFFFFAA', '-stroke', '#00000055', '-strokewidth', '1', '-annotate', `+${Math.round(base / 40)}+${Math.round(base / 40)}`, imText(opts['--mark']));
    }
    args.push('-strip', '-quality', '90', out);
    run('magick', args);
    outOk(out);
    break;
  }
  case 'grid': {
    const [dest, colsArg, ...pics] = a;
    const out = inside(dest);
    if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext(dest))) die('결과 파일은 .jpg .png .webp 중 하나여야 해요.');
    const cols = parseInt(colsArg, 10);
    if (!(cols >= 1 && cols <= 6)) die('열수는 1~6 사이 숫자여야 해요. 예) grid 모음.jpg 3 a.jpg b.jpg c.jpg');
    if (!pics.length) die('사진을 한 장 이상 적어 주세요.');
    if (pics.length > 36) die('사진은 36장까지만 모을 수 있어요.');
    need('magick', '사진 도구');
    const files = pics.map((p) => readable(inside(p, { mustExist: true })));
    const cell = Math.round(Math.min(800, 2400 / cols));
    // 칸마다 정사각형으로 가운데를 잘라서 모은다
    run('magick', ['montage', ...files.map((f) => f + '[0]'), '-auto-orient', '-thumbnail', `${cell}x${cell}^`, '-gravity', 'center', '-extent', `${cell}x${cell}`,
      '-tile', `${cols}x`, '-geometry', '+6+6', '-background', 'white', '-strip', '-quality', '90', out]);
    outOk(out);
    break;
  }
  case 'qr': {
    const [text, dest, size] = a;
    if (!text) die('QR에 넣을 내용이 빠졌어요. 예) qr "https://example.com" 큐알.png');
    if (Buffer.byteLength(text) > 1500) die('QR 내용이 너무 길어요 (1500바이트까지).');
    const out = inside(dest);
    if (ext(dest) !== '.png') die('결과 파일은 .png여야 해요.');
    const s = Math.min(30, Math.max(3, parseInt(size || '10', 10) || 10));
    need('qrencode', '사진 도구');
    run('qrencode', ['-o', out, '-s', String(s), '-m', '2', '-l', 'M', '--', text]);
    outOk(out);
    break;
  }
  case 'audio': {
    const [src, dest] = a;
    const input = inside(src, { mustExist: true });
    const out = inside(dest);
    if (ext(dest) !== '.wav') die('결과 파일은 .wav여야 해요.');
    need('python3', '영상·소리 도구');
    run('python3', ['-c', PY_AUDIO, input, out]);
    outOk(out);
    break;
  }
  default:
    console.log(HELP);
    if (cmd && cmd !== 'help') process.exit(1);
}
