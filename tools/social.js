'use strict';
// 📣 게시 계정 (유튜브·인스타그램): 사용자가 확인 카드에서 "확정하고 올리기"를 누르면 감자알이 직접 올린다.
// - 열쇠(토큰·앱 비밀값)는 data/social.json에만 저장한다 (파일 권한 600). 크루는 data/를 읽을 수 없고, 화면에도 보내지 않는다.
// - 유튜브: 구글 "데스크톱 앱" OAuth (PKCE + 이 폰의 127.0.0.1 주소로 돌아오기). 오래 쓰는 열쇠(refresh token)로 올릴 때마다 새 열쇠를 받는다.
// - 인스타그램: 페이스북 로그인 경로. 사용자가 Graph API 탐색기에서 받은 짧은 열쇠를 오래 쓰는 열쇠로 바꾸고,
//   인스타 비즈니스 계정이 연결된 페이지의 열쇠(만료 없음)로 릴스를 올린다. 폰의 영상 파일을 바로 올린다 (resumable 업로드).
//   사진은 공개 주소가 있어야 올릴 수 있어서 아직 지원하지 않는다.
// - 열쇠는 정해 둔 주소(구글·페이스북)에만 보낸다. 응답이 알려 준 업로드 주소도 그 주소로 시작해야 쓴다.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const GRAPH_VER = 'v27.0';
const IG_MAX_BYTES = 300 * 1024 * 1024; // 릴스 최대 300MB
const VIDEO_RE = /\.(mp4|mov)$/i;
const TARGETS = ['youtube', 'instagram'];

function createSocial({ dataDir, port, env = () => undefined }) {
  const FILE = path.join(dataDir, 'social.json');
  const GOOGLE_AUTH = env('SOCIAL_GOOGLE_AUTH') || 'https://accounts.google.com/o/oauth2/v2/auth';
  const GOOGLE_TOKEN = env('SOCIAL_GOOGLE_TOKEN') || 'https://oauth2.googleapis.com/token';
  const YT_API = (env('SOCIAL_YT_API') || 'https://www.googleapis.com').replace(/\/+$/, '');
  const FB = (env('SOCIAL_FB_API') || 'https://graph.facebook.com').replace(/\/+$/, '');
  const RUPLOAD = (env('SOCIAL_FB_RUPLOAD') || 'https://rupload.facebook.com').replace(/\/+$/, '');
  const POLL_MS = Number(env('SOCIAL_POLL_MS')) || 5000;
  const REDIRECT = `http://127.0.0.1:${port}/social/youtube/callback`;

  let st = {};
  try { st = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { st = {}; }
  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(FILE + '.tmp', JSON.stringify(st, null, 1), { mode: 0o600 });
      fs.renameSync(FILE + '.tmp', FILE);
      fs.chmodSync(FILE, 0o600);
    } catch (e) { console.error('[social] 저장 실패:', e.message); }
  }

  // ---------- 화면에 보여 줄 상태 (비밀값은 빼고) ----------
  function status() {
    const y = st.youtube || {}, g = st.instagram || {};
    return {
      redirect: REDIRECT,
      youtube: {
        connected: !!y.refreshToken, authBad: !!y.authBad, hasClient: !!y.clientId,
        clientId: y.clientId || '', channel: y.channel || null, privacy: y.privacy || 'public',
        waiting: !!(y.pending && Date.now() - y.pending.at < 15 * 60000),
      },
      instagram: {
        connected: !!g.pageToken, authBad: !!g.authBad, appId: g.appId || '',
        username: g.username || '', page: g.pageName || '', others: (g.others || []).map((o) => ({ igId: o.igId, username: o.username, page: o.page })),
      },
    };
  }
  const connected = (t) => (t === 'youtube' ? !!(st.youtube && st.youtube.refreshToken && !st.youtube.authBad) : t === 'instagram' ? !!(st.instagram && st.instagram.pageToken && !st.instagram.authBad) : false);

  // ---------- 유튜브 연결 ----------
  function ytSetup({ clientId, clientSecret }) {
    clientId = String(clientId || '').trim(); clientSecret = String(clientSecret || '').trim();
    const old = st.youtube || {};
    if (!clientSecret && old.clientId === clientId) clientSecret = old.clientSecret || ''; // 다시 연결할 때는 비밀값을 다시 넣지 않아도 된다
    if (!/^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('클라이언트 ID가 맞지 않아요. "….apps.googleusercontent.com"으로 끝나는 값을 넣어 주세요');
    if (!/^[\w-]{10,200}$/.test(clientSecret)) throw new Error('클라이언트 보안 비밀번호(client secret)를 넣어 주세요');
    const verifier = b64url(crypto.randomBytes(48));
    const state = b64url(crypto.randomBytes(24));
    st.youtube = { ...old, clientId, clientSecret, pending: { state, verifier, at: Date.now() } };
    if (old.clientId && old.clientId !== clientId) { delete st.youtube.refreshToken; delete st.youtube.accessToken; delete st.youtube.channel; }
    save();
    const q = new URLSearchParams({
      client_id: clientId, redirect_uri: REDIRECT, response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
      access_type: 'offline', prompt: 'consent', state,
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    });
    return { authUrl: `${GOOGLE_AUTH}?${q}` };
  }
  // 구글이 돌려보낸 주소(또는 사용자가 붙여 넣은 그 주소)의 code·state로 연결을 마친다
  async function ytFinish({ code, state, error }) {
    const y = st.youtube || {};
    const p = y.pending;
    if (!p || Date.now() - p.at > 15 * 60000) throw new Error('연결 시간이 지났어요. 더보기 › 유튜브 연결에서 다시 시작해 주세요');
    if (!state || !safeEqual(String(state), p.state)) throw new Error('연결 요청이 맞지 않아요. 다시 시작해 주세요');
    if (error) { delete y.pending; save(); throw new Error(error === 'access_denied' ? '구글에서 허용하지 않았어요' : `구글이 거절했어요 (${String(error).slice(0, 60)})`); }
    if (!code) throw new Error('구글이 돌려준 주소에 code가 없어요');
    const r = await request('POST', GOOGLE_TOKEN, formOpts({ client_id: y.clientId, client_secret: y.clientSecret, code: String(code), code_verifier: p.verifier, redirect_uri: REDIRECT, grant_type: 'authorization_code' }));
    if (r.status !== 200 || !r.json || !r.json.access_token) throw new Error(`구글 연결 실패: ${gErr(r)}`);
    if (!r.json.refresh_token) throw new Error('구글이 오래 쓰는 열쇠를 주지 않았어요. 다시 연결해 주세요');
    y.refreshToken = r.json.refresh_token; y.accessToken = r.json.access_token;
    y.accessExp = Date.now() + (Number(r.json.expires_in) || 3000) * 1000;
    delete y.pending; delete y.authBad;
    st.youtube = y;
    try {
      const c = await request('GET', `${YT_API}/youtube/v3/channels?part=snippet&mine=true`, { headers: { Authorization: `Bearer ${y.accessToken}` } });
      const it = c.json && Array.isArray(c.json.items) && c.json.items[0];
      y.channel = it ? { id: it.id, title: String((it.snippet && it.snippet.title) || '').slice(0, 100) } : null;
    } catch { y.channel = null; }
    save();
    return status().youtube;
  }
  function ytFinishUrl(url) {
    let u;
    try { u = new URL(String(url || '').trim()); } catch { throw new Error('구글 로그인 뒤 주소창에 나온 주소 전체를 붙여 넣어 주세요'); }
    return ytFinish({ code: u.searchParams.get('code'), state: u.searchParams.get('state'), error: u.searchParams.get('error') });
  }
  async function ytAccess() {
    const y = st.youtube;
    if (!y || !y.refreshToken) throw new Error('유튜브가 연결되어 있지 않아요. 더보기 › 유튜브 연결에서 연결해 주세요');
    if (y.accessToken && y.accessExp > Date.now() + 60000) return y.accessToken;
    const r = await request('POST', GOOGLE_TOKEN, formOpts({ client_id: y.clientId, client_secret: y.clientSecret, refresh_token: y.refreshToken, grant_type: 'refresh_token' }));
    if (r.status !== 200 || !r.json || !r.json.access_token) {
      if (r.json && r.json.error === 'invalid_grant') { y.authBad = true; save(); throw new Error('유튜브 연결이 풀렸어요. 더보기 › 유튜브 연결에서 다시 연결해 주세요'); }
      throw new Error(`유튜브 열쇠를 새로 받지 못했어요: ${gErr(r)}`);
    }
    y.accessToken = r.json.access_token;
    y.accessExp = Date.now() + (Number(r.json.expires_in) || 3000) * 1000;
    save();
    return y.accessToken;
  }
  async function ytUpload(file, { title, text }) {
    const token = await ytAccess();
    const size = fs.statSync(file).size;
    const mime = /\.mov$/i.test(file) ? 'video/quicktime' : 'video/mp4';
    const clean = (s) => String(s || '').replace(/[<>]/g, '');
    const meta = {
      snippet: { title: clean(title).trim().slice(0, 100) || path.basename(file).replace(/\.\w+$/, ''), description: clean(text).slice(0, 4900), categoryId: '22' },
      status: { privacyStatus: (st.youtube && st.youtube.privacy) || 'public', selfDeclaredMadeForKids: false },
    };
    const body = JSON.stringify(meta);
    const r = await request('POST', `${YT_API}/upload/youtube/v3/videos?uploadType=resumable&part=snippet%2Cstatus`, {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8', 'Content-Length': Buffer.byteLength(body), 'X-Upload-Content-Length': size, 'X-Upload-Content-Type': mime },
      body,
    });
    const loc = r.headers && r.headers.location;
    if (r.status !== 200 || !loc) throw new Error(`유튜브가 업로드를 받지 않았어요: ${gErr(r)}`);
    if (!String(loc).startsWith(YT_API + '/upload/')) throw new Error('유튜브가 알려 준 업로드 주소가 이상해서 멈췄어요');
    const up = await request('PUT', loc, { headers: { Authorization: `Bearer ${token}`, 'Content-Length': size, 'Content-Type': mime }, file, timeout: 120000 });
    if ((up.status !== 200 && up.status !== 201) || !up.json || !up.json.id) throw new Error(`유튜브 업로드 실패: ${gErr(up)}`);
    return { id: up.json.id, url: `https://youtu.be/${encodeURIComponent(up.json.id)}` };
  }

  // ---------- 인스타그램 연결 ----------
  async function igConnect({ appId, appSecret, token, igId }) {
    const old = st.instagram || {};
    appId = String(appId || '').trim(); appSecret = String(appSecret || '').trim(); token = String(token || '').trim();
    if (!appSecret && old.appId === appId) appSecret = old.appSecret || '';
    if (!/^\d{5,25}$/.test(appId)) throw new Error('앱 ID는 숫자만 있어요. Meta 개발자 앱의 앱 설정 › 기본 설정에서 확인해 주세요');
    if (!/^[0-9a-f]{16,64}$/i.test(appSecret)) throw new Error('앱 시크릿 코드를 넣어 주세요 (앱 설정 › 기본 설정)');
    if (!token && old.userToken && old.appId === appId) token = old.userToken; // 계정만 바꿀 때
    if (!/^[\w-]{20,1000}$/.test(token)) throw new Error('Graph API 탐색기에서 받은 액세스 토큰을 넣어 주세요');
    let userToken = token;
    if (token !== old.userToken) {
      const ex = await request('GET', `${FB}/${GRAPH_VER}/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: token })}`);
      if (ex.status !== 200 || !ex.json || !ex.json.access_token) throw new Error(`페이스북이 토큰을 받지 않았어요: ${fbErr(ex)}`);
      userToken = ex.json.access_token;
    }
    const pg = await request('GET', `${FB}/${GRAPH_VER}/me/accounts?${new URLSearchParams({ fields: 'name,access_token,instagram_business_account{id,username}', limit: '50', access_token: userToken })}`);
    if (pg.status !== 200 || !pg.json) throw new Error(`페이지 목록을 받지 못했어요: ${fbErr(pg)}`);
    const list = (pg.json.data || []).filter((p) => p && p.access_token && p.instagram_business_account && p.instagram_business_account.id)
      .map((p) => ({ igId: String(p.instagram_business_account.id), username: String(p.instagram_business_account.username || ''), page: String(p.name || ''), pageToken: p.access_token }));
    if (!list.length) throw new Error('인스타 비즈니스(또는 크리에이터) 계정이 연결된 페이스북 페이지를 찾지 못했어요. 토큰을 만들 때 페이지와 인스타 계정을 골랐는지, 권한(instagram_basic, instagram_content_publish, pages_show_list, pages_read_engagement)을 넣었는지 확인해 주세요');
    const pick = list.find((x) => igId && x.igId === String(igId)) || list[0];
    st.instagram = { appId, appSecret, userToken, pageToken: pick.pageToken, pageName: pick.page, igId: pick.igId, username: pick.username, others: list.length > 1 ? list.map(({ igId: i, username, page }) => ({ igId: i, username, page })) : [] };
    save();
    return status().instagram;
  }
  async function igPublish(file, { text }) {
    const g = st.instagram;
    if (!g || !g.pageToken) throw new Error('인스타그램이 연결되어 있지 않아요. 더보기 › 인스타 연결에서 연결해 주세요');
    const size = fs.statSync(file).size;
    if (size > IG_MAX_BYTES) throw new Error('인스타 릴스는 300MB까지만 올릴 수 있어요');
    const tok = g.pageToken;
    const bad = (r, what) => {
      if (r.json && r.json.error && r.json.error.code === 190) { g.authBad = true; save(); return new Error('인스타 연결이 풀렸어요. 더보기 › 인스타 연결에서 다시 연결해 주세요'); }
      return new Error(`${what}: ${fbErr(r)}`);
    };
    const c = await request('POST', `${FB}/${GRAPH_VER}/${encodeURIComponent(g.igId)}/media`, formOpts({ media_type: 'REELS', upload_type: 'resumable', caption: String(text || '').slice(0, 2200), share_to_feed: 'true', access_token: tok }));
    if (c.status !== 200 || !c.json || !c.json.id || !c.json.uri) throw bad(c, '인스타가 릴스를 받지 않았어요');
    if (!String(c.json.uri).startsWith(RUPLOAD + '/')) throw new Error('인스타가 알려 준 업로드 주소가 이상해서 멈췄어요');
    const up = await request('POST', c.json.uri, { headers: { Authorization: `OAuth ${tok}`, offset: '0', file_size: String(size), 'Content-Length': size }, file, timeout: 120000 });
    if (up.status !== 200 || !up.json || !up.json.success) throw bad(up, '인스타 업로드 실패');
    // 인스타가 영상을 처리할 때까지 기다린다 (최대 약 10분)
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      await sleep(POLL_MS);
      const s = await request('GET', `${FB}/${GRAPH_VER}/${encodeURIComponent(c.json.id)}?${new URLSearchParams({ fields: 'status_code,status', access_token: tok })}`);
      const code = s.json && s.json.status_code;
      if (code === 'FINISHED') ready = true;
      else if (code === 'ERROR' || code === 'EXPIRED') throw new Error(`인스타가 영상을 처리하지 못했어요: ${String(s.json.status || code).slice(0, 200)}`);
      else if (s.status !== 200) throw bad(s, '인스타 처리 상태를 알 수 없어요');
    }
    if (!ready) throw new Error('인스타가 영상 처리를 너무 오래 해서 멈췄어요. 잠시 뒤 다시 시도해 주세요');
    const pub = await request('POST', `${FB}/${GRAPH_VER}/${encodeURIComponent(g.igId)}/media_publish`, formOpts({ creation_id: c.json.id, access_token: tok }));
    if (pub.status !== 200 || !pub.json || !pub.json.id) throw bad(pub, '인스타 게시 실패');
    let url = `https://www.instagram.com/${encodeURIComponent(g.username || '')}`;
    try {
      const l = await request('GET', `${FB}/${GRAPH_VER}/${encodeURIComponent(pub.json.id)}?${new URLSearchParams({ fields: 'permalink', access_token: tok })}`);
      if (l.json && /^https:\/\/(www\.)?instagram\.com\//.test(String(l.json.permalink || ''))) url = l.json.permalink;
    } catch { /* 링크는 없어도 된다 */ }
    return { id: pub.json.id, url };
  }

  function setOpts({ ytPrivacy }) {
    if (ytPrivacy !== undefined) {
      if (!['public', 'unlisted', 'private'].includes(ytPrivacy)) throw new Error('공개 범위가 맞지 않아요');
      if (!st.youtube) st.youtube = {};
      st.youtube.privacy = ytPrivacy;
    }
    save();
    return status();
  }
  function disconnect(which) {
    if (!TARGETS.includes(which)) throw new Error('알 수 없는 계정이에요');
    delete st[which];
    save();
    return status();
  }
  function publish(target, file, info) {
    if (target === 'youtube') return ytUpload(file, info);
    if (target === 'instagram') return igPublish(file, info);
    return Promise.reject(new Error('알 수 없는 곳이에요'));
  }

  return { status, connected, ytSetup, ytFinish, ytFinishUrl, igConnect, setOpts, disconnect, publish, REDIRECT };
}

// ---------- 도우미 ----------
function b64url(buf) { return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function safeEqual(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function formOpts(obj) {
  const body = new URLSearchParams(obj).toString();
  return { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, body };
}
const cut = (s) => String(s || '').replace(/\s+/g, ' ').slice(0, 200);
function gErr(r) {
  const j = r && r.json;
  if (j && j.error && typeof j.error === 'object') return cut(`${j.error.message || j.error.status || ''} (${r.status})`);
  if (j && j.error) return cut(`${j.error_description || j.error} (${r.status})`);
  return `HTTP ${r ? r.status : '?'}`;
}
function fbErr(r) {
  const e = r && r.json && (r.json.error || (r.json.debug_info && { message: r.json.debug_info.message }));
  if (e) return cut(`${e.error_user_msg || e.message || ''} (${r.status}${e.code ? `, ${e.code}` : ''})`);
  return `HTTP ${r ? r.status : '?'}`;
}
// 요청 하나: 응답 본문은 2MB까지만 읽는다. file을 주면 그 파일을 본문으로 흘려보낸다
function request(method, url, { headers = {}, body, file, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers: { 'User-Agent': 'gamja', ...headers }, timeout }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (d) => { n += d.length; if (n <= 2e6) chunks.push(d); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* JSON이 아님 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('응답이 너무 늦어요')));
    req.on('error', (e) => reject(new Error(`연결 실패: ${e.message}`)));
    if (file) { const s = fs.createReadStream(file); s.on('error', (e) => req.destroy(e)); s.pipe(req); }
    else req.end(body);
  });
}

module.exports = { createSocial, TARGETS, VIDEO_RE };
