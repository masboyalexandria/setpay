# HEDERA-SPIKE — SetPay Agent stretch leg (Smartest DeFi Agent)

**Run:** 5 Des 2026 ~00:00–00:25 WITA (4 Des 16:00 UTC), timebox 3 jam — selesai jauh di bawah timebox.
**Spike code:** `hedera-spike/` (standalone, repo utama TIDAK disentuh).
**Pilihan implementasi:** ethers v6 over Hashio JSON-RPC untuk leg EVM/HSS (kontrak Solidity memanggil system contract `0x16b` langsung — jalur HIP-1215 asli, bukan schedule native SDK), `@hiero-ledger/sdk` untuk HCS + HTS. Alasan: HSS HIP-1215 hanya bisa diakses dari kontrak; SDK native untuk HCS/HTS adalah jalur tercepat dan sesuai skill resmi.
**Operator:** akun Hedera `0.0.11716800` (EVM `0xDa73D520b61D41629ae133F4cf0C1d563eD85123`), saldo awal 10 HBAR testnet.

---

## VERDICT: SELECT Hedera (Smartest DeFi Agent) — bersyarat satu langkah pendanaan

Dua dari tiga kaki **terbukti on-chain di testnet malam ini** (HSS + HCS). Kaki ketiga (HTS) terblokir **murni oleh jumlah HBAR testnet**, bukan oleh kode atau kelayakan teknis: fee TokenCreate $1,00 ≈ 20,7 HBAR pada kurs testnet saat ini, saldo tersisa 2,63 HBAR. Kode penyelesaiannya (`hedera-spike/leg3b-token.mjs`) sudah jadi dan tinggal dijalankan setelah top-up faucet.

**Syarat + checkpoint:** Mas klaim faucet portal (langkah 1 menit, §4) pada 5 Des; bila hanya 10 HBAR yang masuk, klaim lagi 6 Des pagi lalu jalankan `leg3b-token.mjs`. **Bila saldo < 22 HBAR pada 6 Des 12:00 WITA, verdict berbalik menjadi DO NOT SELECT** (submit Uniswap+ENS saja; stake tetap kembali). Dengan top-up masuk, ketiga kaki lengkap dan Hedera layak dipilih sebagai partner prize ketiga.

---

## 1. Leg HSS (Schedule Service, HIP-1215) — ✅ TERBUKTI

Kontrak `InstalmentTrigger` menjadwalkan panggilan `ping()` ke dirinya sendiri via `scheduleCall` di `0x16b`; HSS mengeksekusinya tepat pada detik terjadwal tanpa keeper off-chain. Ini peran load-bearing desain SetPay: jadwal jatuh tempo instalment dipegang on-chain oleh Hedera, agen bereaksi pada event `InstalmentDue` lalu menjalankan settlement Uniswap berguardrail di Sepolia.

| Bukti | Nilai |
|---|---|
| Kontrak | `0x301c3004a06DF8ACCE661cfb39CdE7B4aCA6D567` (Hedera `0.0.11730879`) |
| Deploy tx | [`0x24a49d02…94c8`](https://hashscan.io/testnet/transaction/0x24a49d0280a81452012f9027f08ebe6c69736a52159f0f95281def6eb3d994c8) |
| Fund kontrak 2 HBAR (payer scheduleCall = kontrak) | [`0xc12c2bf4…6bbe`](https://hashscan.io/testnet/transaction/0xc12c2bf4ab01e6bc84ac02cdde6dc03084fcd5feca112392437e100fd5ac6bbe) |
| Schedule-create tx | [`0x4b35d26e…5240`](https://hashscan.io/testnet/transaction/0x4b35d26e168ff59a42b4eb206e38e588cd8b2c830e8aef2f9253488f2dfe5240) |
| Schedule ID | [`0.0.11730884`](https://hashscan.io/testnet/schedule/0.0.11730884) (alamat `0x0000000000000000000000000000000000b2fFC4`) |
| Waktu terjadwal | expirySecond `1796399843` = 2026-12-04T15:57:23Z |
| Eksekusi | consensus `1796399843.015906409` — **tepat pada detik terjadwal**; tx terjadwal [`0.0.7314364-1796399690-274636931`](https://hashscan.io/testnet/transaction/0.0.7314364-1796399690-274636931), hasil `SUCCESS`, `scheduled=true`, payer = kontrak `0.0.11730879` |
| Efek on-chain | `dueCount` 0 → 1, `lastDueAt` = 1796399842 (block timestamp eksekusi); event `InstalmentDue` ter-emit |
| Biaya eksekusi | 0,119 HBAR dari saldo kontrak (sisa kontrak 1,881 HBAR) |

Catatan implementasi yang terverifikasi: `hasScheduleCapacity` dicek sebelum `scheduleCall`; response code int64 dicek eksplisit (== 22 SUCCESS) karena fungsi HSS tidak revert; `expirySecond` adalah waktu eksekusi sekaligus kedaluwarsa.

## 2. Leg HCS (Consensus Service) — ✅ TERBUKTI

Topik audit-trail keputusan agen dibuat dan satu record keputusan instalment nyata diterbitkan: plan Lasna #2 (5 USDC ke `setpaydemo.eth`), hasil guardrail PASS (cap per-instalment, cap harian, allowlist payee), quote Uniswap CLASSIC, dan hash tx nyata Sepolia dari demo run 3 (BUILD-LOG 4 Des) — WRAP `0x84a66f4d…`, swap `0xd127b640…`, bayar `0x2bf95538…` — plus referensi schedule HSS `0.0.11730884` yang memicunya. Pesan 721 byte (satu chunk).

| Bukti | Nilai |
|---|---|
| Topic ID | [`0.0.11730908`](https://hashscan.io/testnet/topic/0.0.11730908) (admin+submit key = operator) |
| Sequence | 1 |
| Submit tx | [`0.0.11716800@1796399794.541371948`](https://hashscan.io/testnet/transaction/0.0.11716800@1796399794.541371948) |
| Consensus timestamp | `1796399808.959599232` (terbaca ulang via mirror node) |
| Biaya leg | 0,635 HBAR (topic create + submit) |

## 3. Leg HTS (Token Service) — ⚠️ SEBAGIAN: akun payee jadi; token create menunggu HBAR

Yang sudah on-chain:
- Akun payee Hedera **`0.0.11730938`** dibuat (tx [`0.0.11716800@1796399939.307832386`](https://hashscan.io/testnet/transaction/0.0.11716800@1796399939.307832386)), saldo awal 0,5 HBAR, `maxAutomaticTokenAssociations=0` (asosiasi eksplisit akan didemokan).

Yang terblokir:
- `TokenCreateTransaction` (SPRC "SetPay Instalment Receipt") gagal dengan **`INSUFFICIENT_TX_FEE`** pada maxTransactionFee 5 HBAR. Sebabnya terkuantifikasi: fee TokenCreate = **$1,00** (jadwal fee resmi Hedera, identik testnet/mainnet — docs.hedera.com/networks/fees) dan kurs testnet saat spike `cent_equivalent 144614 / hbar_equivalent 30000` → 1 HBAR = $0,0482 → **TokenCreate ≈ 20,7 HBAR**. Saldo operator saat percobaan 4,16 HBAR; sesudah pembuatan akun payee **2,63 HBAR**.
- Sisa kebutuhan leg 3b: TokenCreate ≈20,7 + TokenAssociate $0,05 ≈1,04 + transfer ≈0,02 → **≈21,8 HBAR; kekurangan ≈19,2 HBAR**.
- Kode penyelesaian `hedera-spike/leg3b-token.mjs` sudah jadi (create → associate ditandatangani kunci payee → transfer 2.500 unit = 25,00 SPRC → verifikasi saldo mirror node), dengan guard saldo ≥22 HBAR. Tidak ada ketidakpastian teknis tersisa — alur SDK standar sesuai skill `hedera-token-service`, response code dicek eksplisit di setiap langkah.

Pelajaran biaya (untuk integrasi): deploy kontrak + fund 2 HBAR + schedule menelan 5,20 HBAR dari 10; 1,88 HBAR tertinggal di kontrak spike (tanpa fungsi withdraw — testnet, diterima; kontrak integrasi wajib punya withdraw/owner). Anggaran HBAR integrasi demo: token create sekali ≈21 HBAR (sekali saja, token dipakai ulang), per instalment: schedule ≈0,2 + pesan HCS ≈0,3 + transfer SPRC ≈0,02 HBAR.

## 4. Langkah membuka blokir (tangan Mas, ±1 menit per klaim)

```
https://portal.hedera.com/faucet
```
Masukkan alamat `0xDa73D520b61D41629ae133F4cf0C1d563eD85123` → RECEIVE. Tanpa akun: 10 HBAR/hari → klaim 5 Des + 6 Des pagi = 20 HBAR (total ≈22,6, cukup dengan margin tipis). Bila portal menawarkan 100 HBAR dengan akun portal, satu klaim itu lebih aman. Sesudah saldo ≥22 HBAR: `node hedera-spike/leg3b-token.mjs` (±1 menit), lalu perbarui dokumen ini + README dengan token ID.

## 5. HBAR terpakai

| Leg | HBAR |
|---|---|
| HSS (deploy 3,08 + fund kontrak 2,00 + schedule-create 0,12) | 5,199 |
| HCS (topic + message) | 0,635 |
| HTS percobaan gagal (fee tx gagal) | 0,002 |
| HTS akun payee (fee ≈1,04 + saldo awal 0,50) | 1,537 |
| **Total** | **7,373 dari 10 → sisa 2,627** (+1,881 di kontrak spike) |

## 6. Validator submisi Hedera (skill `hedera-hackathon-submission-validator`)

Dinilai terhadap keadaan sekarang (spike standalone; integrasi ke `agent/` belum dilakukan):

| Kriteria | Skor | Bobot | Temuan kunci |
|---|---|---|---|
| Innovation | 3/5 | 10% | Jadwal instalment dipegang HSS + audit HCS + settlement Uniswap lintas-chain — kombinasi baru; pola berkerabat template cross-chain-dca |
| Feasibility | 4/5 | 10% | Semua primitif terbukti live kecuali token create (pendanaan) |
| Execution | 3/5 | 20% | Spike 2/3 kaki tuntas; belum terintegrasi ke agent + test |
| Integration | 3/5 | 15% | HSS+HCS bermakna & load-bearing; HTS menyusul (→4/5) |
| Validation | 2/5 | 15% | Belum ada bukti uji pengguna eksternal (tes Mas 6 Des) |
| Success | 3/5 | 20% | Setiap plan → schedule + pesan HCS + transfer SPRC; dampak jaringan belum dikuantifikasi di README |
| Pitch | 3/5 | 10% | Seksi README Hedera + segmen video belum ditulis |

**Total tertimbang ≈ 20,7/35 (≈59%) sekarang; ≈24/35 (≈68%) sesudah integrasi + HTS + README.**

Action items (urutan dampak):
1. Top-up faucet + jalankan `leg3b-token.mjs` (Integration, Execution).
2. Integrasikan modul Hedera ke `agent/`: buat schedule HSS saat plan dibuat, publish record keputusan ke HCS per instalment (termasuk penolakan guardrail), transfer SPRC per settlement sukses; unit test dengan client ter-inject (Execution, Integration).
3. README: seksi Hedera menjelaskan cara agen memutuskan (syarat Smartest DeFi), pisahkan kerja lama vs kaki Hedera, tautan HashScan di atas, label testnet eksplisit (Pitch, Success — kuantifikasi: 1 plan = 1 schedule + N pesan HCS + N transfer).
4. Video: segmen keputusan→trigger HSS→settlement→pesan HCS; jadwalkan instalment demo +120 detik agar eksekusi terlihat live (Pitch).
5. Jalankan ulang validator sesudah integrasi sebelum submit 6 Des.

## 7. Yang terbukti vs belum

**Terbukti on-chain (testnet, bisa diklik juri):** scheduled contract call HIP-1215 dieksekusi HSS tepat waktu dengan kontrak sebagai payer; topik HCS + record keputusan agen ber-hash nyata; akun payee Hedera; struktur biaya nyata per operasi.
**Belum:** token SPRC + asosiasi + transfer (menunggu HBAR, kode siap); integrasi kaki Hedera ke runtime agen (jadwal→settlement otomatis end-to-end — spike membuktikan primitifnya, wiring-nya kerja 5–6 Des); klaim apa pun soal mainnet/revenue (tidak dikejar, sesuai §10.3 BUILD-SPEC).

*Data mentah: `hedera-spike/results.json`. Kontrak: `hedera-spike/InstalmentTrigger.sol`. Skrip: `leg1-hss.mjs`, `leg1-verify.mjs`, `leg2-hcs.mjs`, `leg3a-account.mjs`, `leg3b-token.mjs`.*

---

## Addendum integrasi 5 Des 2026 — modul Hedera masuk runtime agen

Action item 2 + 3 di §6 selesai. Modul `agent/src/hedera.ts` terintegrasi
(`SETPAY_HEDERA=1`): schedule HSS saat plan dibuat (`plan-create` +
`hedera-schedule`), audit HCS per keputusan instalment termasuk
penolakan guardrail (hook executor di `settle.ts`, diteruskan watcher),
transfer SPRC per settlement sukses (env-gated, lihat bawah). Semua
kegagalan Hedera terisolasi: dicatat di record settlement/plan
(`hedera.errors`), tidak pernah memblokir atau membatalkan settlement
Sepolia. Tes: agent **109/109 hijau** (86 lama + 23 Hedera baru,
injected-client tanpa network: isi pesan audit completed+refused,
isolasi kegagalan, jalur HTS not-configured, pembentukan request
schedule + preflight saldo); forge 22/22.

### Bukti live integrasi

- **HCS seq 2 (jalur kode terintegrasi, `hedera-audit 2 0`):** audit
  instalment watcher plan 2 #0 — WRAP `0x6daa4546…`, swap `0xb6ce24db…`
  (CLASSIC, priceImpact 1.92), pay `0x76870cf5…`, result hash
  `0x37c34392…`, payee 15→20 USDC. Submit tx
  [`0.0.11716800@1796404564.730113233`](https://hashscan.io/testnet/transaction/0.0.11716800@1796404564.730113233),
  consensus `1796404569.677113065`, isi terbaca ulang + terverifikasi
  cocok via mirror node. Biaya 0,0145 HBAR. Topik kini 2 pesan.
- **HSS schedule terintegrasi: TERBLOKIR SALDO (dicatat apa adanya).**
  Koreksi biaya terukur dari mirror node (menggantikan atribusi §5):
  deploy 0,5919 + fund 0,0371 (+2 HBAR nilai) + **schedule-create
  2,5702 HBAR** (1.460.357 gas; total leg HSS tetap 5,199). Hashio
  menuntut saldo ≥ gasLimit × gasPrice (~3,06 HBAR pada harga gas 5
  Des) sebelum kirim. Saldo operator 2,6124 HBAR < minimum preflight
  3,1 HBAR → `hedera-schedule` mencatat blokirnya di record plan 2
  tanpa mengirim tx yang pasti gagal. Jalur kodenya sendiri terbukti
  oleh spike (schedule 0.0.11730884 dieksekusi tepat waktu) + unit
  test; yang kurang hanya ~0,5–1 HBAR saldo.
- **HTS:** tetap belum (token create ≈21 HBAR). Kode transfer SPRC
  sudah masuk modul (`transferReceiptToken`, env-gated OFF:
  `HEDERA_RECEIPT_TOKEN_ID` belum diset → hasil typed
  `not-configured`, tanpa panggilan network). Tidak diklaim selesai.

### Membuka blokir (satu top-up membuka HSS + HTS)

Klaim faucet Mas (portal.hedera.com/faucet → alamat agen → RECEIVE):
+10 HBAR saja cukup untuk schedule terintegrasi (saldo ±12,6); untuk
HTS penuh perlu total ≥22 HBAR (klaim 5 Des + 6 Des pagi bila
10/klaim). Sesudah top-up:

```bash
cd agent
node dist/cli.js hedera-schedule 2 --in-seconds 120 --wait   # bukti HSS terintegrasi
node ~/workspace/ethglobal-agentic-markets/hedera-spike/leg3b-token.mjs  # token SPRC
# lalu set HEDERA_RECEIPT_TOKEN_ID=<tokenId> untuk transfer per settlement
```

**Checkpoint tetap: saldo <22 HBAR pada 6 Des 12:00 WITA → verdict
berbalik DO NOT SELECT** (submit Uniswap+ENS saja). Dengan top-up:
schedule terintegrasi + SPRC lengkap, lalu jalankan ulang validator
(action item 5) sebelum submit.

### Biaya terukur per operasi (testnet, mirror node)

| Operasi | Biaya |
|---|---|
| Deploy InstalmentTrigger | 0,5919 HBAR |
| Schedule-create (scheduleCall) | 2,5702 HBAR (operator) |
| Eksekusi terjadwal ping() | ≈0,12 HBAR (saldo kontrak; sisa kontrak 1,8815) |
| Topic create HCS | 0,6223 HBAR (sekali) |
| Pesan audit HCS | 0,0123–0,0145 HBAR |
| Token create SPRC | ≈20,7 HBAR (menunggu top-up) |
| Total terpakai integrasi run ini | 0,0145 HBAR (saldo operator akhir 2,6124) |

## Addendum 5 Des 2026 ~02:00 WITA — faucet + jadwal terintegrasi dieksekusi

Blokir saldo di addendum sebelumnya TERBUKA dan jadwal terintegrasi sudah dieksekusi:

- **Faucet diklaim via browser** (portal.hedera.com/faucet, jalur alamat-saja): +10 HBAR, tx `0.0.2@1796406693.699528047` (5 Des 01:51 WITA). Saldo operator 2,61 → 12,61 HBAR. Klaim berikutnya 6 Des ~01:51 WITA; jalur akun portal = 100 HBAR/hari.
- **Jadwal HSS terintegrasi:** schedule [`0.0.11732357`](https://hashscan.io/testnet/schedule/0.0.11732357), create tx `0x2ad13f65f4c266fdec9648e4782bdf260f83d348e8445d06f92251dbe48dc49c` (2,5834 HBAR operator), eksekusi consensus `1796407036.053146104` = detik terjadwal persis, dueCount 1→2, payer kontrak pemicu. Terverifikasi mirror node.
- **HTS masih menunggu:** kebutuhan leg3b ≈21,8 HBAR; saldo kini 10,03 HBAR. Klaim 6 Des 01:51 (+10) → 20,03, masih kurang ≈1,8. Penutup: klaim akun portal 100 HBAR (langkah tangan Mas, sesi 6 Des) atau verdict berbalik DO NOT SELECT pada checkpoint 6 Des 12:00 WITA. Bukti HSS+HCS terintegrasi berdiri apa pun keputusan track-nya.

## Addendum final 5 Des 2026 ~02:20 WITA — ketiga kaki LIVE terintegrasi, verdict SELECT final

Pendanaan terbuka penuh: Mas mengklaim faucet 10 + 100 HBAR (akun portal),
saldo operator 110,03 HBAR. Semua langkah di bawah terverifikasi mirror node.

- **HTS ✅ LIVE:** token SPRC `0.0.11732424` ("SetPay Instalment Receipt",
  2 desimal, treasury operator) dibuat via `leg3b-token.mjs` — create tx
  `0.0.11716800@1796407211.343600789`, associate tx
  `0.0.11716800@1796407223.231079265`, transfer awal 2.500 unit tx
  `0.0.11716800@1796407223.904723836`. Biaya leg: 110,03 → 87,65 HBAR.
  `HEDERA_RECEIPT_TOKEN_ID` kini default `0.0.11732424` di modul (env
  kosong = nonaktif eksplisit).
- **Trigger V2 + owner-withdraw ✅ LIVE:** `InstalmentTrigger` V2
  `0xaBA7e25Cf4511064B150c29850E44dB3d95C2a22` (`0.0.11732472`, sumber
  `src/InstalmentTrigger.sol` di repo, 8 forge test baru) — schedule
  hanya owner, withdraw float eksekusi ke owner via HTS `cryptoTransfer`
  (0x167). Temuan live: `call{value}`/`transfer` dari saldo kontrak ke
  EOA selalu revert di Hedera (diprobe dua kontrak); precompile adalah
  jalurnya (struct `AccountAmount` wajib `isApproval`, urutan argumen
  `cryptoTransfer(TransferList, TokenTransferList[])`). Bukti: deploy tx
  `0xcbfd2787…`, withdraw 0,5 HBAR tx `0x0202bc5b…` (2,0 → 1,5 HBAR),
  re-fund ke 2,0. Modul menunjuk V2; V1 spike tetap bukti historis.
- **Loop penuh terintegrasi ✅ (plan 3):** `plan-create "pay 6 USDC to
  setpaydemo.eth every week, 2 times" --due-now` (SETPAY_HEDERA=1) →
  Lasna plan 3 (tx `0x463674f1…`) + HSS schedule `0.0.11732492` di V2
  (create tx `0xf3da8284…`, expiry 1796407748). Watcher settle instalment
  0: WRAP `0xfb394b69…`, swap `0x2da09041…` (CLASSIC, priceImpact 1.89),
  bayar `0x21d8f5ff…`, payee 20 → 26 USDC, result hash `0xfdc84812…`.
  HCS seq 3 (tx `0.0.11716800@1796407676.620258440`, isi terverifikasi
  mirror). SPRC receipt 600 unit (tx
  `0.0.11716800@1796407680.778423204`), payee 2.500 → 3.100. Schedule
  dieksekusi consensus `1796407748.026148420` = detik terjadwal persis,
  payer kontrak V2, dueCount 0 → 1, saldo V2 1,879 HBAR.
- **Tes:** agent **121/121** (109 + 8 ENS baru + 4 parser baru), forge
  **30/30** (22 + 8 InstalmentTrigger). Checkpoint 6 Des 12:00 tidak
  lagi relevan — syarat pendanaan terpenuhi 5 Des 02:00.

### Validator re-run (sesudah integrasi penuh)

| Kriteria | Skor | Bobot | Temuan kunci |
|---|---|---|---|
| Innovation | 3/5 | 10% | Jadwal HSS + audit HCS + receipt HTS + settlement Uniswap lintas-chain, semua live |
| Feasibility | 5/5 | 10% | Ketiga kaki terbukti on-chain + terintegrasi ke runtime |
| Execution | 4/5 | 20% | Modul terintegrasi, loop plan 3 penuh, 121+30 tes hijau |
| Integration | 4/5 | 15% | HSS trigger + HCS per keputusan (termasuk penolakan) + SPRC per settlement |
| Validation | 2/5 | 15% | Uji pengguna eksternal = sesi Mas 6 Des (belum jalan) |
| Success | 4/5 | 20% | Terkuantifikasi: 1 plan = 1 schedule + N pesan HCS + N transfer SPRC; biaya terukur |
| Pitch | 4/5 | 10% | Seksi README Hedera lengkap + tabel bukti; segmen video menunggu rekaman Mas 6 Des |

**Total tertimbang ≈ 26/35 (≈74%)**, naik dari ≈59% saat spike.
**VERDICT FINAL: SELECT Hedera (Smartest DeFi Agent) sebagai partner
prize ketiga** — ketiga kaki (HSS `0.0.11732492` di V2, HCS topik
`0.0.11730908` seq 3, HTS token `0.0.11732424`) terbukti live dan
terintegrasi. Sisa: segmen video Hedera (rekaman Mas 6 Des) + validasi
pengguna sesi 6 Des.
