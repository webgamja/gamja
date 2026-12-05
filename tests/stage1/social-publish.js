// 📣 게시 계정(유튜브·인스타) + 확인 카드 "확정하고 올리기" 확인. 임시 감자알 + 가짜 구글·페이스북 서버 (실제 계정에는 아무것도 올리지 않는다)
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..', 'data', 'test-work', 'social');
const SERVER = path.join(__dirname, '..', '..', 'server.js');
const PW = 'testpw1234';
const results = [];
const ok = (id, cond, note) => { results.push({ id, pass: !!cond }); console.log(cond ? 'PASS' : 'FAIL', id, cond ? '' : (note || '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rawReq(p, method, path_, { body, headers = {}, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const h = { ...headers, ...(data ? { 'Content-Length': data.length, 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) };
    const r = http.request({ host: '127.0.0.1', port: p, path: path_, method, headers: h }, (res) => {
      let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => { let j = {}; try { j = JSON.parse(s); } catch {} resolve({ status: res.statusCode, json: j, text: s, headers: res.headers }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// ---------- 가짜 구글·페이스북 ----------
const rec = { ytMeta: null, ytBytes: 0, ytAuth: '', igForm: null, igBytes: 0, igAuth: '', igFileSize: '', igFailOnce: false, polls: 0, tokenCalls: [] };
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const form = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
    const j = (status, obj, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
    const p = u.pathname;
    if (p === '/token' && req.method === 'POST') {
      rec.tokenCalls.push(form.grant_type);
      if (form.grant_type === 'authorization_code') {
        if (form.code !== 'good' || !form.code_verifier || form.client_secret !== 'sec-1234567890') return j(400, { error: 'invalid_grant', error_description: 'bad code' });
        return j(200, { access_token: 'yt-at', refresh_token: 'yt-rt-SECRET', expires_in: 1 }); // 곧 만료 → 올릴 때 새로 받는지 본다
      }
      if (form.grant_type === 'refresh_token' && form.refresh_token === 'yt-rt-SECRET') return j(200, { access_token: 'yt-at2', expires_in: 3600 });
      return j(400, { error: 'invalid_grant' });
    }
    if (p === '/youtube/v3/channels') return j(200, { items: [{ id: 'UC1', snippet: { title: '감자채널' } }] });
    if (p === '/upload/youtube/v3/videos' && req.method === 'POST') {
      rec.ytAuth = req.headers.authorization; rec.ytMeta = JSON.parse(raw.toString('utf8'));
      return j(200, {}, { Location: `http://127.0.0.1:${fake.address().port}/upload/youtube/v3/videos?upload_id=abc` });
    }
    if (p === '/upload/youtube/v3/videos' && req.method === 'PUT') { rec.ytBytes = raw.length; return j(201, { id: 'vid123' }); }
    if (p === '/v27.0/oauth/access_token') return u.searchParams.get('fb_exchange_token') === 'short-token-abcdefghijklmnop' ? j(200, { access_token: 'ig-long-SECRET' }) : j(400, { error: { message: 'Invalid OAuth access token', code: 190 } });
    if (p === '/v27.0/me/accounts') return j(200, { data: [{ name: '감자페이지', access_token: 'page-tok-SECRET', instagram_business_account: { id: '1784', username: 'gamja_ig' } }, { name: '빈페이지', access_token: 'x' }] });
    if (p === '/v27.0/1784/media' && req.method === 'POST') {
      if (rec.igFailOnce) { rec.igFailOnce = false; return j(400, { error: { message: 'Temporary failure', code: 2 } }); }
      rec.igForm = form;
      return j(200, { id: 'c1', uri: `http://127.0.0.1:${fake.address().port}/rup/ig-api-upload/v27.0/c1` });
    }
    if (p === '/rup/ig-api-upload/v27.0/c1') { rec.igAuth = req.headers.authorization; rec.igFileSize = req.headers.file_size; rec.igBytes = raw.length; return j(200, { success: true }); }
    if (p === '/v27.0/c1') { rec.polls++; return j(200, { status_code: rec.polls < 2 ? 'IN_PROGRESS' : 'FINISHED' }); }
    if (p === '/v27.0/1784/media_publish') return form.creation_id === 'c1' ? j(200, { id: 'm1' }) : j(400, { error: { message: 'no' } });
    if (p === '/v27.0/m1') return j(200, { permalink: 'https://www.instagram.com/reel/abc/' });
    j(404, { error: 'not found ' + p });
  });
});

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${fake.address().port}`;
  const dir = ROOT;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'data', 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'projects', 'out'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'perm-migration.json'), JSON.stringify({ done: true, at: 1, count: 0, notified: true }));
  const video = crypto.randomBytes(300 * 1024);
  fs.writeFileSync(path.join(dir, 'projects', 'out', 'reel.mp4'), video);
  fs.writeFileSync(path.join(dir, 'projects', 'out', 'pic.png'), 'x');
  const p = 27400 + Math.floor(Math.random() * 300);
  const child = spawn(process.execPath, [SERVER], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(p), APP_PASSWORD: PW, DATA_DIR: path.join(dir, 'data'), PROJECTS_DIR: path.join(dir, 'projects'),
      GAMJA_NO_MIGRATE: '1', CLAUDE_BIN: '/bin/false', GAMJA_HOME: '', ALLOWED_TOOLS: '', CODEX_HOME: path.join(dir, 'codex'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
      GAMJA_TEST_MODE: '1', GAMJA_TEST_SOCIAL_GOOGLE_AUTH: `${base}/auth`, GAMJA_TEST_SOCIAL_GOOGLE_TOKEN: `${base}/token`, GAMJA_TEST_SOCIAL_YT_API: base,
      GAMJA_TEST_SOCIAL_FB_API: base, GAMJA_TEST_SOCIAL_FB_RUPLOAD: `${base}/rup`, GAMJA_TEST_SOCIAL_POLL_MS: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = ''; child.stdout.on('data', (d) => (log += d)); child.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 50; i++) { try { await rawReq(p, 'GET', '/api/me'); break; } catch { await sleep(200); } }
  const lg = await rawReq(p, 'POST', '/api/login', { body: { password: PW } });
  const cookie = String((lg.headers['set-cookie'] || [])[0] || '').split(';')[0];
  const api = (m, u, b, headers) => rawReq(p, m, u, { body: b, cookie, headers: { Origin: `http://127.0.0.1:${p}`, ...(headers || {}) } });
  const SIGN_KEY = crypto.createHash('sha256').update('gamja-egg:' + PW).digest();
  const key = crypto.createHmac('sha256', SIGN_KEY).update('gamja-sched:').digest('base64url');
  const ctl = (body) => rawReq(p, 'POST', '/api/sched/ctl', { body: { project: '', key, cwd: path.join(dir, 'projects'), ...body } });
  try {
    // 1. 처음 상태
    let s = await api('GET', '/api/social/status');
    ok('status.empty', s.status === 200 && !s.json.youtube.connected && !s.json.instagram.connected, s.text);
    ok('status.redirect', s.json.redirect === `http://127.0.0.1:${p}/social/youtube/callback`, s.json.redirect);
    ok('status.needsLogin', (await rawReq(p, 'GET', '/api/social/status')).status === 401);
    ok('crossSite.blocked', (await api('POST', '/api/social/settings', { ytPrivacy: 'private' }, { Origin: 'http://evil.example' })).status === 403);

    // 2. 유튜브 연결
    let r = await api('POST', '/api/social/youtube/setup', { clientId: 'bad', clientSecret: 'x' });
    ok('yt.setup.badId', r.status === 400, r.text);
    r = await api('POST', '/api/social/youtube/setup', { clientId: '123456789-abcdefgh.apps.googleusercontent.com', clientSecret: 'sec-1234567890' });
    const au = r.json.authUrl ? new URL(r.json.authUrl) : null;
    ok('yt.setup.url', r.status === 200 && au && r.json.authUrl.startsWith(`${base}/auth?`) && au.searchParams.get('code_challenge_method') === 'S256' && au.searchParams.get('access_type') === 'offline' && au.searchParams.get('redirect_uri') === `http://127.0.0.1:${p}/social/youtube/callback`, r.text);
    const state = au && au.searchParams.get('state');
    r = await rawReq(p, 'GET', `/social/youtube/callback?code=good&state=wrong`);
    ok('yt.callback.badState', r.status === 400 && !(await api('GET', '/api/social/status')).json.youtube.connected, r.status);
    r = await rawReq(p, 'GET', `/social/youtube/callback?code=good&state=${encodeURIComponent(state)}`); // 로그인 쿠키 없이 (구글이 돌려보낸 브라우저)
    ok('yt.callback.ok', r.status === 200 && r.text.includes('감자채널'), r.text.slice(0, 200));
    s = await api('GET', '/api/social/status');
    ok('yt.connected', s.json.youtube.connected && s.json.youtube.channel && s.json.youtube.channel.title === '감자채널', s.text);
    r = await rawReq(p, 'GET', `/social/youtube/callback?code=good&state=${encodeURIComponent(state)}`);
    ok('yt.callback.once', r.status === 400, r.status);

    // 3. 인스타 연결
    r = await api('POST', '/api/social/instagram/connect', { appId: '12345678', appSecret: 'abcdef0123456789abcdef0123456789', token: 'wrong-token-abcdefghijklmnop' });
    ok('ig.connect.badToken', r.status === 400 && /Invalid OAuth/.test(r.json.error), r.text);
    r = await api('POST', '/api/social/instagram/connect', { appId: '12345678', appSecret: 'abcdef0123456789abcdef0123456789', token: 'short-token-abcdefghijklmnop' });
    ok('ig.connected', r.status === 200 && r.json.instagram.connected && r.json.instagram.username === 'gamja_ig' && r.json.instagram.page === '감자페이지', r.text);

    // 4. 비밀값은 화면에 안 나가고, 파일은 600
    s = await api('GET', '/api/social/status');
    ok('status.noSecrets', !/SECRET|sec-1234567890|abcdef0123456789abcdef|yt-at|verifier/.test(s.text), s.text);
    const sf = path.join(dir, 'data', 'social.json');
    ok('file.mode600', (fs.statSync(sf).mode & 0o777) === 0o600, (fs.statSync(sf).mode & 0o777).toString(8));

    // 5. 카드 만들기: 올릴 곳 검사
    r = await ctl({ action: 'review', title: '감자 홍보', text: '설명', files: ['out/pic.png'], to: ['youtube'] });
    ok('review.needsVideo', r.status === 400, r.text);
    r = await ctl({ action: 'review', title: '감자 홍보', text: '설명', files: ['out/reel.mp4'], to: ['tiktok'] });
    ok('review.badTarget', r.status === 400, r.text);
    r = await ctl({ action: 'review', title: '감자 <홍보> 영상', text: '오늘의 감자 #감자', files: ['out/reel.mp4'], to: ['youtube', 'instagram'] });
    ok('review.created', r.status === 200 && r.json.id && /감자알이 직접 올려요/.test(r.json.message), r.text);
    const id = r.json.id;
    r = await api('GET', `/api/sched/card?project=&id=${id}`);
    ok('card.view', r.status === 200 && r.json.card.to.join() === 'youtube,instagram' && r.json.card.publish === null, r.text);

    // 6. 확정 → 올리기
    r = await api('POST', '/api/sched/answer', { project: '', id, action: 'ok' });
    ok('answer.ok', r.status === 200 && r.json.status === 'approved' && r.json.card.publish && r.json.card.publish.youtube, r.text);
    let card;
    for (let i = 0; i < 100; i++) {
      card = (await api('GET', `/api/sched/card?project=&id=${id}`)).json.card;
      if (Object.values(card.publish).every((v) => v.state === 'done' || v.state === 'error')) break;
      await sleep(100);
    }
    ok('yt.done', card.publish.youtube.state === 'done' && card.publish.youtube.url === 'https://youtu.be/vid123', JSON.stringify(card.publish));
    ok('yt.refreshed', rec.ytAuth === 'Bearer yt-at2' && rec.tokenCalls.includes('refresh_token'), rec.ytAuth);
    ok('yt.meta', rec.ytMeta && rec.ytMeta.snippet.title === '감자 홍보 영상' && rec.ytMeta.snippet.description === '오늘의 감자 #감자' && rec.ytMeta.status.privacyStatus === 'public', JSON.stringify(rec.ytMeta));
    ok('yt.bytes', rec.ytBytes === video.length, rec.ytBytes);
    ok('ig.done', card.publish.instagram.state === 'done' && card.publish.instagram.url === 'https://www.instagram.com/reel/abc/', JSON.stringify(card.publish));
    ok('ig.form', rec.igForm && rec.igForm.media_type === 'REELS' && rec.igForm.upload_type === 'resumable' && rec.igForm.caption === '오늘의 감자 #감자' && rec.igForm.access_token === 'page-tok-SECRET', JSON.stringify(rec.igForm));
    ok('ig.upload', rec.igAuth === 'OAuth page-tok-SECRET' && rec.igFileSize === String(video.length) && rec.igBytes === video.length, `${rec.igAuth} ${rec.igFileSize} ${rec.igBytes}`);
    ok('ig.polled', rec.polls >= 2, rec.polls);
    r = await api('POST', '/api/sched/answer', { project: '', id, action: 'ok' });
    ok('answer.twice.noRepost', r.status === 200 && r.json.card.publish.youtube.state === 'done', r.text);

    // 7. 실패 → 다시 시도 (실패한 곳만)
    await api('POST', '/api/social/settings', { ytPrivacy: 'unlisted' });
    r = await ctl({ action: 'review', title: '두 번째', text: '둘째 캡션', files: ['out/reel.mp4'], to: ['youtube', 'instagram'] });
    const id2 = r.json.id;
    rec.igFailOnce = true; rec.polls = 0; rec.ytBytes = 0;
    await api('POST', '/api/sched/answer', { project: '', id: id2, action: 'ok' });
    for (let i = 0; i < 100; i++) {
      card = (await api('GET', `/api/sched/card?project=&id=${id2}`)).json.card;
      if (Object.values(card.publish).every((v) => v.state === 'done' || v.state === 'error')) break;
      await sleep(100);
    }
    ok('fail.ig', card.publish.instagram.state === 'error' && /Temporary failure/.test(card.publish.instagram.error) && card.publish.youtube.state === 'done', JSON.stringify(card.publish));
    ok('yt.privacy', rec.ytMeta.status.privacyStatus === 'unlisted', JSON.stringify(rec.ytMeta.status));
    rec.ytBytes = 0;
    r = await api('POST', '/api/sched/answer', { project: '', id: id2, action: 'retry' });
    ok('retry.started', r.status === 200 && r.json.card.publish.instagram.state !== 'error' && r.json.card.publish.youtube.state === 'done', r.text);
    for (let i = 0; i < 100; i++) {
      card = (await api('GET', `/api/sched/card?project=&id=${id2}`)).json.card;
      if (Object.values(card.publish).every((v) => v.state === 'done' || v.state === 'error')) break;
      await sleep(100);
    }
    ok('retry.done', card.publish.instagram.state === 'done' && rec.ytBytes === 0, JSON.stringify(card.publish));

    // 8. 다른 방의 카드는 볼 수 없다
    r = await api('GET', `/api/sched/card?project=other&id=${id2}`);
    ok('card.otherRoom', r.status === 404, r.status);

    // 9. 연결 끊기
    r = await api('POST', '/api/social/disconnect', { which: 'youtube' });
    ok('yt.off', r.status === 200 && !r.json.youtube.connected && !/yt-rt/.test(fs.readFileSync(sf, 'utf8')), r.text);
    r = await ctl({ action: 'review', title: '세 번째', text: 'x', files: ['out/reel.mp4'], to: ['youtube'] });
    ok('review.warnNotConnected', r.status === 200 && /연결되지 않았어요/.test(r.json.message), r.text);
  } catch (e) {
    ok('exception', false, e.stack);
  }
  child.kill('SIGTERM'); fake.close();
  await sleep(300);
  const bad = results.filter((x) => !x.pass).length;
  if (bad) console.log(log.split('\n').slice(-20).join('\n'));
  console.log(`합계 ${results.length}건, 통과 ${results.length - bad}, 실패 ${bad}`);
  process.exit(bad ? 1 : 0);
})();
