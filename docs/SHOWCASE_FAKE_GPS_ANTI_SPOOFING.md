# Fake GPS & Anti-Spoofing — Showcase

## Sebelum

Pada baseline `bdc246d`, alur laporan warga belum memiliki peringatan Fake GPS, penilaian Location Integrity, atau tindak lanjut reviewer. Belum ada hasil anti-spoofing maupun screenshot sebelum penambahan fitur.

## Sesudah

Alur laporan merekam sampel lokasi browser, server membuat penilaian shadow, warga dapat melihat sinyal yang tidak tersedia dan memberi penjelasan, lalu reviewer berwenang dapat meninjau alasan dan mencatat tindak lanjut. Klaim browser tidak dianggap bukti GPS asli.

## Hasil akhir

| Pemeriksaan | Hasil |
|---|---|
| Alur warga → assessment → reviewer → audit tetap tersedia setelah restart backend | **PASS WITH CONDITIONS**, 2/2 journey Playwright lulus. |
| Fake GPS melalui browser / deteksi mock-provider Android | **NOT VALIDATED**. Hasil browser `SIGNAL_UNAVAILABLE`, bukan GPS asli atau bebas spoofing. |
| Integrasi Android native production | **NOT CONNECTED / NOT VALIDATED**; intake production tetap nonaktif. |
| Perangkat fisik dan pilot lapangan | **NOT RUN**. |
| Pemeriksaan otomatis yang dilaporkan | 23/23 focused capture tests; TypeScript dan build frontend lulus. Laporan penyelesaian juga mencatat 603/603 repository tests dan lint lulus. |

## Bukti UI setelah penambahan

- [Warga: sinyal tidak tersedia](anti-spoofing-ui-evidence/citizen-signal-unavailable.png)
- [Warga: penjelasan dan respons](anti-spoofing-ui-evidence/citizen-explanation-and-response.png)
- [Reviewer: tindak lanjut Location Integrity](anti-spoofing-ui-evidence/reviewer-location-integrity-action.png)
- [Reviewer desktop](fg52-professional-ui-evidence/after-reviewer-desktop.png) · [mobile](fg52-professional-ui-evidence/after-reviewer-mobile.png) · [detail teknis](fg52-professional-ui-evidence/after-reviewer-technical-details.png)

PWA tidak dapat membaca Android `Location.isMock()` atau data raw GNSS. Penilaian bersifat shadow-only: tidak menolak laporan dan tidak menentukan tingkat kerusakan jalan. Validasi native, perangkat fisik, provider live, dan GNSS spoofing masih belum diklaim.
