# BUILD-SPEC — SetPay Agent (ETHGlobal Agentic Markets)

**Ditulis:** 1 Des 2026 (persiapan sebelum hacking; bukan kode proyek).
**Track:** Continuity — Extend Open Source (repo lama SetPay + fitur baru selama event).
**Target hadiah utama:** Uniswap Foundation $5.000 (pembagian 1st/2nd/3rd belum diumumkan per cek 1 Des 15:52 WITA).
**Jendela build:** Jumat 4 Des 2026 01:00 WITA (Kamis 3 Des 12:00 EST) s.d. submit Senin 7 Des 01:00 WITA (Minggu 6 Des 12:00 EST).
**Aturan keras:**
- TIDAK ADA kode proyek sebelum 4 Des 01:00 WITA. Persiapan yang boleh: baca docs, setup tooling/API key, verifikasi alamat token.
- `FEEDBACK.md` di root repo WAJIB untuk eligibility hadiah Uniswap.
- Video demo: 2–4 menit, ≥720p, TANPA suara (keputusan Mas; TTS/AI voiceover dilarang eksplisit; tanpa rekaman HP).
- Atribusi AI transparan di README + kontribusi manusia Mas yang nyata (pilih track/arah, review + tes aplikasi sendiri, teks submisi).
- Demo harus LIVE tanpa mock: transaksi Sepolia nyata, quote Uniswap nyata.
- Stake 0,005 ETH kembali hanya bila proyek di-submit — bila ada bencana, submit proyek parsial pun tetap lebih baik daripada tidak submit.

---

## 1. Yang sudah ada (SetPay V2, live sejak 17 Nov 2026)

Repo: https://github.com/masboyalexandria/setpay (HEAD saat cek 1 Des: `2b97305`).

| Komponen | Alamat / fakta |
|---|---|
| SetPayVault (Lasna 5318007) | `0x46Bcf7E15420B3D3336B8a2257708d0953817CF6` — registry plan + escrow. `deposit()`, `createPlan(payee, amount, intervalTicks, payments, currentTick)`, `cancelPlan(planId)`, `withdraw(amount)`, `duePlanIds(tick, maxCount)`, `plans(id) → (payer, payee, amount, intervalTicks, paymentsLeft, nextDueTick, active)` |
| SetPaySchedulerV2 (Lasna, live) | `0x77404b64517faecCf332daFB22e5546C6A407213` — react() per Cron100 tick, baca `duePlanIds`, minta callback ke Sepolia `executePayment(address,address,uint256,uint256,uint256)`, auto-unsubscribe saat semua plan selesai |
| SetPayPayout (Sepolia 11155111, live) | `0x2424639753F73b56781127522Cf8b61F0905d03c` — float native ETH, bayar per callback terautentikasi (proxy Sepolia `0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4` + sender scheduler) |
| Lasna RPC | `https://lasna-rpc.rnk.dev/` |
| Sepolia RPC (terverifikasi live 1 Des) | `https://ethereum-sepolia-rpc.publicnode.com` (chainId `0xaa36a7` = 11155111) |
| Test | 22 test fungsi (15 V1 + 7 V2), README menyatakan `forge test` 22 passing. **Catatan persiapan 1 Des:** test TIDAK dijalankan ulang saat persiapan (clone baru kena execution-risk check; dilarang menjalankan build/test di dalamnya). Langkah pertama build 4 Des: jalankan `forge test` di sesi build dan pastikan 22/22 hijau sebelum kode baru. |

Loop yang sudah terbukti (demo plan #1, README): `createPlan` → tick 9/11/13 → 3 callback Sepolia → plan selesai → scheduler unsubscribe sendiri. Yang dinilai di ETHGlobal HANYA kerja baru di bawah ini.

## 2. Yang BARU (kerja selama hackathon — inilah yang dinilai)

**SetPay Agent**: layanan agen off-chain (TypeScript/Node) di `agent/` dalam repo yang sama, yang mengelola langganan kripto end-to-end:

```
Subscriber (bahasa natural)
        │
        ▼
[1] Parser niat ──► rencana terstruktur {payee, amount, token, interval, payments}
        │
        ▼
[2] Plan discovery ──► cocokkan ke plan SetPay yang ada (baca vault Lasna),
        │              atau buat plan baru (vault.createPlan)
        ▼
[3] Due watcher ──► pantau plan jatuh tempo (duePlanIds + event PaymentRequested)
        │
        ▼
[4] Settlement via Uniswap API (Sepolia)
        │   POST /check_approval → POST /quote (token → USDC)
        │   → POST /swap → tanda tangan + broadcast (RPC Sepolia)
        ▼
[5] Bayar USDC ke payee ──► catat tx hash, log instalment, hormati spending limit
```

### 2.1 Parser niat (bahasa natural → plan)
- Rule-based deterministik (template + regex), TANPA dependensi LLM/API key eksternal — bisa diuji penuh dan tidak gagal karena kuota pihak ketiga.
- Kenali: jumlah + simbol token ("0.05 USDC", "10 DAI"), payee (alamat 0x… atau nama terdaftar), interval ("every day", "weekly", "every 2 hours", "setiap hari"), jumlah pembayaran ("5 times", "3x").
- Output: `{ payee, amountWei, tokenSymbol, intervalSeconds, payments }` + ringkasan bahasa manusia yang ditampilkan untuk konfirmasi sebelum plan dibuat.
- Penolakan eksplisit untuk input ambigu (jumlah hilang, token tidak dikenal, alamat tidak valid) — agen tidak pernah menebak diam-diam.

### 2.2 Plan discovery
- Baca registry: `planCount()`, `plans(id)`, `duePlanIds(tick, max)` via Lasna RPC (read-only, viem).
- Cocokkan niat subscriber ke plan aktif miliknya (payer + payee + amount + interval). Bila tidak ada yang cocok → buat plan baru: `deposit()` bila saldo kurang, lalu `createPlan(...)` dengan `currentTick` dari `scheduler.tickCount()`.
- Denominasi plan: USDC (yang diterima payee). Sumber dana subscriber boleh token lain (mis. WETH) — dikonversi saat settlement.

### 2.3 Due watcher
- Poll `tickCount()` + `duePlanIds(tick, 10)` tiap ~30 detik; dedup per (planId, tick) agar instalment tidak dieksekusi dua kali.
- Hormati auto-pause scheduler: plan yang sudah selesai/dibatalkan tidak disentuh.

### 2.4 Settlement via Uniswap API (inti hadiah Uniswap)
Base: `https://trade-api.gateway.uniswap.org/v1` — header wajib: `x-api-key`, `Content-Type: application/json`, `Accept: application/json` (persis; header cacat → 401). Tambahkan `x-universal-router-version: 2.1.2` dan header atribusi `X-Agent-Info` (agen AI).

Urutan per instalment jatuh tempo:
1. `POST /check_approval` — cek allowance Permit2 untuk tokenIn dari wallet agen. Bila perlu approval, tanda tangani + broadcast tx approval yang dikembalikan.
2. `POST /quote` — `tokenIn` = token dana subscriber (mis. WETH Sepolia), `tokenOut` = USDC Sepolia, `tokenInChainId`/`tokenOutChainId` = 11155111, `type: EXACT_INPUT`, `amount` = nilai instalment dalam tokenIn, `swapper` = wallet agen, `autoSlippage` (atau `slippageTolerance` eksplisit), `deadline` pendek. **Jangan set `protocols` ke UniswapX** — UniswapX tidak tersedia di testnet; routing yang diharapkan `CLASSIC`.
3. Bila `permitData` tidak null → tanda tangani EIP-712 (`signTypedData`) dan kirim `signature` + `permitData` bersama quote ke langkah berikut (keduanya wajib berpasangan; signature hanya berlaku untuk quote itu).
4. `POST /swap` — terima `TransactionRequest`; validasi `data` tidak kosong dan TIDAK PERNAH diubah; simulasi via RPC (`eth_call`) sebelum broadcast.
5. Broadcast via Sepolia RPC; tunggu receipt; catat tx hash. Quote yang lebih tua dari 30 detik harus di-refresh, bukan di-broadcast.
6. Transfer USDC hasil swap ke payee (ERC-20 `transfer` dari wallet agen); catat tx hash pembayaran; log instalment selesai.
7. Penanganan error per `errorCode`: `NoRouteFoundError` → coba pasangan token cadangan / laporkan; `QuoteAmountTooLowError` → naikkan ukuran atau lewati dengan log; `UpstreamTimeoutError` → satu-satunya yang aman di-retry tanpa ubah parameter; 429 → backoff (limit default 6 req/detik per key); 500/503 → retry backoff.

**Alamat token Sepolia (USDC, WETH):** JANGAN hardcode dari ingatan. Resolve saat build via `GET /tokens?chainId=11155111` (butuh key) dan verifikasi rute ada (quote harus kembali `CLASSIC`; bila `NoRouteFoundError`, periksa pasangan/pool lain sebelum menyimpulkan). Universal Router 2.1.2 Sepolia: `0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3` (dari halaman Supported Chains, terverifikasi 1 Des).

### 2.5 Guardrails (spending limits — tema "no payment can exceed what the subscriber approved")
- Cap per instalment = `plan.amount`; cap per plan = `plan.amount × plan.payments` — agen menolak eksekusi di luar cap dengan log eksplisit.
- Wallet agen hanya memegang dana escrow plan yang sedang dilayani (bukan dana umum); kunci privat wallet agen disimpan seperti kunci operasional lain (file terpisah chmod 600, tidak pernah di-commit, bukan kunci pribadi Mas).
- Kill switch: env flag untuk menghentikan eksekusi settlement tanpa mematikan watcher.

### 2.6 Antarmuka
- CLI (`agent`): `parse "<kalimat>"`, `create-plan`, `run-once` (eksekusi instalment jatuh tempo sekarang — untuk demo), `watch` (loop), `demo` (skrip demo end-to-end live).
- Output CLI bahasa manusia + JSON terstruktur (tx hash, jumlah, status) agar mudah difilmkan untuk video demo.

## 3. Rencana file (baru, mulai 4 Des 01:00 WITA)

```
agent/
  package.json            (viem, typescript; script: build, test, demo)
  src/uniswap.ts          (klien Uniswap API: checkApproval, quote, swap, status)
  src/parser.ts           (parser niat rule-based)
  src/plans.ts            (baca vault Lasna, cocokkan/buat plan)
  src/settle.ts           (eksekutor settlement + guardrails)
  src/cli.ts              (perintah CLI + demo)
  test/parser.test.ts
  test/settle.test.ts     (klien API di-inject; guardrail + alur quote→swap→pay)
  test/plans.test.ts
FEEDBACK.md               (root repo — WAJIB Uniswap; finalisasi dari FEEDBACK-DRAFT.md)
README.md                 (tambah: arsitektur agen, apa yang lama vs baru, setup, atribusi AI)
```

Commit berkala sejak awal event (jangan satu commit raksasa di akhir — histori commit adalah bukti kerja selama event).

## 4. Rencana test

1. **Regresi kontrak lama:** `forge test` → 22/22 hijau sebelum menyentuh kode baru.
2. **Unit (vitest/node:test):**
   - Parser: ≥12 kasus (EN + ID, token berbeda, interval berbeda, input ambigu → penolakan).
   - Settlement: alur check_approval → quote → swap → broadcast → pay dengan klien API palsu yang di-inject (menguji urutan panggilan, pairing signature+permitData, penolakan di luar cap, refresh quote >30 detik, retry hanya untuk UpstreamTimeoutError).
   - Plans: pencocokan niat ke plan, pembuatan plan dengan currentTick benar.
3. **Live end-to-end (bukan mock, untuk demo):** skrip `demo` di Sepolia nyata: wrap ETH→WETH, buat plan, eksekusi 1–2 instalment dengan swap WETH→USDC via Uniswap API, bayar USDC ke payee demo, cetak semua tx hash; verifikasi saldo USDC payee bertambah di Etherscan Sepolia.
4. **Kriteria lolos demo:** minimal 1 instalment penuh (quote → swap tx sukses → USDC diterima payee) terekam untuk video.

## 5. Jadwal 4–6 Des (WITA)

| Waktu | Kerja |
|---|---|
| Jum 4 Des 01:00–04:00 | Branch `ethglobal-agent`; `forge test` 22/22; daftar API key Uniswap (dashboard); top-up Sepolia ETH (faucet Hacker Pack); spike: quote + swap WETH→USDC Sepolia live (1 tx sukses = gerbang lolos) |
| Jum 4 Des 04:00–12:00 | `uniswap.ts` + `parser.ts` + test parser; resolve alamat token via `/tokens` |
| Jum 4 Des 12:00 – Sab 5 Des 12:00 | `plans.ts` + `settle.ts` + guardrails + test settlement; eksekusi instalment live pertama |
| Sab 5 Des 12:00 – Ming 6 Des 12:00 | CLI + skrip demo end-to-end; README (arsitektur, lama vs baru, atribusi AI); FEEDBACK.md final |
| Ming 6 Des 12:00–22:00 | Mas review + tes aplikasi sendiri; rekam video demo senyap <3 menit; cek ulang semua kriteria submit |
| Ming 6 Des 22:00–24:00 | Submit via Hacker Dashboard (pilih hadiah partner: Uniswap utama). Buffer 1 jam sebelum deadline 7 Des 01:00 |

## 6. Risiko & cadangan

| Risiko | Mitigasi / cadangan |
|---|---|
| Daftar API key butuh login Google/GitHub Mas | Lakukan di menit pertama build (01:00); siapkan sesi browser Mas. Bila key tidak kunjung dapat, fallback: quoting client-side via Uniswap SDK v3/v4 (tanpa API) — tapi itu melemahkan klaim hadiah API; utamakan key. |
| Likuiditas Sepolia tipis / `NoRouteFoundError` | Coba pasangan WETH↔USDC dulu (paling mungkin ada pool); cadangan: WETH↔DAI atau Base Sepolia (84532) bila Sepolia kering — tapi SetPayPayout ada di Sepolia, jadi tetap di 11155111 sebisa mungkin. |
| Callback Reactive lambat untuk video | `run-once` mengeksekusi instalment jatuh tempo atas perintah (tetap tx nyata); loop Reactive tetap jalan di latar sebagai bukti "set it and forget it". |
| Quote basi / revert | Refresh quote >30 detik, `deadline` pendek, simulasi `eth_call` sebelum broadcast, slippage otomatis. |
| Kehabisan waktu | Submit proyek parsial yang jujur (stake kembali); jangan pernah melewatkan deadline demi fitur tambahan. |

## 7. Checklist submit (6 Des)

- [ ] Repo publik, commit berkala sejak 4 Des 01:00 WITA
- [ ] `FEEDBACK.md` di root repo (final, dari pengalaman build nyata)
- [ ] README: apa yang lama (SetPay V2) vs baru (agen), arsitektur, setup instructions, atribusi AI transparan
- [ ] Video 2–4 menit, ≥720p, tanpa suara, demo live Sepolia (bukan mock, bukan rekaman HP)
- [ ] Hadiah partner dipilih (maks 3): Uniswap Foundation sebagai utama
- [ ] Mas sudah review + tes aplikasi sendiri (kontribusi manusia tercatat)
- [ ] Submit sebelum Senin 7 Des 01:00 WITA

---

## 8. Penguatan 2 Des 2026 (audit malam sebelum kickoff — persiapan, bukan kode proyek)

Audit dijalankan 2 Des ~19:54 WITA. Semua verifikasi di bawah adalah hasil cek langsung malam ini.

### 8.1 Hasil verifikasi 2 Des

| Item | Hasil |
|---|---|
| Uniswap API key | HIDUP. `GET /tokens?chainId=11155111` → HTTP 200; `POST /quote` WETH→USDC Sepolia → HTTP 200, routing `CLASSIC`, `permitData` terisi (alur Permit2 akan dipakai). Key TIDAK perlu didaftarkan ulang — langkah "daftar API key" di §5/§6 sudah basi, lewati. |
| Alamat token Sepolia (terverifikasi on-chain via `symbol()`/`decimals()`) | WETH `0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14` (18 des, juga ada di daftar `/tokens`); USDC `0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8` (6 des, terverifikasi on-chain). **Catatan celah:** daftar `/tokens` untuk 11155111 HANYA memuat 2 token (UNI + WETH) — USDC tidak terdaftar di sana, tetapi quote WETH→USDC tetap berhasil. Jangan berhenti hanya karena USDC absen dari `/tokens`; verifikasi alamat token selalu on-chain (`symbol`/`decimals`) sebelum quote. |
| Harga pool testnet | Quote 0,01 WETH → ±4.270.082 USDC (pool Sepolia tidak realistis). **Implikasi demo:** pakai ukuran instalment SANGAT kecil (mis. 0,0001–0,001 WETH) dan periksa `priceImpact`/slippage di quote; jangan pernah menampilkan harga testnet sebagai harga nyata di README/video. |
| `forge test` repo SetPay | **22/22 hijau** (15 V1 + 7 V2), dijalankan ulang 2 Des malam di `~/workspace/reactive-buildathon/setpay`. |
| Saldo Sepolia ETH wallet koleksi `0xdcd7…7CA7` | **0,1878 ETH** (blok 12.256.556) — cukup untuk gas demo berkali-kali. |
| Lasna RPC + vault | `https://lasna-rpc.rnk.dev/` hidup (blok 9.772.656); `planCount()` = 2. Jalur baca `plans.ts` aman. |
| Hedera testnet RPC | `https://testnet.hashio.io/api` hidup, chainId `0x128` = 296. **Belum terverifikasi:** faucet HBAR testnet (portal Hedera umumnya butuh akun portal) — uji di awal stretch Hedera; bila terblokir >2 jam, lewati sesuai aturan kickoff. |
| ENS Sepolia | **[DIGANTIKAN §14 — alamat tebakan di baris ini gugur]** Set resmi Sepolia ENSv2 (docs Deployments, terverifikasi live 4–5 Des): ETHRegistrar `0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3`, ETHRegistry `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4`, MockUSDC `0x240b0316df57887dbbe58b586508b19e633a14aa`, UniversalResolverV2 `0x24e1d8e068620b647ca097f961a61055f4f42d72`, proxy UR kanonis `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`, VerifiableFactory `0xda70306c98e97ece36f997a21368e53298572991`. Alamat lama baris ini (UR hackathon `0xd26f…f142`, URV2 `0x4a18…3c70`, MockUSDC `0x768f…7a39`) salah/basi — MockUSDC `0x768f…` ditolak oracle registrar docs saat registrasi live. Track: "Best Integration of AI Agents with ENSv2" $5.000. Detail + penyesuaian build: §14. |

### 8.2 Celah yang ditutup malam ini

1. **Alamat token** — tidak lagi "resolve saat build dari nol": alamat WETH/USDC di atas terverifikasi; spike 4 Des tinggal re-verifikasi cepat + swap.
2. **API key** — terbukti hidup malam ini; risiko §6 "daftar key butuh login Mas" gugur.
3. **Regresi kontrak** — 22/22 hijau terkonfirmasi 2 Des (bukan hanya klaim 1 Des).
4. **ENS** — jalur ENSv2 vs legacy kini eksplisit (sebelumnya BUILD-SPEC tidak memuat ENS sama sekali; hanya cron kickoff yang menyebutnya).
5. **Gambar proyek dashboard** — logo disiapkan: `~/workspace/ethglobal-agentic-markets/setpay-agent-logo.png` (1200×630), siap unggah 6 Des (boleh diganti bila ada desain lebih baik saat build).

### 8.3 Celah yang MASIH terbuka (tangani saat build)

1. **Pendanaan wallet agen di Sepolia** — wallet koleksi Mas punya 0,1878 ETH tetapi Maya tidak bisa menandatangani untuknya. Wallet agen operasional butuh Sepolia ETH sendiri (gas + wrap WETH). Rencana: faucet Sepolia langsung ke alamat wallet agen di menit pertama kickoff (Hacker Pack / faucet publik); cadangan: Mas transfer kecil dari wallet koleksinya. Putuskan + eksekusi di spike 01:00–04:00, jangan ditunda.
2. **Ukuran instalment demo** — pool testnet absurd (§8.1): kunci ukuran kecil + cek price impact; bila quote gagal karena ukuran, sesuaikan bertahap, catat di BUILD-LOG.
3. **Metode rekam video CLI** — belum terverifikasi. Video wajib 2–4 menit ≥720p tanpa suara. Metode yang terbukti di VM ini: render frame terminal/teks ke video via ffmpeg (pola video PredArena 2 Des). Uji metode rekam pada 5 Des (bukan 6 Des) agar tidak mepet.
4. **Demo link formulir** — proyek CLI tidak punya URL demo hosted. Rencana: demo link = link video + anchor README demo; bila formulir menuntut URL aplikasi, siapkan halaman statis sederhana berisi tx hash + cara menjalankan (keputusan 5 Des).
5. **FEEDBACK.md final tidak boleh overclaim** — draf menyebut endpoint `/swaps` dan "generate client types dari OpenAPI" sebagai sudah dialami; final hanya boleh mengklaim yang benar-benar dijalankan saat build (per 2 Des: `/tokens` + `/quote` terverifikasi). Isi semua `[ISI SAAT BUILD]` dari log nyata.
6. **Tes oleh Mas** — Mas tidak coding; langkah tesnya harus non-teknis: memilih contoh kalimat pembayaran + penerima, melihat agen menjalankannya, memeriksa tx di explorer. Siapkan skrip tes 3 langkah untuknya pada 6 Des (sudah ada di SUBMIT-CHECKLIST.md).
7. **Faucet Hedera** — lihat §8.1; stretch tetap opsional dan tidak boleh mengancam jalur Uniswap/ENS.

### 8.4 Koreksi jalur repo (ditemukan 2 Des malam)

Clone git yang sebenarnya adalah **`~/workspace/reactive-buildathon/github-repo`** (HEAD `2b97305`, remote `github.com/masboyalexandria/setpay`). Direktori `~/workspace/reactive-buildathon/setpay` BUKAN repo git (tanpa `.git`) — isinya identik (`src/` + `test/` sama persis, terverifikasi diff 2 Des), dan `forge test` 22/22 di atas dijalankan di sana. **Semua kerja git saat build (branch `ethglobal-agent`, commit, push) WAJIB di `github-repo`, bukan di `setpay`.** Cron kickoff + precheck masih menyebut jalur `setpay` — agen utama perlu memperbaikinya sebelum 4 Des 01:00.

---

## 9. Catatan workshop BuidlGuidl 3 Des 2026 (x402 — Kevin Jones)

Rekap lengkap: `BUIDLGUIDL-WORKSHOP.md` (rekaman https://youtube.com/live/-otwPFy2JX4, 32:15; caption YouTube tidak tersedia, rekap dari pemutaran penuh + slide terverifikasi). Butir di bawah ini MENAMBAH catatan kriteria/build; tidak ada keputusan terkunci di §1–§8 yang berubah (track, hadiah Uniswap utama, jadwal, video senyap, demo live Sepolia tetap).

### 9.1 Guardrails ditambah dua lapis (melengkapi §2.5)
Workshop mendemokan wallet agen (1Claw/TEE) dengan tiga batas yang terbukti memblokir pembayaran jahat. SetPay mengadopsi polanya di kode settlement (tanpa TEE, tanpa layanan eksternal):
1. Cap per instalment = `plan.amount` dan cap per plan = `plan.amount × plan.payments` — sudah ada di §2.5.
2. **BARU — cap harian per wallet agen:** total nilai settlement yang dieksekusi wallet agen dalam 24 jam tidak boleh melewati plafon konfigurasi (env, mis. `AGENT_DAILY_CAP_USDC`); instalment yang akan menembus cap ditolak + di-log, bukan dieksekusi sebagian.
3. **BARU — allowlist penerima & kontrak:** transfer USDC hasil swap hanya boleh ke payee dari plan aktif yang sedang dilayani; tx swap hanya boleh ke Universal Router/Permit2 Sepolia yang terverifikasi. Tujuan lain = penolakan eksplisit sebelum broadcast (padanan penolakan "rogue paywall" di demo).
4. Ketiga batas ditegakkan modul settlement, di luar parser — parser hanya menghasilkan niat terstruktur dan tidak pernah menyentuh kunci. Setiap penolakan guardrail mencetak log terstruktur (alasan, planId, jumlah, tujuan) yang bisa difilmkan.
5. Test settlement (§4.2) ditambah kasus: tembus cap harian → tolak; payee di luar allowlist → tolak; router tak dikenal → tolak. Demo (§4.3) menampilkan minimal satu penolakan guardrail live di samping satu instalment sukses.

### 9.2 Framing submisi (README/video — tanpa klaim baru yang tidak dijalankan)
- Bingkai cap plan sebagai persetujuan plafon ala skema `upto` x402/Permit2: subscriber menyetujui batas, agen hanya mengeksekusi instalment jatuh tempo di dalam batas itu. Permit2 memang sudah dipakai jalur Uniswap kita — framing ini akurat, bukan tempelan.
- Tampilkan urutan bukti per instalment (quote → signature Permit2 → tx swap → tx bayar USDC → saldo payee) sejelas demo workshop menampilkan 402 → header bayar → settled tx → 200.
- Riwayat instalment on-chain (tx hash per pembayaran) diposisikan sebagai rekam jejak agen yang verifiable (semangat ERC-8004 reputation) — cukup log + tautan explorer; TIDAK membangun registry ERC-8004 baru.
- Future work konkret (satu paragraf, bukan scope): batch-settlement cicilan (tanda tangan EIP-712 per instalment, settle berkelompok), deferred settlement/rekonsiliasi untuk B2B, dan pembayaran x402 untuk layanan yang dikonsumsi agen. Sebut sebagai arah, jangan janjikan sebagai fitur event ini.
- Kejujuran kematangan: jangan mengutip angka adopsi x402 sebagai klaim pasar kita; label testnet + ukuran instalment kecil tetap (§8.1). Verifikasi aset on-chain (`symbol`/`decimals`) dipertahankan — workshop memperingatkan jebakan salah kontrak USDC yang sama.

### 9.3 Yang TIDAK diambil dari workshop
- Tidak ada jalur pembayaran x402 kedua di build ini (mengancam jadwal + tidak menambah klaim Uniswap). Tidak ada ketergantungan ke 1Claw/TEE/facilitator eksternal. Kunci wallet agen tetap file chmod 600 terpisah berisi hanya escrow plan yang dilayani (§2.5), bukan kunci Mas.
- Kriteria tersirat yang dipegang: agen membayar sendiri secara programatis, guardrail terbukti memblokir, kunci terpisah dari niat, bukti tx nyata yang bisa diklik, klaim jujur soal batas testnet.

---

## 10. Catatan workshop Hedera 3 Des 2026 (Jake Hall — stretch Hedera)

Rekap lengkap: `HEDERA-WORKSHOP.md` (rekaman https://youtube.com/live/4caodhdi1uc, 30:40; caption otomatis YouTube dibaca penuh + cek silang transkripsi lokal + verifikasi nama/endpoint ke repo `hedera-dev/hedera-skills` dan docs.hedera.com). Butir di bawah ini MENGUBAH rencana stretch Hedera di §8.3.7 (sebelumnya: opsional generik, faucet belum terverifikasi, lewati bila terblokir >2 jam). Keputusan terkunci lain tidak berubah: Uniswap hadiah utama, ENSv2 kedua, jadwal, video senyap, demo live Sepolia tetap.

### 10.1 Kriteria bounty Hedera (pool $15.000 — dicek 3 Des via cermin prizes Medalist + ucapan Jake; halaman ethglobal.com terhalang Cloudflare, verifikasi ulang rincian tempat Built on Hedera di dashboard saat submit)

| Track | Hadiah | Syarat inti | Penilaian Mas/SetPay |
|---|---|---|---|
| Most Profitable Agent | $7.000 (1st $4.000, 2nd $2.000, 3rd $1.000) | Agen berakun Hedera sendiri yang menghasilkan DAN membelanjakan; ledger pendapatan-biaya terlihat di HashScan; **revenue harus dari counterparty selain builder (wallet sendiri tidak dihitung)**; README model ekonomi; video ≤5 menit. Ekstra: mainnet revenue nyata, ledger di HCS, ERC-8004/HCS-14. Jake: pemenang bukan volume tertinggi — gaming (akun terkait, pola waktu, business case tak masuk akal) diperiksa dan terdeteksi; paper trade terdeteksi; mainnet = bias positif, testnet = minimum. | **Tidak dikejar.** Revenue demo kita berasal dari wallet sendiri = tidak dihitung; revenue eksternal nyata dalam 3 hari tidak realistis. |
| Smartest DeFi Agent | $7.000 (1st $4.000, 2nd $2.000, 3rd $1.000) | Agen AI memutuskan + mengeksekusi ≥1 aksi DeFi di Hedera testnet/mainnet; README menjelaskan cara agen mengambil keputusan; video ≤5 menit keputusan→aksi. Ekstra: reaksi data live, **guardrails spending-limit**, **audit trail keputusan di HCS**, multi-agen, x402, ERC-8004/HCS-14. Jake: yang menonjol = novelty ("hanya bisa karena AI/agentic reasoning"), bukan reskin/port chain lain; multi-chain boleh asal Hedera berperan penting (contoh Jake: Schedule Service memicu chain lain via CCIP). | **Target stretch — partner prize ketiga** (Uniswap + ENS + Hedera = maks 3). Guardrails + audit trail adalah kekuatan kita yang sudah direncanakan. |
| Built on Hedera | $1.000 | Proyek yang sudah ada di Hedera + kerja baru substansial selama event. | **Tidak eligible** — SetPay hidup di Lasna/Sepolia. |

Kriteria juri umum Hedera (skill `validate-submission`): Innovation 10% · Feasibility 10% · Execution 20% · Integration 15% · Validation 15% · Success 20% · Pitch 10%. Jalankan validator itu sebelum submit dan perbaiki action items-nya.

### 10.2 Desain kaki Hedera (stretch — hanya setelah inti Uniswap+ENS live)

1. **Jadwal on-chain via Schedule Service:** instalment jatuh tempo dipicu panggilan terjadwal HSS (system contract `0x16b`, HIP-1215 generalized scheduled contract calls) — cron native Hedera yang memegang jadwal, agen mengeksekusi settlement Uniswap di Sepolia saat jadwal terpicu. Ini peran load-bearing (bukan tempelan): tanpa HSS, tidak ada pemicu terjadwal tepercaya. Pola referensi: template Scaffold HBAR `payments-scheduler` (ScheduledVault) dan `cross-chain-dca` (HSS → swap Sepolia via Axelar + Uniswap v3).
2. **Audit trail keputusan di HCS:** setiap keputusan instalment (niat terparse, hasil guardrail, quote, tx hash swap + bayar) ditulis sebagai pesan topik HCS — bukti keputusan agen yang bisa diverifikasi juri di HashScan, langsung menjawab poin ekstra "decision audit trail on HCS". Log lokal tetap ada; HCS adalah cermin publiknya.
3. **Aksi token HTS sebagai bukti DeFi di Hedera:** minimal satu operasi HTS nyata dalam alur demo (mis. token kredit/receipt instalment dibuat + ditransfer ke payee via HTS `0x167`/SDK `@hiero-ledger/sdk`). Ingat model asosiasi: akun penerima harus mengasosiasikan token dulu; periksa response code HTS eksplisit (bukan revert ERC-20). Kunci token (admin/supply) ditentukan saat pembuatan.
4. **Tooling selama build:** `npx skills add hedera-dev/hedera-skills` (plugin `system-contracts`, `native-services-js`, `cross-chain` bila perlu Axelar, `hackathon-helper`); Docs MCP `https://docs.hedera.com/mcp` (tanpa auth). Agent Kit tidak wajib untuk kualifikasi; Hosted MCP mode RETURN_BYTES (agen mengusulkan bytes, tanda tangan lokal) selaras pemisahan niat-vs-kunci kita bila dipakai.
5. **Pendanaan testnet:** HBAR testnet gratis dari portal Hedera untuk akun agen operasional (kunci file terpisah chmod 600, bukan kunci Mas). Spike HSS+HCS ditimebox ≤3 jam mulai setelah demo Uniswap live (target 5 Des); bila pendanaan/spike terblokir >2 jam, stretch dilewati sesuai aturan §8.3.7 — submit Uniswap+ENS saja, stake tetap kembali.
6. **Video/README:** tampilkan urutan keputusan Hedera (jadwal HSS terpicu → keputusan + guardrail → settlement Uniswap → pesan HCS + tx HashScan) di samping bukti Sepolia; README menjelaskan cara agen memutuskan (syarat Smartest DeFi) dan memisahkan kerja lama SetPay vs kaki Hedera baru. Label testnet eksplisit; tidak ada klaim revenue (track ini tidak menilainya).

### 10.3 Yang TIDAK diambil dari workshop Hedera

- Tidak mengejar Most Profitable dan tidak memalsukan revenue dari wallet sendiri (Jake: terdeteksi).
- Tidak memindahkan settlement ke mainnet Hedera demi bias mainnet — bias itu terutama Most Profitable; Smartest DeFi menilai keputusan/kegunaan dan testnet lolos kualifikasi. HBAR mainnet = uang Mas, butuh keputusannya.
- Tidak memakai Hedera Harness untuk membangun proyek ini (harness membangun app Scaffold HBAR baru; proyek kita Continuity di repo SetPay — harness mengaburkan atribusi kerja selama event).
- Tidak menambah jalur x402 Hedera kedua; x402 tetap future work (§9.2).
- Template Scaffold HBAR dipakai sebagai referensi pola dengan atribusi bila ada kode yang diadaptasi — bukan disalin mentah sebagai "kerja baru".

---

## 11. Catatan workshop Uniswap 3 Des 2026 (Angela Ocando — hadiah utama)

Rekap lengkap: `UNISWAP-WORKSHOP.md` (rekaman https://youtube.com/live/6xfVXlNWj8M, 11:35; transkrip/caption YouTube belum tersedia saat dicek 23:35–23:53 WITA, rekap dari pemutaran audio penuh + slide terverifikasi). Butir di bawah ini MENAMBAH catatan kriteria/build; tidak ada keputusan terkunci di §1–§10 yang berubah (track Continuity, Uniswap hadiah utama, Sepolia CLASSIC, jadwal, video senyap, demo live tetap). Alur §2.4 terkonfirmasi persis seperti slide resmi workshop: `/check_approval` → approval tx bila perlu → `/quote` → Permit2 sign bila perlu → routing field → `/swap`.

### 11.1 Kriteria & penekanan tim Uniswap (dari workshop)

- Hadiah $5.000: bebas membangun apa pun di atas ekosistem Uniswap selama berinteraksi dengan salah satu protokol mereka — interaksi itu yang diaudit. Pembagian 1st/2nd/3rd tidak disebutkan di video; verifikasi di dashboard saat submit.
- API adalah jalur yang direkomendasikan untuk hackathon (sederhana; delegasikan DeFi ke tooling Uniswap, fokus ke ide besar). Peserta didorong melampaui ide saran AI, terutama keamanan dan kriptografi — guardrails §9.1 adalah jawaban langsung kita.
- Kontrak yang benar diambil dari deployments JSON resmi di developers.uniswap.org (diberikan ke agent); Uniswap skills dipasang agar agent berkonteks benar.
- Workshop TIDAK membahas testnet/Sepolia, langkah API key, error handling, atau FEEDBACK.md — temuan testnet kita (§8.1: UniswapX tidak ada di testnet, `/tokens` Sepolia hanya UNI+WETH) tetap jadi pegangan, dan celah workshop ini adalah bahan FEEDBACK.md yang sah.

### 11.2 Penambahan build (wajib masuk kode/test/README)

1. **Routing-field assertion + cabang eksplisit:** settlement memeriksa `routing` setiap quote sebelum lanjut — `CLASSIC` → `/swap`; `WRAP`/`UNWRAP` → `/swap` jalur wrap/unwrap; `DUTCH_V2`/`DUTCH_V3` → di Sepolia gagal dengan log eksplisit "UniswapX tidak tersedia di testnet" (tidak pernah memanggil `/swap` dengan quote order); routing tak dikenal → penolakan eksplisit. Cabang `/order` (gasless UniswapX) didokumentasikan sebagai jalur mainnet di README/komentar kode, tidak dieksekusi di testnet. Test settlement (§4.2) ditambah kasus: routing DUTCH → tolak+log; routing tak dikenal → tolak; `permitData` null → lanjut tanpa signature.
2. **Spike WRAP routing (tambah ke spike §5, 4 Des 01:00–04:00):** uji quote ETH→WETH Sepolia via API; bila routing `WRAP` dan tx `/swap` sukses, pendanaan demo memakai API untuk wrap (fallback: `WETH.deposit()` manual §4.3). Catat hasil di BUILD-LOG; klaim FEEDBACK hanya yang benar-benar jalan.
3. **Deployments JSON sebagai sumber alamat:** unduh dari developers.uniswap.org di awal build, ambil Universal Router + Permit2 Sepolia, cocok-silang dengan router 2.1.2 terverifikasi 1 Des (`0x7E4f…43f3`); hasil cocok-silang mengisi allowlist kontrak §9.1.3. Simpan snapshot/kutipan Sepolia di repo dengan catatan sumber agar asal alamat bisa diaudit juri.
4. **Permit2 tetap ON:** jangan mengatur `x-permit2-enabled` untuk menonaktifkan Permit2 (header itu disebut slide sebagai opsi; default Permit2 adalah pola resmi dan tanda tangannya bagian rantai bukti + framing plafon §9.2).
5. **README seksi audit + framing primitif:** seksi "Uniswap integration — where to audit" (file `agent/src/uniswap.ts`, endpoint yang benar-benar dipakai, tx hash demo); framing submisi sebagai primitif langganan/cicilan agentic-finance dengan guardrail keamanan sebagai fitur utama, bukan bot trading generik. Checklist submit §7 ditambah butir seksi audit ini.
6. **Uniswap skills = tooling builder saja:** pasang/cek skills Uniswap untuk sesi build Maya; runtime SetPay tetap rule-based tanpa LLM (§2.1). Pengalaman skills hanya masuk FEEDBACK.md bila benar-benar dipakai.

### 11.3 Yang TIDAK diambil dari workshop Uniswap

- Tidak membangun v4 hook (v4-template/allowlist/hooklist dicatat sebagai pengetahuan stack; hook tidak menambah klaim hadiah API dan mengancam jadwal 3 hari). Satu kalimat future work boleh menyebut hook penegak cap cicilan di level pool — sebagai arah, bukan fitur event ini.
- Tidak memakai CCA (peluncuran token, bukan cicilan) dan tidak menjadi quoter/filler UniswapX.
- Tidak mengeksekusi order UniswapX di testnet dan tidak mengklaimnya; keterbatasan testnet dinyatakan jujur di README (§8.1 tetap berlaku: ukuran instalment kecil, harga pool testnet bukan harga nyata).

---

## 12. Catatan persiapan workshop Bloxchain (dicek 4 Des 2026 — workshop BELUM disiarkan)

Rekap + bahan: `BLOXCHAIN-WORKSHOP.md`. **Workshop "Don't Hand Agents the Master Key - Governed Accounts with Bloxchain" (Jacob Hanouna) terjadwal Sabtu 5 Des 2026 00:00 WITA** (Jumat 4 Des 11:00 AM EST) — saat dicek 4 Des 03:24–03:36 WITA halaman YouTube menampilkan "Live in 20 hours", belum ada VOD/transkrip. URL yang benar: https://www.youtube.com/watch?v=uUO3A9eZW9Y (ID di jadwal tugas semula salah satu karakter: `uU03A9eZW9Y` dengan angka "0" menampilkan "This video isn't available anymore"; yang benar `uUO3A9eZW9Y` dengan huruf "O"). Butir di bawah ini berasal dari **dokumen resmi Bloxchain** (whitepaper "State Abstraction for Secure On-Chain Operations" + halaman Protocol/Platform particlecs.com), BUKAN dari isi workshop — rekap susulan wajib dibuat setelah siaran 5 Des 00:00 WITA dan §12 ini diperbarui hanya dengan fakta workshop yang nyata. Tidak ada keputusan terkunci §1–§11 yang berubah.

### 12.1 Penambahan build (pola governed accounts, tanpa refactor inti)

1. **Framing peran di README:** subscriber = owner (memegang master key: buat/batalkan plan, tetapkan cap — satu-satunya pengubah kebijakan); parser = requester (niat terstruktur, tanpa kunci); modul settlement = approver/guardrail; wallet agen = broadcaster sempit (tanda tangan + broadcast hanya operasi lolos gerbang). Tanda tangan Permit2 = persetujuan plafon subscriber (meta-sign), broadcast agen = eksekusi (meta-execute) — dua aksi, dua otoritas. Jangan menyebut jalur instalment rutin "timelocked": instalment rutin eksekusi seketika di dalam plafon yang sudah disetujui.
2. **Cek guardrail dua kali:** allowlist payee/kontrak + cap (per instalment, per plan, harian §9.1) divalidasi saat niat/quote dibuat DAN lagi tepat sebelum broadcast. Perubahan di antaranya (plan dibatalkan, cap terpakai, target dikeluarkan) → REFUSED + log, bukan eksekusi berdasarkan cek lama. Test settlement ditambah kasus ini.
3. **Assert quote ↔ plan sebelum `/swap`:** tokenOut = USDC Sepolia terverifikasi, swapper = wallet agen, jumlah konsisten instalment, routing ∈ {CLASSIC, WRAP, UNWRAP} (§11.2.1), tujuan transfer = payee plan. Ketidakcocokan = penolakan eksplisit (menutup kelas bug "validasi A, eksekusi B").
4. **Siklus status + result hash per instalment:** log terstruktur per transisi `REQUESTED → GUARDRAIL_PASSED/REFUSED → EXECUTING → COMPLETED/FAILED` (+ `PENDING_REVIEW` butir 5), dedup (planId, tick) §2.3 sebagai penjaga idempotensi; cetak keccak256 atas JSON record instalment sebagai result hash (bukti audit; cermin ke HCS bila kaki Hedera §10.2.2 jalan).
5. **Gerbang review perubahan sensitif:** plan baru dengan payee belum pernah dipakai / di atas ambang konfigurasi masuk `PENDING_REVIEW` dan hanya aktif setelah konfirmasi eksplisit subscriber (`confirm-plan`); tanpa konfirmasi watcher tidak mengeksekusi, pembatalan selama jendela = plan tidak pernah aktif. Instalment rutin TIDAK ditunda. Bila hanya konfirmasi satu langkah yang terimplementasi, README menyebutnya "explicit confirmation gate", bukan timelock. Demo menampilkan tiga hasil: EXECUTED (instalment sukses), REFUSED (penolakan live §9.1.5), PENDING-REVIEW → dikonfirmasi/dibatalkan.
6. **Daftar kemampuan wallet agen tertutup:** test/cek konfigurasi menegaskan wallet agen tidak bisa membuat/mengubah plan, mengubah cap/allowlist, atau menarik dana di luar settlement instalment; cancel plan + kill switch (§2.5) tetap berfungsi walau target dikeluarkan dari allowlist.

### 12.2 Yang TIDAK diambil

- Tidak mengintegrasikan kontrak/SDK Bloxchain ke build event ini (dependensi + permukaan audit baru; audit Nethermind NM_0828 tidak mencakup BasicAccount/integrator — pola diadopsi, kode tidak). Tidak membangun smart account ERC-4337 baru. Future work README (satu paragraf): wallet agen sebagai governed account on-chain (owner/broadcaster/recovery + timelock perubahan kebijakan), deployment testnet resmi diverifikasi dulu di docs.bloxchain.app.
- Rekap susulan setelah 5 Des 00:00 WITA: ambil transkrip VOD, perbarui `BLOXCHAIN-WORKSHOP.md` §5 dan §12 ini dengan fakta workshop; sampai itu terjadi, tidak ada klaim "menurut workshop Bloxchain" yang boleh masuk README/submisi.

---

## 13. Catatan kick-off Opening Ceremonies 4 Des 2026 (Kartik Talwar)

Rekap lengkap: `KICKOFF-RECAP.md` (rekaman https://www.youtube.com/watch?v=Yyd6BGh3c-E, 22:15; takarir belum tersedia, ekstraksi dari pemutaran langsung + Beginner's Workshop; ethglobal.com publik terblokir Cloudflare pada run ini — verifikasi prizes/pemilih dari dashboard saat submission dibuka). Keputusan terkunci §1–§12 tidak berubah kecuali butir video di bawah.

### 13.1 Terkonfirmasi (tanpa perubahan rencana)
- Deadline submit Min 6 Des 12:00 EST = **Sen 7 Des 01:00 WITA**; hacking mulai 3 Des 12:00 EST = 4 Des 01:00 WITA (build kita tepat). Maks 3 hadiah mitra. Stake hangus bila tidak submit. Repo publik + commit bertahap. AI boleh dengan atribusi bagian AI vs manusia; plan files di repo dianjurkan (tambahkan ke repo sebelum push terakhir).
- Hadiah: Hedera $15.000, Uniswap $5.000, ENS $5.000 (kick-off tidak menyatakan pembagian per tempat — angka dashboard 3 Des di SUBMIT-CHECKLIST tetap pegangan sampai verifikasi dashboard). FEEDBACK.md tidak disebut di talk Uniswap tetapi tetap dianggap wajib.
- Finalis: 10 tim (hingga 7 From Scratch + 3 Continuity); putaran 2 Zoom live Sen 7 Des 12:00–14:00 EST = **Sel 8 Des 01:00–03:00 WITA**, wajib hadir bila lolos; finalis wajib situs live yang bisa dipakai siapa pun. Penutupan Kam 10 Des EST / Jum 11 Des WITA (jam belum diumumkan).

### 13.2 Perubahan yang wajib masuk rencana
1. **Video demo: audio/voiceover manusia WAJIB** (2–4 menit, ≥720p, tanpa audio sintetis, tidak dipercepat, **upload langsung ke dashboard** — bukan link YouTube). Rencana video senyap §1/§5 DIGANTI: Maya siapkan naskah ±250–350 kata + video layar; Mas merekam suara sendiri 6 Des (satu sesi dengan review §D checklist); gabung via ffmpeg. Tanpa rekaman suara Mas: tetap submit senyap (stake aman, risiko hadiah) — TTS tetap dilarang.
2. **Submission dibuka 24–48 jam sebelum deadline** (±5 Des 01:00 – 6 Des 01:00 WITA) dan bisa diedit sampai deadline: isi + submit begitu terbuka; saat itu verifikasi pemilih hadiah mitra (ENS/Bloxchain/Tachi), status RSVP "confirmed", dan halaman prizes dari sesi dashboard.
3. **Formulir:** deskripsi singkat 20–100 karakter; **logo + cover image dua-duanya wajib** (cover siapkan 5 Des).
4. **Bloxchain (mitra kelima, hingga $2.000 kick-off; cermin Medalist $1.750):** hadiahnya menuntut build dengan `@bloxchain/contracts`+`@bloxchain/sdk` + deploy governed Account + video aksi diizinkan&ditolak + feedback form. Itu berarti membalik keputusan §12.2 (pola saja, tanpa integrasi). Klaim Bloxchain HANYA dipertimbangkan bila ENS tidak bisa dipilih DAN spike Hedera gagal DAN waktu tersisa setelah inti+video selesai; selain itu tetap pola governed-accounts saja tanpa klaim hadiah. Talk-nya Sab 5 Des 00:00 WITA (rekap susulan §12).
5. **Talk ENSv2** Jum 4 Des 23:00 WITA — syarat rinci hadiah ENS menyusul dari rekapnya; bukti ENSv2 kita sudah live (BUILD-LOG 4 Des).
6. **Sesi feedback** Sab 5 Des 02:00–04:00 WITA (Zoom, opsional) — pertanyaan cadangan di BUILD-LOG tetap berlaku.

---

## 14. Catatan workshop ENS 4 Des 2026 (Kevin Krone + Prem Makeig — mitra kedua)

Rekap lengkap: `ENS-WORKSHOP.md` (rekaman https://youtube.com/live/r5LvGGjNU3w, 30:50; caption YouTube belum tersedia pada dua kali cek 5 Des 00:33 + ~00:47 WITA — rekap dari transkrip lokal whisper tiny+small + slide frame + verifikasi docs.ens.domains + cek on-chain Sepolia). Butir di bawah ini MENAMBAH lapisan identitas agen ENSv2 di atas bukti ENS yang sudah live (BUILD-LOG 4–5 Des: `setpaydemo.eth` terdaftar, resolver per-akun `0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32`, resolusi + re-resolve saat settlement); tidak ada keputusan terkunci §1–§13 yang berubah (Uniswap hadiah utama, ENS mitra kedua, Sepolia, jadwal, voiceover manusia, submit sebelum 7 Des 01:00 WITA tetap). Baris ENS §8.1 sudah digantikan set alamat resmi di §14.1. Butir §13.2.5 ("syarat rinci hadiah ENS menyusul dari rekapnya") terpenuhi oleh seksi ini.

### 14.1 Fakta resmi yang menggantikan tebakan §8.1

- **Set kontrak Sepolia ENSv2 (docs Deployments, cocok dengan yang dipakai build):** ETHRegistrar `0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3` (commit-reveal, `MIN_COMMITMENT_AGE` 60 dtk terverifikasi), ETHRegistry `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4`, MockUSDC `0x240b0316df57887dbbe58b586508b19e633a14aa` (mint terbuka; Circle USDC + MockDAI juga diterima docs), UniversalResolverV2 `0x24e1d8e068620b647ca097f961a61055f4f42d72`, VerifiableFactory `0xda70306c98e97ece36f997a21368e53298572991`, UserRegistryImpl `0x0822d199699f0a9d378617817a1439663234a126`. Proxy UR kanonis `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` (sama mainnet/Sepolia, bawaan library) terverifikasi me-resolve `setpaydemo.eth → 0x278808062B12017Ed6418AD1D608Ff842031120b` (blok 12270636), sama hasilnya dengan URV2 langsung dan ManagedUniversalResolverProxy `0x6d80F2172CFdEc5730fE683860C33d26fC42e6F1`.
- **Resolver:** pola resmi = Permissioned Resolver per akun via `VerifiableFactory.deployProxy(impl, salt, initialize)` (slide workshop) — persis yang sudah dibangun. Impl docs `0x115eb53f0c60696633855f90b138178fb40b2b2c` revert di deployProxy (temuan live 4 Des); impl contracts-v2 `0x7e4b2d59938930168024201752ee5503df402303` yang dipakai tetap. PublicResolverV2 `0xdc4a563d00f5c3012b699794eb9e13a561be386f` tidak melayani nama ENSv2 baru. Tulis record selalu pada resolver aktual nama (lookup segar, jangan cache); simulasi → tulis (multicall) → baca kembali via UR.
- **Registry/subnama:** getter hierarki memakai label (`getSubregistry(label)`, `getResolver(label)`); `register(label, owner, registry, resolver, roleBitmap, expiry)`; UserRegistry `initialize(Grant[])`; tautan dua arah `setParent(parentRegistry, label)`. Token ID mutable (grant/revoke peran → ID baru): `findTokenId(label)` saat transaksi, jangan cache ID.
- **EAC resolver:** `ROLE_SET_ADDRESS 1<<0`, `ROLE_SET_TEXT 1<<4`, `ROLE_SET_CONTENTHASH 1<<8`, `ROLE_SET_ABI 1<<12`; admin = peran `<<128`; cakupan argumen via `grantSetterRoles(setterCalldata, account)`, root via `grantRootRoles`; `grantRoles()` revert `EACCannotGrantRoles`; tanpa peran revert `EACUnauthorizedAccountRoles`.
- **Hadiah ENS:** track "Best Integration of AI Agents with ENSv2", $5.000 (2.000/1.500/1.000/500; Kevin menyebut track + angka di workshop 15:28). Kriteria tersirat: fitur ENSv2 sentral (namespace/subnama, Permissioned Resolver, delegasi EAC, aliasing, record identitas ENSIP-25/26/28), ENS melakukan kerja nyata untuk agen (resolusi, metadata, discovery, pembatasan aksi), demo fungsional tanpa hard-coded values. Pemilih dashboard 3 Des belum menampilkan ENS — periksa lagi saat submission dibuka; pilih ENS sebagai mitra kedua hanya bila bisa dipilih (bukti live ada), selain itu ENS tetap nilai produk tanpa klaim track.
- **Nama kita:** `setpaydemo.eth` pemilik `0xDa73D520b61D41629ae133F4cf0C1d563eD85123`, expiry 3 Mar 2027 17:09 UTC — tidak perlu renewal untuk judging/demo. Saat ini nama belum punya text/data record apa pun (dicek 5 Des) dan belum ada primary name — celah yang ditutup §14.2.

### 14.2 Penambahan build (wajib masuk kode/test/README — urut prioritas)

1. **Resolusi via proxy kanonis:** jalur utama `resolvePayeeName` = proxy `0xeEeE…EeEe`; URV2 langsung `0x24e1…2d72` fallback eksplisit. Label `via` dari resolver yang dikembalikan UR (resolver `0x322b7581ca210a69c6d0e0d7c88a7688d2789cb0` = ENSV1Resolver mirror → `legacy-mirror`, selain itu `ensv2`); alamat resolver masuk evidence settlement. Live test kesiapan: `ur.integration-tests.eth → 0x2222222222222222222222222222222222222222`.
2. **Parser subnama + nama DNS (perbaiki bug):** regex payee `parser.ts:112` saat ini hanya `.eth` satu label — `agent.setpaydemo.eth` terpotong, nama DNS ditolak. Terima nama multi-label berlabel titik (label terakhir alfabetis ≥2; desimal jumlah tidak tertangkap), normalisasi ENSIP-15; kandidat ganda tetap penolakan eksplisit. Test: payee subnama lolos utuh; payee `budi.xyz` lolos parse lalu EnsRejection saat resolve; "5.5 USDC" bukan nama.
3. **Namespace agen:** deploy UserRegistry proxy (impl `0x0822…a126`, grant root ke wallet agen) → `setSubregistry` untuk `setpaydemo` → `setParent(ETHRegistry, "setpaydemo")` → `register("agent", walletAgen, address(0), 0xf74e…8E32, REGISTRATION_ROLE_BITMAP, expiry ≤ 2027-03-03)`. Verifikasi: `getSubregistry("setpaydemo")` benar; UR me-resolve `agent.setpaydemo.eth → 0xDa73…5123`. Coba `pay.setpaydemo.eth` alias bundle record yang sama; bila API bundle tidak terverifikasi simulasi, addr record sama + label jujur "salinan record". **Timebox 45 menit:** bila subregistry terblokir, record identitas ditulis langsung pada `setpaydemo.eth` (tetap sah ENSIP-26), subnama jadi future work.
4. **Record identitas ENSIP-26/18/12** pada nama agen, satu multicall + baca kembali tiap record: `alias`="SetPay Agent"; `description` satu kalimat; `agent-context` (tugas agen, chain/token, format perintah CLI, batas guardrail, rujukan ERC-8004); `agent-endpoint[web]`=URL demo ter-hosting. **Dilarang** `agent-endpoint[mcp]` palsu (agen CLI tanpa server MCP).
5. **ENSIP-31 payment-preference** pada `setpaydemo.eth` (data record): `0x0001000003aa36a71494a9d9ac8a22534e3faca9f4e7f2e2cf85d5e4c8` (USDC Sepolia) + `0x0001000003aa36a700` (native ETH Sepolia). Konfirmasi plan membaca preferensi payee dan menampilkannya; token plan di luar daftar → peringatan eksplisit di konfirmasi, keputusan tetap subscriber. Test parse ERC-7930 + urutan preferensi + record kosong.
6. **ERC-8004 + ENSIP-25:** IdentityRegistry Sepolia `0x8004a818bfb912233c491871b3d84c89a494bd9e` (terverifikasi live: "AgentIdentity", tokenURI(10127)="liquidity.turnstile.eth"). `register(agentURI)` dengan agentURI = data URI base64 registration file ERC-8004 (services: ENS endpoint `agent.setpaydemo.eth` + web endpoint demo; x402Support false) → agentId dari event `Registered` → `setAgentURI` versi lengkap dengan `registrations[{agentId, agentRegistry:"eip155:11155111:0x8004a818bfb912233c491871b3d84c89a494bd9e"}]`. Pasang `agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][<agentId>]="1"`. CLI `ens-agent-verify` memeriksa dua arah (registration file service ENS == nama agen DAN record ENSIP-25 non-kosong) → VERIFIED/CLAIMED-ONLY.
7. **Bukti EAC sempit:** hot key operasional kedua (file chmod 600, dust Sepolia ETH dari wallet agen). `grantSetterRoles` memberi `ROLE_SET_TEXT` hanya untuk key `setpay:status` pada nama agen (simulasi grant/tulis/tolak dulu; ABI dari impl contracts-v2 yang dipakai). Bukti: tx nyata hot key menulis `setpay:status`; simulasi `setAddr` hot key ditolak `EACUnauthorizedAccountRoles` (log terstruktur; tx revert nyata hanya bila gas cukup, labeli bedanya). Hot key tidak pernah memegang peran addr/admin.
8. **ENSIP-28:** data record `accounts[11155111]`=`abi.encode(0xDa73…5123)` + bukti `accounts[11155111][0xda73d520b61d41629ae133f4cf0c1d563ed85123]`=`abi.encode(expiresAt, sig)` EIP-712 Consent (domain separator Sepolia `0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6`; expiresAt = +180 hari), ditandatangani wallet agen; verifikasi ecrecover di CLI. README: akun ENSIP-28 bukan alamat pembayaran.
9. **Primary name (opsional, terakhir):** `agent.setpaydemo.eth` untuk `0xDa73…5123` via alur reverse ENSv2 docs (adapter `0x36f97328e843e37520cbf530e9402791c2754066`/`0x56bce5e727faa9d237341bb5b9e8a03d5919779d`, verifikasi fungsi sebelum tx); bukti `getEnsName` mengembalikan nama agen. Gagal → future work, tidak mengancam submit.
10. **Audit token-ID/resolver:** tidak ada token ID atau resolver hasil cache yang dipakai menulis; semua via `findTokenId` + lookup segar saat tx (assert + test).
11. **README/video/demo:** seksi audit ENS (nama, registry/resolver/subregistry, tx registrasi, tabel record→standar, bukti re-resolve + penolakan perubahan resolusi, bukti EAC diizinkan/ditolak, agentId + keluaran verify, ENSIP-31); video adegan resolusi ditambah beat `ens-resolve agent.setpaydemo.eth` (context/endpoint + VERIFIED) + satu baris voiceover disesuaikan; demo page menautkan explorer ENS Sepolia kedua nama.
12. **Gas + urutan aman:** saldo agen ±0,00059 Sepolia ETH. Urutan: (1)(2) tanpa tx → (4)(5) multicall batch → (6) → (3) → (7) → (8) → (9). Estimasi gas sebelum broadcast; gagal simulasi = tidak broadcast; kegagalan satu lapisan tidak membatalkan lapisan live sebelumnya. Kurang gas: faucet ke wallet agen; cadangan opsional Mas kirim 0,01 Sepolia ETH (bukan blocker submit).
13. **Test:** unit injected-client (encoding ERC-7930 registry+token, parse payment-preference, kunci ENSIP-25, digest ENSIP-28, label via, parser subnama/DNS) + skrip live `ens-verify-live` (resolusi proxy+URV2, baca kembali semua record, loop 8004, peran EAC + simulasi tolak, primary name bila ada). Klaim README hanya yang lolos skrip live.

### 14.3 Yang TIDAK diambil dari workshop ENS

- Tidak registrasi 721T/ERC-8048 kedua (ERC-8004 + ENSIP-25 menutup loop; 721T untuk koleksi agen NFT).
- Tidak membangun server MCP demi `agent-endpoint[mcp]`; endpoint web jujur saja.
- Tidak registrasi nama mainnet (biaya ETH Mas; hadiah menilai ENSv2 Sepolia).
- Tidak mengklaim EAC sebagai pembatas belanja agen — workshop memisahkannya; guardrail belanja tetap §9.1.
- Tidak mengklaim registrasi nama DNS sebagai fitur ENSv2 (belum v2-native; resolusi nama DNS tetap didukung parser butir 2).
