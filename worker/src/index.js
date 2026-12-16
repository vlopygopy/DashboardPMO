/* DashboardPMO upload Worker (Cloudflare Workers, gratis).
   Menulis upload dashboard ke GitHub tanpa Lovable.
   Secrets (wrangler secret put, JANGAN tulis di file ini):
     GITHUB_PAT         - fine-grained PAT, Contents: write,
                          repo vlopygopy/DashboardPMO saja
     SUPABASE_URL       - misal https://xxxxxxxxxxxx.supabase.co
     SUPABASE_ANON_KEY  - anon key project Supabase yang sama
     SUPABASE_SERVICE_ROLE_KEY - service_role key project Supabase
                          (hanya untuk /users; jangan dibagikan)
     BREVO_API_KEY      - API key Brevo (xkeysib-...) untuk
                          /test-email; pengirim harus terverifikasi
                          di Brevo (BREVO_SENDER_EMAIL, opsional,
                          default yussacks@gmail.com)
   Endpoint:
     POST /upload  {kind, filename, content, data, id?}
     POST /archive {action:'delete', ids:[...]}
     POST /users   {action:'list'|'create'|'delete'|'reset', ...}
                   Hanya Owner. List/buat/hapus akun Admin lewat
                   Supabase Auth Admin API; reset mengirim tautan
                   reset password ke email pengguna.
     POST /pic-emails {emails:{nama: email}}
                   Admin/Owner. Simpan pemetaan email PIC ke
                   config/pic-emails.json. Nama dinormalisasi
                   (huruf kecil, spasi tunggal) agar Dedik, dedik
                   dan DedIk dianggap PIC yang sama.
     POST /test-email {to, name?}
                   Admin/Owner. Kirim satu email test ke alamat
                   PIC lewat Brevo untuk memastikan alamatnya
                   benar dan bisa menerima email.
   Keduanya butuh header Authorization: Bearer <token Supabase>.
   Role: email yussacks@gmail.com adalah Owner, user Supabase lain
   yang terverifikasi adalah Admin. Pengunjung tanpa token ditolak. */

const OWNER = 'vlopygopy';
const REPO = 'DashboardPMO';
const BRANCH = 'main';
const OWNER_EMAIL = 'yussacks@gmail.com';
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
});

async function gh(path, method, body, token) {
  const res = await fetch('https://api.github.com' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dashboardpmo-upload-worker',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || ('GitHub gagal (' + res.status + ').'));
  return data;
}

async function ghFileSha(path, token) {
  try {
    const data = await gh('/repos/' + OWNER + '/' + REPO + '/contents/' + path + '?ref=' + BRANCH, 'GET', null, token);
    return data.sha || null;
  } catch (e) {
    return null;
  }
}

async function ghPutFile(path, base64, message, token) {
  const sha = await ghFileSha(path, token);
  const body = { message, content: base64, branch: BRANCH };
  if (sha) body.sha = sha;
  const data = await gh('/repos/' + OWNER + '/' + REPO + '/contents/' + path, 'PUT', body, token);
  return data.content;
}

async function ghDeleteFile(path, token) {
  const sha = await ghFileSha(path, token);
  if (!sha) return;
  await gh('/repos/' + OWNER + '/' + REPO + '/contents/' + path, 'DELETE', { message: 'Hapus arsip laporan PMO', sha, branch: BRANCH }, token);
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
}

function fromBase64(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function verifyUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/user', {
    headers: { Authorization: 'Bearer ' + token, apikey: env.SUPABASE_ANON_KEY },
  });
  if (!res.ok) return null;
  const user = await res.json();
  if (!user || !user.email) return null;
  return { email: String(user.email).toLowerCase(), role: String(user.email).toLowerCase() === OWNER_EMAIL ? 'Owner' : 'Admin' };
}

async function readManifest(token) {
  const sha = await ghFileSha('uploads/manifest.json', token);
  if (!sha) return { archives: [] };
  const data = await gh('/repos/' + OWNER + '/' + REPO + '/contents/uploads/manifest.json?ref=' + BRANCH, 'GET', null, token);
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64(data.content.replace(/\n/g, ''))));
    return Array.isArray(parsed.archives) ? parsed : { archives: [] };
  } catch (e) {
    return { archives: [] };
  }
}

async function readArchiveData(id, token) {
  const data = await gh('/repos/' + OWNER + '/' + REPO + '/contents/uploads/' + id + '/data.json?ref=' + BRANCH, 'GET', null, token);
  return JSON.parse(new TextDecoder().decode(fromBase64(data.content.replace(/\n/g, ''))));
}

async function handleUpload(body, env) {
  const kinds = { weekly: 'weekly.xlsx', pivot: 'pivot.xlsx', screenshot1: 'screenshot1.png', screenshot2: 'screenshot2.png' };
  if (!body || !kinds[body.kind] || typeof body.filename !== 'string' || !body.filename || typeof body.content !== 'string') {
    return json({ error: 'Data upload tidak valid.' }, 400);
  }
  const bytes = fromBase64(body.content);
  if (bytes.length > MAX_FILE_BYTES) return json({ error: 'Ukuran file maksimal 5 MB.' }, 400);
  if (!body.data || typeof body.data !== 'object') return json({ error: 'Data upload tidak valid.' }, 400);

  const token = env.GITHUB_PAT;
  const now = new Date().toISOString();
  let id = body.id;
  let saved = null;
  if (body.kind === 'weekly' || !id) {
    id = Date.now() + '-' + crypto.randomUUID();
    saved = { ...body.data, filename: body.filename, updatedAt: now };
  } else {
    saved = await readArchiveData(id, token);
    Object.assign(saved, body.data, { updatedAt: now });
    if (body.kind === 'pivot') saved.filename = saved.filename || body.filename;
  }

  const folder = 'uploads/' + id + '/';
  const fileName = kinds[body.kind];
  await ghPutFile(folder + fileName, body.content, 'Perbarui data laporan PMO', token);
  const files = { ...(saved.files || {}) };
  files[body.kind === 'weekly' ? 'weekly' : body.kind] = { name: body.filename, path: folder + fileName };
  saved.files = files;
  await ghPutFile(folder + 'data.json', toBase64(JSON.stringify(saved)), 'Perbarui data laporan PMO', token);

  const manifest = await readManifest(token);
  const entry = { id, filename: body.kind === 'weekly' ? body.filename : (saved.filename || body.filename), uploadedAt: now };
  manifest.archives = [entry, ...manifest.archives.filter((a) => a.id !== id)];
  await ghPutFile('uploads/manifest.json', toBase64(JSON.stringify(manifest)), 'Perbarui data laporan PMO', token);
  return json({ id, updatedAt: now, files });
}

async function handleDelete(body, env) {
  if (!body || body.action !== 'delete' || !Array.isArray(body.ids) || !body.ids.length || body.ids.length > 100) {
    return json({ error: 'Pilihan arsip tidak valid.' }, 400);
  }
  const token = env.GITHUB_PAT;
  let count = 0;
  for (const id of body.ids) {
    if (typeof id !== 'string' || !/^[0-9]+-[0-9a-f-]+$/.test(id)) continue;
    const listing = await gh('/repos/' + OWNER + '/' + REPO + '/contents/uploads/' + id + '?ref=' + BRANCH, 'GET', null, token).catch(() => []);
    const items = Array.isArray(listing) ? listing : [];
    for (const item of items) await ghDeleteFile(item.path, token);
    count++;
  }
  const manifest = await readManifest(token);
  manifest.archives = manifest.archives.filter((a) => !body.ids.includes(a.id));
  await ghPutFile('uploads/manifest.json', toBase64(JSON.stringify(manifest)), 'Perbarui data laporan PMO', token);
  return json({ count });
}

function normalizePicName(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

async function handlePicEmails(body, env, user) {
  if (!user) return json({ error: 'Masuk sebagai admin terlebih dahulu.' }, 401);
  if (!body || typeof body.emails !== 'object' || Array.isArray(body.emails)) {
    return json({ error: 'Data email PIC tidak valid.' }, 400);
  }
  const entries = Object.entries(body.emails);
  if (entries.length > 200) return json({ error: 'Maksimal 200 PIC.' }, 400);
  const map = {};
  for (const [rawName, rawEmail] of entries) {
    const name = normalizePicName(rawName);
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!name || name.length > 100) return json({ error: 'Nama PIC tidak valid.' }, 400);
    if (!email) continue;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Email tidak valid: ' + email }, 400);
    map[name] = email;
  }
  await ghPutFile('config/pic-emails.json', toBase64(JSON.stringify(map, null, 2) + '\n'), 'Perbarui email PIC', env.GITHUB_PAT);
  return json({ saved: Object.keys(map).length });
}

async function handleTestEmail(body, env, user) {
  if (!user) return json({ error: 'Masuk sebagai admin terlebih dahulu.' }, 401);
  const to = body && typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
  const name = body && typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json({ error: 'Alamat email tujuan tidak valid.' }, 400);
  if (!env.BREVO_API_KEY) {
    return json({ error: 'Layanan email belum dikonfigurasi. Isi secret BREVO_API_KEY di Worker dan verifikasi pengirim di Brevo.' }, 500);
  }
  const senderEmail = (env.BREVO_SENDER_EMAIL || OWNER_EMAIL).trim().toLowerCase();
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: 'DashboardPMO', email: senderEmail },
      replyTo: { email: senderEmail },
      to: [{ email: to, ...(name ? { name } : {}) }],
      subject: '[Test] Email DashboardPMO',
      textContent: 'Dear ' + (name || 'Bapak/Ibu') + ',\n\n' +
        'Ini email test dari DashboardPMO untuk memastikan alamat email ini benar dan bisa menerima email pengingat task overdue.\n\n' +
        'Tidak perlu membalas email ini.\n\n' +
        'Atas bantuan dan kerjasamanya saya ucapkan terimakasih.',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data && data.message ? data.message : ('Brevo menolak (' + res.status + ').');
    return json({ error: 'Email test gagal dikirim: ' + detail }, 502);
  }
  return json({ sent: true, to });
}

async function sbAdmin(path, method, body, env) {
  const base = env.SUPABASE_URL.replace(/\/$/, '');
  const res = await fetch(base + '/auth/v1/admin' + path, {
    method,
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.msg || data.message || ('Supabase gagal (' + res.status + ').'));
  return data;
}

async function handleUsers(body, env, user) {
  if (!user || user.role !== 'Owner') return json({ error: 'Hanya Owner yang dapat mengelola pengguna.' }, 403);
  if (!env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'Kelola Pengguna belum aktif: secret SUPABASE_SERVICE_ROLE_KEY belum diisi di Worker.' }, 500);
  if (!body || typeof body.action !== 'string') return json({ error: 'Aksi tidak valid.' }, 400);
  if (body.action === 'list') {
    const data = await sbAdmin('/users?per_page=100', 'GET', null, env);
    const users = (data.users || []).map((u) => ({
      id: u.id,
      email: u.email,
      role: String(u.email || '').toLowerCase() === OWNER_EMAIL ? 'Owner' : 'Admin',
      created_at: u.created_at || null,
      last_sign_in_at: u.last_sign_in_at || null,
    }));
    return json({ users });
  }
  if (body.action === 'create') {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Email tidak valid.' }, 400);
    if (password.length < 8) return json({ error: 'Kata sandi minimal 8 karakter.' }, 400);
    if (email === OWNER_EMAIL) return json({ error: 'Email Owner sudah terdaftar.' }, 400);
    const created = await sbAdmin('/users', 'POST', { email, password, email_confirm: true, user_metadata: { role: 'admin' } }, env);
    return json({ id: created.id, email: created.email });
  }
  if (body.action === 'delete') {
    if (typeof body.id !== 'string' || !body.id) return json({ error: 'ID pengguna tidak valid.' }, 400);
    const target = await sbAdmin('/users/' + encodeURIComponent(body.id), 'GET', null, env);
    if (String(target.email || '').toLowerCase() === OWNER_EMAIL) return json({ error: 'Akun Owner tidak dapat dihapus.' }, 400);
    await sbAdmin('/users/' + encodeURIComponent(body.id), 'DELETE', null, env);
    return json({ deleted: true });
  }
  if (body.action === 'reset') {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Email tidak valid.' }, 400);
    const base = env.SUPABASE_URL.replace(/\/$/, '');
    const res = await fetch(base + '/auth/v1/recover', {
      method: 'POST',
      headers: { apikey: env.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) throw new Error('Tautan reset gagal dikirim.');
    return json({ sent: true });
  }
  return json({ error: 'Aksi tidak dikenal.' }, 400);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      });
    }
    if (request.method !== 'POST') return json({ error: 'Hanya POST.' }, 405);
    if (!env.GITHUB_PAT || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
      return json({ error: 'Worker belum dikonfigurasi (secret belum diisi).' }, 500);
    }
    const user = await verifyUser(request, env);
    if (!user) return json({ error: 'Masuk sebagai admin terlebih dahulu.' }, 401);
    const url = new URL(request.url);
    let body = null;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: 'Body harus JSON.' }, 400);
    }
    try {
      if (url.pathname === '/upload') return await handleUpload(body, env);
      if (url.pathname === '/archive') return await handleDelete(body, env);
      if (url.pathname === '/users') return await handleUsers(body, env, user);
      if (url.pathname === '/pic-emails') return await handlePicEmails(body, env, user);
      if (url.pathname === '/test-email') return await handleTestEmail(body, env, user);
      return json({ error: 'Endpoint tidak dikenal.' }, 404);
    } catch (e) {
      return json({ error: e.message || 'Worker gagal.' }, 500);
    }
  },
};
