'use strict';
/*
 * Agent Bera — describe it in plain language, the agent builds it and
 * publishes it live on BeraHost. Zero-dependency Node server.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const BH_KEY = process.env.BERAHOST_API_KEY || '';
const BH_BASE = (process.env.BERAHOST_API_URL || 'https://berahost-cywge4uc.manus.space').replace(/\/+$/, '');

// ---------- store ----------
let store = { secret: '', users: [], projects: [] };
function loadStore() {
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.users) && Array.isArray(parsed.projects)) store = parsed;
  } catch { /* fresh store */ }
  if (!store.secret) {
    store.secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
    saveStore();
  }
}
function saveStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STORE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
    fs.renameSync(tmp, STORE_PATH);
  } catch (e) { console.error('[store] save failed:', e.message); }
}
loadStore();

// ---------- utils ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uid = () => crypto.randomBytes(8).toString('hex');
const slugify = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'my-site';

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function makeUser(name, email, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { id: uid(), name, email: email.toLowerCase(), salt, passHash: hashPassword(password, salt), createdAt: Date.now() };
}
function checkPassword(user, password) {
  const h = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(user.passHash, 'hex'));
}
function sessionCookie(userId) {
  const sig = crypto.createHmac('sha256', store.secret).update(userId).digest('hex');
  return `${userId}.${sig}`;
}
function userFromReq(req) {
  const cookie = String(req.headers.cookie || '');
  const m = cookie.match(/ab_session=([a-f0-9]+)\.([a-f0-9]+)/);
  if (!m) return null;
  const expected = crypto.createHmac('sha256', store.secret).update(m[1]).digest('hex');
  if (expected !== m[2]) return null;
  return store.users.find(u => u.id === m[1]) || null;
}

// ---------- AI (Casper chat, same providers Bera AI uses) ----------
const textFrom = (data, depth = 0) => {
  if (depth > 6 || data == null) return '';
  if (typeof data === 'string') return data.trim();
  if (Array.isArray(data)) {
    for (const v of data) { const t = textFrom(v, depth + 1); if (t) return t; }
    return '';
  }
  if (typeof data !== 'object') return '';
  const fields = ['reply', 'result', 'response', 'answer', 'text', 'content', 'message', 'output', 'generated_text', 'completion', 'choices', 'candidates', 'data'];
  for (const key of fields) {
    if (!(key in data)) continue;
    const v = data[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object') { const t = textFrom(v, depth + 1); if (t) return t; }
  }
  const keys = Object.keys(data);
  if (keys.length && keys.every(k => /^\d+$/.test(k) && typeof data[k] === 'string')) {
    return keys.sort((a, b) => Number(a) - Number(b)).map(k => data[k]).join('').trim();
  }
  return '';
};

async function aiChat(prompt, timeoutMs = 120000) {
  const providers = [
    q => 'https://apiz.xcasper.space/api/ai/deepseek?model=v4-flash&query=' + encodeURIComponent(q),
    q => 'https://apiz.xcasper.space/api/ai/publicai-chat?message=' + encodeURIComponent(q),
    q => 'https://apiz.xcasper.space/api/ai/gemini?query=' + encodeURIComponent(q),
    q => 'https://apiz.xcasper.space/api/ai/keithai?prompt=' + encodeURIComponent(q)
  ];
  const errors = [];
  for (const make of providers) {
    try {
      const r = await fetch(make(prompt), { signal: AbortSignal.timeout(timeoutMs) });
      const j = await r.json().catch(() => null);
      const t = textFrom(j);
      if (t) return t;
      errors.push('empty');
    } catch (e) { errors.push(e.message); }
  }
  throw new Error('The AI builder is unavailable right now (' + errors.join('; ') + '). Please try again in a moment.');
}

// ---------- generation ----------
const DESIGN_RULES = [
  'You are Agent Bera, an expert web developer. Build the website the user describes as ONE complete, self-contained HTML file.',
  'Rules:',
  '- Output ONLY the HTML code. No markdown fences, no explanations, no commentary.',
  '- All CSS in a <style> tag in <head>, all JS in a <script> tag before </body>. No external files.',
  '- Modern, professional, agency-quality design: strong typography (Google Fonts via CDN link is allowed), generous spacing, real copy written for the business (never lorem ipsum).',
  '- Commit to a visual theme that fits the business (e.g. dark + neon accent for gyms/tech, warm tones for coffee/food, clean light for professional services).',
  '- Mobile-friendly: include <meta name="viewport"> and responsive CSS with media queries.',
  '- Use real photos from Unsplash source URLs (https://images.unsplash.com/photo-<id>?w=1200&q=80) where images help; pick photo IDs that plausibly match the business type.',
  '- Include the sections a real site needs: header/nav, hero, about/services, highlights or menu/pricing where relevant, testimonials, contact section with a footer.',
  '- Interactive touches with vanilla JS: mobile menu, smooth scroll, a working contact form (front-end only, shows a success message).',
  '- The file MUST be complete: end with </body></html> and never stop mid-tag.'
].join('\n');

const stripFences = s => String(s || '').replace(/^\s*```(?:html)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
const looksComplete = h => /<html[\s>]/i.test(h) && /<\/html>\s*$/i.test(h) && h.length > 600;

// The AI endpoint caps each reply at a few thousand characters — far less
// than a complete website. So generation runs like Bera AI's own builder:
// generate, then ask for continuations and stitch them until the file
// actually ends with </html>.
async function generateSite(promptText) {
  const full = 'System: ' + DESIGN_RULES + '\n\nUser: Build this website: ' + promptText +
    '\n\nKeep the code tight and efficient (compact CSS, no repetition) so the complete file stays as short as a polished site allows.';
  let html = stripFences(await aiChat(full, 150000));
  if (!/<html[\s>]/i.test(html)) throw new Error('The AI builder did not return a website. Please try again.');
  for (let i = 0; i < 6 && !/<\/html>\s*$/i.test(html); i++) {
    const tail = html.slice(-1500);
    const cont = stripFences(await aiChat(
      'System: You are continuing a single HTML file you were writing. Output ONLY the continuation of the code — no markdown fences, no explanations, do NOT restart the file and do NOT repeat anything already written. Finish the whole file, ending with </body></html>.\n\nUser: The file so far ends with this exact text:\n...\n' + tail + '\n\nContinue exactly from where that text stops.',
      150000));
    if (!cont) break;
    // If the continuation repeated a chunk of the existing tail, drop the
    // repeated prefix (longest overlap wins, minimum 40 chars to count).
    let append = cont;
    const maxOverlap = Math.min(800, html.length, cont.length);
    for (let k = maxOverlap; k >= 40; k--) {
      if (html.endsWith(cont.slice(0, k))) { append = cont.slice(k); break; }
    }
    html += append;
  }
  html = html.trim();
  if (!looksComplete(html)) throw new Error('The generated site came back incomplete, so nothing was published. Please try again.');
  return html;
}

const STATIC_SERVER = `'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 3000;
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
http.createServer((req, res) => {
  let p = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.join(__dirname, p);
  if (!file.startsWith(__dirname)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<h1>404 — Not found</h1>'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, () => console.log('Serving on port ' + PORT));
`;

// ---------- GitHub publish ----------
async function ghApi(method, p, body) {
  const r = await fetch('https://api.github.com' + p, {
    method,
    headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'agent-bera' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000)
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j };
}

async function publishToGitHub(slug, files) {
  if (!GH_TOKEN) throw new Error('Agent Bera is not configured with a GitHub token yet.');
  const me = await ghApi('GET', '/user');
  const owner = me.json && me.json.login;
  if (!owner) throw new Error('GitHub sign-in failed for the publishing account.');
  const created = await ghApi('POST', '/user/repos', { name: slug, private: false, description: 'Built with Agent Bera — https://github.com/bera-tech-ai/agent-bera', auto_init: false });
  if (created.status >= 300 && created.status !== 422) throw new Error('GitHub repo creation failed: ' + (created.json.message || created.status));
  for (const [name, content] of Object.entries(files)) {
    const put = await ghApi('PUT', `/repos/${owner}/${slug}/contents/${encodeURIComponent(name)}`, {
      message: 'Add ' + name + ' (built by Agent Bera)',
      content: Buffer.from(content, 'utf8').toString('base64')
    });
    if (put.status >= 300) throw new Error('GitHub publish failed on ' + name + ': ' + (put.json.message || put.status));
  }
  return `https://github.com/${owner}/${slug}`;
}

// ---------- BeraHost deploy ----------
const extractUrl = (v, depth = 0) => {
  if (depth > 4 || v == null) return null;
  if (typeof v === 'string') {
    const c = v.trim();
    if (/^https?:\/\//i.test(c)) return c;
    if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s]*)?$/i.test(c)) return 'https://' + c;
    return null;
  }
  if (typeof v !== 'object' || Array.isArray(v)) return null;
  for (const k of ['publicUrl', 'url', 'liveUrl', 'domain', 'host', 'deployment']) {
    const u = extractUrl(v[k], depth + 1);
    if (u) return u;
  }
  return null;
};

async function deployToBeraHost(repoUrl, name) {
  if (!BH_KEY) throw new Error('Agent Bera is not configured with a BeraHost key yet.');
  const r = await fetch(BH_BASE + '/api/web-deployments', {
    method: 'POST',
    headers: { 'x-api-key': BH_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repoUrl, branch: 'main', customName: name, buildCommand: '', startCommand: 'node server.js', envVars: {}, autoDeploy: false }),
    signal: AbortSignal.timeout(60000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('BeraHost deployment failed: ' + (j.error || j.message || ('HTTP ' + r.status)));
  const d = j.deployment || j;
  const id = d.id || j.id;
  let url = extractUrl(d);
  let status = String(d.status || 'queued');
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    if (/running/i.test(status) && url) break;
    if (/fail|error|suspend|crash/i.test(status)) throw new Error('BeraHost deployment ended with status: ' + status);
    await sleep(6000);
    try {
      const g = await fetch(BH_BASE + '/api/web-deployments/' + encodeURIComponent(id), { headers: { 'x-api-key': BH_KEY }, signal: AbortSignal.timeout(30000) });
      const gj = await g.json().catch(() => ({}));
      const gd = gj.deployment || gj;
      if (gd && gd.status) status = String(gd.status);
      url = extractUrl(gd) || url;
    } catch { /* a flaky poll must not kill the deploy wait */ }
  }
  if (!url) throw new Error('BeraHost did not return a live URL in time. The deployment may still finish — check back shortly.');
  return { id, url, status };
}

// ---------- build runner ----------
async function runBuild(project) {
  const step = (label) => { project.steps.push({ label, state: 'active', at: Date.now() }); saveStore(); };
  const done = () => { const s = project.steps[project.steps.length - 1]; if (s) s.state = 'done'; };
  try {
    project.status = 'building';
    step('Understanding your request');
    const base = slugify(project.prompt.split(/\s+/).slice(0, 5).join(' '));
    project.slug = base + '-' + crypto.randomBytes(2).toString('hex');
    done();

    step('Designing and building your website');
    const html = await generateSite(project.prompt);
    done();

    step('Checking the result');
    if (!looksComplete(html)) throw new Error('The built site failed its final check, so nothing was published.');
    done();

    step('Publishing the code to GitHub');
    const files = {
      'index.html': html,
      'server.js': STATIC_SERVER,
      'package.json': JSON.stringify({ name: project.slug, version: '1.0.0', private: true, scripts: { start: 'node server.js' } }, null, 2),
      'README.md': '# ' + project.name + '\n\nBuilt with Agent Bera from the prompt:\n\n> ' + project.prompt + '\n'
    };
    project.repoUrl = await publishToGitHub(project.slug, files);
    done();

    step('Deploying to BeraHost');
    const dep = await deployToBeraHost(project.repoUrl, project.name);
    project.liveUrl = dep.url;
    project.deploymentId = dep.id;
    done();

    project.status = 'live';
    project.updatedAt = Date.now();
    saveStore();
  } catch (e) {
    const s = project.steps[project.steps.length - 1];
    if (s) s.state = 'failed';
    project.status = 'failed';
    project.error = String(e.message || e);
    project.updatedAt = Date.now();
    saveStore();
    console.error('[build]', project.id, project.error);
  }
}

// ---------- pages ----------
const CSS = `
:root{--bg:#070b12;--panel:#0d1420;--panel2:#111a2b;--line:#1e2c44;--text:#e8eef7;--muted:#93a4bd;--accent:#22d3ee;--accent2:#34d399;--danger:#f87171}
*{box-sizing:border-box}body{margin:0;font-family:'Segoe UI',system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--text);line-height:1.55}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1020px;margin:0 auto;padding:0 20px}
header.site{border-bottom:1px solid var(--line);background:rgba(7,11,18,.9);position:sticky;top:0;z-index:5}
.nav{display:flex;align-items:center;justify-content:space-between;padding:14px 0}
.logo{font-size:22px;font-weight:800;letter-spacing:.3px;color:var(--text)}
.logo span{background:linear-gradient(90deg,var(--accent),var(--accent2));-webkit-background-clip:text;background-clip:text;color:transparent}
.btn{display:inline-block;background:linear-gradient(90deg,#0891b2,#059669);color:#fff;border:0;border-radius:10px;padding:11px 22px;font-size:15px;font-weight:600;cursor:pointer}
.btn:hover{filter:brightness(1.12);text-decoration:none}
.btn.ghost{background:transparent;border:1px solid var(--line);color:var(--text)}
.btn.small{padding:7px 14px;font-size:13px}
.hero{padding:70px 0 46px;text-align:center}
.hero h1{font-size:44px;line-height:1.12;margin:0 0 14px}
.hero h1 em{font-style:normal;background:linear-gradient(90deg,var(--accent),var(--accent2));-webkit-background-clip:text;background-clip:text;color:transparent}
.hero p{color:var(--muted);font-size:18px;max-width:640px;margin:0 auto 26px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;margin:26px 0 60px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:20px}
.card h3{margin:0 0 8px;font-size:17px}.card p{color:var(--muted);margin:0;font-size:14.5px}
.card .num{font-size:24px;margin-bottom:8px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px;margin:22px 0}
label{display:block;font-size:13.5px;color:var(--muted);margin:12px 0 5px}
input,textarea{width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:10px;color:var(--text);padding:11px 13px;font-size:15px;font-family:inherit}
textarea{min-height:96px;resize:vertical}
input:focus,textarea:focus{outline:2px solid #155e75;border-color:#155e75}
.err{background:#3b1220;border:1px solid #7f1d2e;color:#fda4af;border-radius:10px;padding:10px 14px;margin:14px 0;font-size:14px}
.badge{display:inline-block;font-size:12px;font-weight:700;border-radius:999px;padding:3px 10px;vertical-align:middle}
.badge.building{background:#172554;color:#93c5fd}.badge.live{background:#052e22;color:#6ee7b7}.badge.failed{background:#3b1220;color:#fda4af}
.proj h3{margin:0 0 4px;font-size:17px}.proj .prompt{color:var(--muted);font-size:14px;margin:0 0 8px}
.steps{list-style:none;margin:10px 0 0;padding:0;font-size:13.5px;color:var(--muted)}
.steps li{padding:3px 0}.steps li.done{color:#6ee7b7}.steps li.active{color:#93c5fd}.steps li.failed{color:#fda4af}
footer{border-top:1px solid var(--line);color:var(--muted);font-size:13.5px;padding:22px 0;margin-top:30px;text-align:center}
.authbox{max-width:420px;margin:56px auto}
.muted{color:var(--muted)} .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
@media(max-width:640px){.hero h1{font-size:32px}.hero{padding:44px 0 30px}}
`;

function layout(title, user, body) {
  const right = user
    ? `<span class="muted">${esc(user.name)}</span> &nbsp;<form method="post" action="/logout" style="display:inline"><button class="btn ghost small" type="submit">Log out</button></form>`
    : `<a href="/login">Log in</a> &nbsp; <a class="btn small" href="/signup">Get started</a>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Agent Bera</title><style>${CSS}</style></head><body>
<header class="site"><div class="wrap nav"><a class="logo" href="/">Agent <span>Bera</span></a><div>${right}</div></div></header>
<main class="wrap">${body}</main>
<footer>Agent Bera — describe it, and it gets built &amp; published on BeraHost.</footer>
</body></html>`;
}

function landingPage(user) {
  return layout('Build websites by describing them', user, `
<section class="hero">
  <h1>Describe it. <em>Agent Bera builds it.</em><br>Live on the web.</h1>
  <p>Tell Agent Bera what you want in plain language — a site for your shop, your portfolio, your church, anything. The agent designs it, builds it, publishes the code, and deploys it to BeraHost. You get a live link.</p>
  <a class="btn" href="${user ? '/app' : '/signup'}">${user ? 'Open your dashboard' : 'Start building — free'}</a>
</section>
<div class="cards">
  <div class="card"><div class="num">💬</div><h3>1. Describe</h3><p>“A landing page for my barbershop in Westlands with prices and a booking button.” Plain language is enough — English, Kiswahili, or a mix.</p></div>
  <div class="card"><div class="num">🛠️</div><h3>2. The agent builds</h3><p>Agent Bera designs and writes the website, checks that it is complete, and publishes the code to GitHub.</p></div>
  <div class="card"><div class="num">🚀</div><h3>3. Published live</h3><p>The finished site is deployed to BeraHost automatically. Your dashboard shows the live link as soon as it is up.</p></div>
</div>`);
}

function authPage(user, mode, error) {
  const isLogin = mode === 'login';
  return layout(isLogin ? 'Log in' : 'Create your account', user, `
<div class="authbox"><div class="panel">
  <h2 style="margin-top:0">${isLogin ? 'Welcome back' : 'Create your account'}</h2>
  ${error ? `<div class="err">${esc(error)}</div>` : ''}
  <form method="post" action="/${isLogin ? 'login' : 'signup'}">
    ${isLogin ? '' : '<label>Your name</label><input name="name" required autocomplete="name">'}
    <label>Email</label><input name="email" type="email" required autocomplete="email">
    <label>Password</label><input name="password" type="password" required minlength="6" autocomplete="${isLogin ? 'current-password' : 'new-password'}">
    <p style="margin-top:18px"><button class="btn" type="submit" style="width:100%">${isLogin ? 'Log in' : 'Sign up & start building'}</button></p>
  </form>
  <p class="muted" style="font-size:14px">${isLogin ? 'New here? <a href="/signup">Create an account</a>' : 'Already have an account? <a href="/login">Log in</a>'}</p>
</div></div>`);
}

function dashboardPage(user) {
  return layout('Your dashboard', user, `
<section style="padding:28px 0 4px">
  <h1 style="margin:0 0 6px;font-size:30px">What should Agent Bera build for you?</h1>
  <p class="muted" style="margin:0">Describe the website in plain language. The agent builds it and publishes it live on BeraHost.</p>
</section>
<div class="panel">
  <form id="buildForm">
    <label for="prompt">Describe your website</label>
    <textarea id="prompt" required placeholder="e.g. A website for my coffee shop Kahawa House in Nairobi — menu, prices, photos, and a contact section"></textarea>
    <p style="margin-top:14px"><button class="btn" type="submit" id="buildBtn">🛠️ Build it</button> <span class="muted" id="buildMsg" style="font-size:14px"></span></p>
  </form>
</div>
<h2 style="font-size:21px">Your projects</h2>
<div id="projects"><p class="muted">Loading…</p></div>
<script>
const escJs = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function loadProjects() {
  try {
    const r = await fetch('/api/projects');
    const j = await r.json();
    const box = document.getElementById('projects');
    if (!j.projects || !j.projects.length) { box.innerHTML = '<p class="muted">No projects yet — describe your first website above.</p>'; return; }
    box.innerHTML = j.projects.map(p => {
      const steps = (p.steps || []).map(s => '<li class="' + s.state + '">' + (s.state === 'done' ? '✅' : s.state === 'active' ? '⏳' : s.state === 'failed' ? '❌' : '•') + ' ' + escJs(s.label) + '</li>').join('');
      return '<div class="panel proj"><h3>' + escJs(p.name) + ' <span class="badge ' + p.status + '">' + p.status.toUpperCase() + '</span></h3>' +
        '<p class="prompt">' + escJs(p.prompt) + '</p>' +
        (p.liveUrl ? '<p style="margin:6px 0">🌐 <a href="' + escJs(p.liveUrl) + '" target="_blank" rel="noopener">' + escJs(p.liveUrl) + '</a></p>' : '') +
        (p.repoUrl ? '<p style="margin:6px 0" class="muted">Code: <a href="' + escJs(p.repoUrl) + '" target="_blank" rel="noopener">' + escJs(p.repoUrl) + '</a></p>' : '') +
        (p.error ? '<div class="err">' + escJs(p.error) + '</div>' : '') +
        (steps ? '<ul class="steps">' + steps + '</ul>' : '') + '</div>';
    }).join('');
  } catch (e) { /* keep the last render */ }
}
document.getElementById('buildForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = document.getElementById('buildBtn'); const msg = document.getElementById('buildMsg');
  const prompt = document.getElementById('prompt').value.trim();
  if (!prompt) return;
  btn.disabled = true; msg.textContent = 'Agent Bera is on it…';
  try {
    const r = await fetch('/api/build', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'Build failed to start');
    document.getElementById('prompt').value = '';
    msg.textContent = 'Build started — watch it below.';
    loadProjects();
  } catch (e) { msg.textContent = e.message; }
  btn.disabled = false;
});
loadProjects();
setInterval(loadProjects, 4000);
</script>`);
}

// ---------- http plumbing ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
async function parseBody(req) {
  const raw = await readBody(req);
  const ct = String(req.headers['content-type'] || '');
  if (ct.includes('application/json')) { try { return JSON.parse(raw || '{}'); } catch { return {}; } }
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
  return out;
}
function send(res, status, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(body);
}
function redirect(res, to, extra = {}) {
  res.writeHead(302, { Location: to, ...extra });
  res.end();
}
const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json');

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const user = userFromReq(req);

    if (p === '/health') return send(res, 200, 'ok', 'text/plain');
    if (p === '/' && req.method === 'GET') return send(res, 200, landingPage(user));

    if (p === '/signup' && req.method === 'GET') return send(res, 200, authPage(user, 'signup'));
    if (p === '/login' && req.method === 'GET') return send(res, 200, authPage(user, 'login'));

    if (p === '/signup' && req.method === 'POST') {
      const b = await parseBody(req);
      const name = String(b.name || '').trim();
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      if (!name || !email || password.length < 6) return send(res, 200, authPage(user, 'signup', 'Please fill in your name, a valid email, and a password of at least 6 characters.'));
      if (store.users.some(u => u.email === email)) return send(res, 200, authPage(user, 'signup', 'That email already has an account — log in instead.'));
      const nu = makeUser(name, email, password);
      store.users.push(nu); saveStore();
      return redirect(res, '/app', { 'Set-Cookie': `ab_session=${sessionCookie(nu.id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` });
    }

    if (p === '/login' && req.method === 'POST') {
      const b = await parseBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const found = store.users.find(u => u.email === email);
      if (!found || !checkPassword(found, String(b.password || ''))) return send(res, 200, authPage(user, 'login', 'Email or password not recognised. Try again.'));
      return redirect(res, '/app', { 'Set-Cookie': `ab_session=${sessionCookie(found.id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` });
    }

    if (p === '/logout' && req.method === 'POST') {
      return redirect(res, '/', { 'Set-Cookie': 'ab_session=; Path=/; HttpOnly; Max-Age=0' });
    }

    if (p === '/app' && req.method === 'GET') {
      if (!user) return redirect(res, '/login');
      return send(res, 200, dashboardPage(user));
    }

    if (p === '/api/projects' && req.method === 'GET') {
      if (!user) return sendJson(res, 401, { error: 'Log in first.' });
      const mine = store.projects.filter(x => x.userId === user.id)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(x => ({ id: x.id, name: x.name, prompt: x.prompt, status: x.status, steps: x.steps, repoUrl: x.repoUrl || null, liveUrl: x.liveUrl || null, error: x.error || null, createdAt: x.createdAt }));
      return sendJson(res, 200, { projects: mine });
    }

    if (p === '/api/build' && req.method === 'POST') {
      if (!user) return sendJson(res, 401, { error: 'Log in first.' });
      const b = await parseBody(req);
      const prompt = String(b.prompt || '').trim();
      if (prompt.length < 8) return sendJson(res, 400, { error: 'Describe the website you want in a sentence or two.' });
      if (store.projects.some(x => x.userId === user.id && x.status === 'building')) {
        return sendJson(res, 429, { error: 'One of your builds is still running — wait for it to finish, then start the next.' });
      }
      const name = prompt.replace(/\s+/g, ' ').slice(0, 60);
      const project = { id: uid(), userId: user.id, name, prompt, status: 'building', steps: [], repoUrl: null, liveUrl: null, error: null, createdAt: Date.now(), updatedAt: Date.now() };
      store.projects.push(project); saveStore();
      runBuild(project); // async on purpose — the dashboard polls progress
      return sendJson(res, 202, { project: { id: project.id, name: project.name, status: project.status } });
    }

    return send(res, 404, layout('Not found', user, '<div class="panel"><h2>Page not found</h2><p class="muted">That page does not exist. <a href="/">Go home</a></p></div>'));
  } catch (e) {
    console.error('[http]', e);
    return send(res, 500, 'Something went wrong on our side. Please try again.', 'text/plain');
  }
});

server.listen(PORT, () => console.log(`Agent Bera listening on port ${PORT} (github: ${GH_TOKEN ? 'configured' : 'MISSING'}, berahost: ${BH_KEY ? 'configured' : 'MISSING'})`));
