# Deploy Cloudflare Worker DashboardPMO

Worker ini menggantikan backend Lovable untuk upload dan hapus arsip.
Biaya: $0 (paket gratis Cloudflare Workers, 100 ribu request/hari).

## 1. Buat GitHub PAT

1. GitHub > Settings > Developer settings > Personal access tokens >
   Fine-grained tokens > Generate new token.
2. Repository access: Only select repositories > `vlopygopy/DashboardPMO`.
3. Permissions > Repository permissions > Contents: **Read and write**.
   Jangan tambah izin lain.
4. Salin tokennya. Token ini hanya terlihat sekali.

## 2. Buat project Supabase gratis (kalau belum ada)

1. https://supabase.com > New project (paket gratis).
2. Authentication > Users > Add user: buat akun Owner
   `yussacks@gmail.com` dan akun Admin lain. Owner dikenali dari
   email ini; user Supabase lain yang login dianggap Admin.
3. Catat dari Settings > API: Project URL dan `anon public` key.
4. Authentication > URL Configuration > Site URL: isi dengan alamat
   GitHub Pages dashboard (misal
   `https://vlopygopy.github.io/DashboardPMO/`), supaya tautan
   reset password kembali ke dashboard.

## 3. Deploy Worker

1. Install Wrangler sekali: `npm install -g wrangler` lalu
   `wrangler login` (login Cloudflare gratis).
2. Dari folder `worker/` ini, jalankan:
   `wrangler secret put GITHUB_PAT`
   `wrangler secret put SUPABASE_URL`
   `wrangler secret put SUPABASE_ANON_KEY`
   Tempel tiap nilai saat diminta. Nilai tidak pernah masuk file.
3. `wrangler deploy`
4. Catat URL Worker yang tampil, misal
   `https://dashboardpmo-upload.<subdomain>.workers.dev`.

## 4. Sambungkan dashboard

1. Di `config.js` dashboard, isi:
   - `SUPABASE_URL` dengan Project URL Supabase
   - `SUPABASE_ANON_KEY` dengan anon key Supabase
   - `WORKER_URL` dengan URL Worker dari langkah 3
2. Push `config.js` ke repo. File ini hanya berisi nilai publik
   (URL dan anon key), bukan secret.

## 5. Uji sebelum menghapus Lovable

1. Login sebagai Admin di dashboard, upload satu file Excel kecil,
   periksa folder arsip baru muncul di `uploads/` dan
   `uploads/manifest.json` terbarui.
2. Hapus arsip uji lewat Kelola Arsip.
3. Baru setelah itu hapus project Lovable `task-trail-weekly`.

## Keamanan

- PAT hanya punya Contents: write untuk satu repo. Kalau bocor,
  cabut di GitHub dan buat baru, lalu `wrangler secret put`
  ulang. Jangan pernah menulis PAT di repo, chat, atau `config.js`.
- Worker menolak request tanpa token Supabase yang valid, dan
  hanya Owner/Admin yang bisa upload/hapus.
- Jangan aktifkan token tanpa batas waktu; beri masa berlaku
  (misal 90 hari) dan perbarui berkala.
