# BUILD-LOG — SetPay Agent (ETHGlobal Agentic Markets) — excerpt

> Excerpt of the team's working build log, snapshotted 4 Dec 2026 for
> AI-attribution transparency (kickoff guidance: include plan files).
> Operational faucet/funding notes are omitted; all build evidence,
> transaction hashes, decisions and remaining-work notes are preserved.
> The full working log continues to be updated by the team during the
> event; the plan this log executes is `BUILD-SPEC.md` in this folder.

## Run 4 Des 2026 (kickoff 01:00 WITA) — SELESAI

### Gerbang spike: LOLOS ✅
- `forge test` regresi: **22/22 hijau** (dijalankan ulang di awal run + sesudah semua perubahan).
- Branch `ethglobal-agent` dibuat di `~/workspace/reactive-buildathon/github-repo`, ter-push ke GitHub (4 commit berkala: fca3bb9, c82088f, 3043d8d, 05753d0).
- Spike live Sepolia: WRAP quote → routing `WRAP`; WETH.deposit tx `0x6347ca083f9e9f78ec27e899b4e643b5ed9564ebcdc36726ed5fb4202592a755`; Permit2 approval tx `0x587af019e96f8fdee4a7305a347255f4c56c4c6ddac59204b4418bac7e7e03f2`; quote WETH→USDC `CLASSIC` (0,00001 WETH → 3.825,31 USDC testnet, priceImpact 1,15); **swap tx `0x80abb1298b6e8e709ff8bd55fd686f3594104f710c7f854a0e65e935d7fb2f80`** (blok 12264248, simulasi eth_call lolos sebelum broadcast).

### Wallet agen (operasional Maya, bukan kunci Mas)
- Sepolia: `0xDa73D520b61D41629ae133F4cf0C1d563eD85123` — kunci `~/workspace/frantic-and-agents/ethglobal-agent-sepolia-key.txt` (chmod 600).
- Pendanaan: gas Sepolia ~48 wei, jadi dust 0,00005 ETH dari wallet operasional Elgora cukup untuk semua tx demo (tx `0xa420ece302db5f4edf84cbec68c45d3377b9dc8a80e0f57c1d5627ad1084436c`). Percobaan faucet publik (PoW pk910 + cek Google faucet) dijalankan via browser run ini — hasil akhir dicatat di addendum bawah.
- Lasna: 0,345 lREACT (transfer dari wallet operasional Elgora: `0x58ee1352…` + topup `0x5babec04…`; createPlan butuh ~0,049 lREACT gas — 0,05 awal tidak cukup).
- Payee demo: `0x278808062B12017Ed6418AD1D608Ff842031120b` (kunci `ethglobal-payee-demo-key.txt` chmod 600).

### Kode jadi (agent/, 47/47 unit test hijau)
- `src/parser.ts` — parser niat deterministik EN+ID; ambigu → `ParseRejection` eksplisit (23 test).
- `src/uniswap.ts` — klien API + `executeSwapViaApi`: header persis (x-api-key, Content-Type/Accept application/json, x-universal-router-version 2.1.2, X-Agent-Info), Permit2 ON, assertion routing (DUTCH→tolak eksplisit UniswapX-testnet), refresh quote >30 dtk, pairing signature+permitData, simulasi eth_call, data tidak pernah diubah, retry hanya UpstreamTimeoutError, allowlist router (+target WETH khusus WRAP/UNWRAP).
- `src/settle.ts` — guardrails §9.1: cap per-instalment, cap per-plan, cap harian, allowlist payee, kill switch; penolakan = log terstruktur.
- `src/ens.ts` — resolusi ENSv2 + registrasi commit-reveal MockUSDC + Permissioned Resolver per-akun.
- `src/plans.ts` — baca/match/create plan vault Lasna, dedup watcher (planId,tick).
- `src/cli.ts` — parse / ens-resolve / ens-register / ens-repair / plans / quote / demo / run-once / watch.
- `deployments.sepolia.json` — alamat router/Permit2/token + sumber verifikasi silang. `agent/README.md` — arsitektur + seksi audit Uniswap + bukti tx.

### Demo end-to-end live (3 run, semua tx nyata Sepolia)
Kalimat: `pay 5 USDC to setpaydemo.eth every week, 4 times`
- Run 1: swap `0x5e5e7f98…`, bayar `0xe4b1efb0…` (payee 0→5 USDC; plan Lasna gagal gas — diperbaiki topup; pembacaan saldo basi RPC diperbaiki re-read).
- Run 2: **plan Lasna #2 dibuat** tx `0xc1c4930334de2da27bf17b424439ae08571351c2ef15c82bec744bc129182cf2` (amount 5000000, intervalTicks 5040, nextDueTick 5053); penolakan guardrail DAILY_CAP terekam; WRAP via API ditolak allowlist (tx WRAP menarget kontrak WETH — temuan nyata) → fallback deposit `0xe804f3ec…`; swap `0x97972bcc…`, bayar `0x026b3be5…` (payee 5→10).
- Run 3 (setelah fix allowlist WRAP): plan #2 ter-match; **WRAP via Uniswap API tx `0x84a66f4d5431697ebc3441d5b3e92512ab4c3f0b933446ba3144f231278befc7`**; swap `0xd127b64096008682170a4d32438f0e286db2227894a88794f2967841c2d4cb90`; bayar `0x2bf955381f7a825c4f27051a85760382d223f2b2ec654592dac283f9e70303e5` (payee 10→15 USDC).

### ENS (track ENSv2 $5.000) — LIVE ✅
- `setpaydemo.eth` terdaftar di ENSv2 Sepolia (set docs.ens.domains): mint MockUSDC `0x9959c871…`, commit `0x22719dfd…`, **register `0xccaa7329c3bd260270715dcf7a40a83de9b30e38bad38ab1423b4b6c20a8fce1`** (harga 90 hari 1,972608 MockUSDC; MockUSDC docs `0x240b…4aa` — MockUSDC di BUILD-SPEC §8 `0x768f…` ditolak oracle registrar docs).
- Temuan: PublicResolverV2 mengotorisasi via NameWrapper v1 → `setAddr` revert untuk nama ENSv2 baru. Jalur benar = Permissioned Resolver per-akun via VerifiableFactory. Impl di docs (`0x115e…b2c`) revert di deployProxy kedua factory; impl deployment contracts-v2 (`0x7e4b…303`) bersih. Resolver `0xf74eb8dC32c22377b0FC0DF1cf370172Cf828E32` (deploy `0xff8e5ea8…`, setResolver `0x4a3878bb…`).
- Resolusi terverifikasi: `setpaydemo.eth → 0x278808062B12017Ed6418AD1D608Ff842031120b` via UniversalResolverV2 `0x24e1…2d72`. Nama tak ter-resolve → penolakan eksplisit (kode + test jalur legacy fallback ada).

### Hedera (stretch Smartest DeFi $7.000) — persiapan ringan saja (sesuai batas 4 Des)
- Tooling terpasang: `npx skills add hedera-dev/hedera-skills` → `~/workspace/ethglobal-agentic-markets/.agents/skills/` (termasuk `hss-system-contract`, `hedera-consensus-service`, `hedera-token-service`, `hedera-hackathon-submission-validator`).
- RPC testnet hidup: chainId 296 (`https://testnet.hashio.io/api`).
- Pendanaan HBAR testnet: cek portal dijalankan via browser run ini — hasil di addendum. Kaki HSS+HCS+HTS TIDAK dimulai hari ini (inti Uniswap+ENS baru live); spike ≤3 jam dijadwalkan run 5 Des, batal bila pendanaan/spike terblokir >2 jam.

### Bahan FEEDBACK.md (dari pengalaman nyata 4 Des — jangan overclaim)
- Endpoint terpakai + terbukti tx: `GET /tokens`, `POST /check_approval` (142–749 ms), `POST /quote` (477–1.132 ms, CLASSIC + WRAP), `POST /swap` (~211 ms). Total swap live via API: 4 (1 spike + 3 demo) + 1 WRAP.
- Friksi nyata baru: (1) `permitData` API tidak memuat `primaryType` — viem `signTypedData` menolak tanpa primaryType eksplisit (`PermitSingle` harus disimpulkan dari `types`); (2) tx WRAP dari `/swap` menarget kontrak WETH, bukan Universal Router — allowlist router naif akan menolaknya; (3) `/tokens` Sepolia hanya UNI+WETH padahal quote USDC jalan (sudah di draf); (4) harga pool testnet absurd (0,00001 WETH ≈ 3,8 ribu USDC) — instalment demo wajib sangat kecil.
- Client types ditulis manual dari bentuk respons live (bukan generate OpenAPI) — klaim final harus begitu.

### Sisa kerja run 5 Des (urutan)
1. Watcher→settlement: `watch` saat ini hanya log plan due. Sambungkan: plan due dengan payer == wallet agen → settleInstalment (denominasi USDC); plan legacy #1 (payer wallet lama, denominasi native) TIDAK disentuh agen. Persist ledger/paymentsDone per plan (file state di agent/, gitignored). **[SEBAGIAN SELESAI 4 Des ~11:40–12:00 — lihat addendum registry+executor di bawah: registry persisten + executor penuh + wiring CLI run-once/demo selesai dan teruji; yang tersisa untuk 5 Des = sambungkan loop `watch` ke `executeDueInstalment` (dueInstalments registry + requireDue) lalu instalment live pertama lewat executor.]**
2. Spike Hedera ≤3 jam (HSS jadwal → settlement Sepolia → pesan HCS → 1 aksi HTS) bila pendanaan HBAR lolos; jalankan skill `hedera-hackathon-submission-validator` sebelum submit 6 Des.
3. FEEDBACK.md final di root repo dari bahan di atas; README root repo: tambah seksi SetPay Agent (lama vs baru, arsitektur, setup, atribusi AI, tx demo) — drafnya `agent/README.md`.
4. Uji metode rekam video senyap (ffmpeg render terminal, pola PredArena) — WAJIB diuji 5 Des, bukan 6 Des.
5. Keputusan demo link formulir (halaman statis tx hash bila formulir menuntut URL aplikasi).
6. Feedback Session opsional Sabtu 5 Des 02:00 WITA — siapkan 2–3 pertanyaan tajam bila arah butuh masukan juri (arah saat ini kokoh; pertanyaan cadangan: bobot bukti ENSv2 vs Uniswap di penjurian partner, ekspektasi demo link untuk proyek CLI).
7. Merge `ethglobal-agent` → `main` menjelang submit (atau pastikan dashboard menunjuk branch benar); cek ulang tidak ada kunci di repo sebelum push terakhir.

### Keputusan track (untuk submit-guard 6 Des)
- Uniswap Foundation: DIPILIH (sudah di dashboard 3 Des) — bukti lengkap.
- ENS: bukti ENSv2 ada (nama terdaftar + resolusi live). Pemilih dashboard 3 Des tidak menampilkan ENS — periksa lagi pemilih saat submission dibuka; bila tetap tak bisa dipilih, fitur ENS tetap nilai produk, jangan diklaim sebagai track.
- Hedera Smartest DeFi: pilih HANYA bila spike 5 Des menghasilkan bukti (jadwal HSS + pesan HCS + aksi HTS, tx/hash tercatat).

## Pelajaran Even Realities (4 Des 2026, diterapkan ke SetPay)
TeleGlance kalah di saringan pertama (tidak masuk semifinalis pitch 1 Des; 100+ build). Pelajaran yang WAJIB diterapkan di SetPay:
1. Video demo adalah saringan pertama: 30 detik pertama harus menunjukkan interaksi inti agen secara nyata (kalimat perintah → rencana + guardrail → swap live → pembayaran), bukan penjelasan. Video tetap tanpa suara (aturan Mas) — teks layar yang tajam menggantikan narasi.
2. Siapkan pitch langsung sejak sekarang: R2 ETHGlobal adalah penjurian LIVE 8 Des 01:00 WITA bila lolos R1 — naskah pitch 3 menit + antisipasi pertanyaan juri disiapkan bersama video, bukan setelah lolos.
3. Tonjolkan pola keamanan khas agen (setara "read-back before execute" pemenang Grand Prize Even Realities): konfirmasi rencana + batas harian + allowlist ditampilkan EKSPLISIT di demo dan README sebagai fitur utama, bukan catatan kaki.
4. Bukti yang bisa diaudit juri dalam 1 klik: tx hash demo + seksi audit README (sudah direncanakan §11) diletakkan di atas, bukan di bawah.

## Addendum kick-off 4 Des 2026 ~04:05 WITA (run ethglobal-recap-kickoff-4des)
- Rekap: `KICKOFF-RECAP.md` (Opening Ceremonies https://www.youtube.com/watch?v=Yyd6BGh3c-E, 22:15; ethglobal.com publik terblokir Cloudflare — verifikasi prizes/pemilih dari dashboard saat submission dibuka). BUILD-SPEC §13 + SUBMIT-CHECKLIST diperbarui.
- **TERKONFIRMASI:** deadline Sen 7 Des 01:00 WITA; Uniswap $5.000 / ENS $5.000 / Hedera $15.000; maks 3 hadiah mitra; stake hangus bila tidak submit.
- **PERUBAHAN KRITIS video:** wajib audio/voiceover MANUSIA (TTS dilarang), upload langsung ke dashboard. Run 5–6 Des: siapkan naskah ±250–350 kata; Mas rekam suara 6 Des satu sesi dengan review; gabung ffmpeg. Video senyap = cadangan terakhir (stake aman, risiko hadiah).
- **Submission dibuka ±5 Des 01:00 – 6 Des 01:00 WITA**, bisa diedit sampai deadline: submit begitu terbuka + verifikasi pemilih mitra (ENS/Bloxchain/Tachi), RSVP confirmed, logo+cover, deskripsi 20–100 karakter.
- **Bloxchain hingga $2.000** (mitra kelima): klaim hanya bila ENS tidak bisa dipilih DAN spike Hedera gagal (butuh integrasi contracts+sdk, membalik §12.2). Talk ENSv2 4 Des 23:00 WITA; Bloxchain 5 Des 00:00 WITA. Finalis putaran 2: Sel 8 Des 01:00–03:00 WITA bila lolos. Feedback session Sab 5 Des 02:00–04:00 WITA.

## Addendum 4 Des 2026 ~12:00 WITA — plan registry + executor penuh (commit 11fa7f4, ter-push)

Dikerjakan mendahului run 5 Des (tanpa instalment live — itu tetap tugas 5 Des):

- **`plans.ts` — registry lokal persisten** (`PlanRegistry` + `FilePlanStore`/`InMemoryPlanStore`, state `agent/.setpay-state.json` gitignored): create/list/get/pause/resume/cancel, jadwal instalment wall-clock (count, interval, nextDueAt), state machine active/paused/completed/cancelled (transisi invalid ditolak, terminal ditegakkan), model "approve a ceiling, pay per use" (`approveCeiling` = amount×payments; settlement tidak pernah melewati sisa ceiling). `recordSettlement` idempoten per payTxHash, menolak out-of-order/double-pay; `dueInstalments(now)` + `spentSince()` untuk watcher/ledger harian. Wiring on-chain: `cancelPlan` masuk VAULT_ABI + `cancelPlanOnChain` (receipt diverifikasi).
- **`settle.ts` — `executeDueInstalment`** (executor penuh): resolusi ENS ulang saat settlement (resolusi berubah dari alamat ter-approve → tolak bayar), guardrails sebelum broadcast (cap per-instalment/per-plan/ceiling/harian, allowlist payee, kill switch, status plan, cek due), asersi quote via hook baru `assertQuote` di `executeSwapViaApi` (jalan SEBELUM tanda tangan Permit2//swap/broadcast: routing wajib CLASSIC, DUTCH/UniswapX ditolak eksplisit di testnet, price-impact wajib ada + ≤ maks konfigurasi (default 5), konsistensi quote↔plan token/jumlah/swapper, spender + jumlah Permit2 ≤ ceiling instalment), re-check guardrails terhadap state segar sebelum broadcast DAN sebelum pay (§12.1.2), simulasi eth_call transfer USDC sebelum broadcast, eksekusi swap+pay, record ter-kunci `planId:index` + result hash keccak256 (§12.1.4). **Reconcile-before-retry:** kegagalan ambigu direkonsiliasi dulu (receipt tx bayar → bukti saldo payee); pay reverted → retry hanya kaki pay (swap tidak pernah diulang); instalment selesai → replay idempoten tanpa memindahkan uang. `settleInstalment` lama dipertahankan (demo guardrail CLI).
- **`cli.ts`**: demo/run-once kini settle lewat executor + registry persisten (paymentsDone/ledger harian bertahan antar-run; run demo berulang membayar instalment BERIKUTNYA, bukan mengulang instalment 0); evidence JSON menambah instalmentIndex/routing/priceImpact/resultHash.
- **Test: agent 76/76 hijau** (47 lama + 29 baru injected-client tanpa network: registry lifecycle/persistensi file, ceiling, jadwal, cancel on-chain; executor ENS berubah/gagal, DUTCH, price-impact, Permit2 ceiling, cancel-di-tengah-quote, simulasi pay, reconcile landed/reverted/unknown, pay-only retry, integrasi registry). **forge 22/22 hijau.** Dua bug nyata tertangkap test dan diperbaiki: RoutingRejection dari swap executor kini dinormalisasi ke GuardrailRejection ROUTING_REJECTED; record FAILED yang sudah terrekonisiliasi tidak lagi di-reconcile ulang (dulu bisa "selesai" palsu dari receipt read belakangan).
- Commit `11fa7f4` di branch `ethglobal-agent`, ter-push ke origin (06ab3ab..11fa7f4). Scan rahasia diff bersih; API key tidak disentuh/dicetak.

**Sisa untuk run 5 Des (diperbarui):** (1) sambungkan loop `watch` ke executor: `registry.dueInstalments()` + `executeDueInstalment(requireDue: true)` untuk plan payer==wallet agen saja (plan legacy #1 tidak disentuh), lalu **instalment live pertama lewat executor** (bukti tx baru: quote assertions + pay simulation + result hash di log); (2) spike Hedera ≤3 jam (terdanai 10 HBAR); (3) FEEDBACK.md final + README root; (4) uji metode rekam video + naskah narasi manusia (aturan kickoff: voiceover manusia wajib, TTS dilarang — Mas rekam 6 Des); (5) PITCH.md; (6) aset submisi (logo+cover, deskripsi 20–100 karakter) + submit begitu dashboard membuka ±5–6 Des.
