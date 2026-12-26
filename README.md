# ReceiptVault — web (PWA) verzija

Radi u Safariju na iPhone-u (i na Androidu / računaru). Nije potreban Mac ni App Store.

## Postavljanje na GitHub Pages (besplatno, ~5 min)
1. Na github.com napravi novi **public** repozitorijum, npr. `receiptvault`.
2. **Add file → Upload files** → prevuci SVE fajlove i foldere iz ovog zip-a (index.html, app.js, styles.css, sw.js, manifest.webmanifest, `icons/`, `vendor/`) → **Commit**.
3. **Settings → Pages** → Source: *Deploy from a branch*, Branch: `main` / `(root)` → **Save**.
4. Za 1–2 minuta app je na `https://<tvoj-username>.github.io/receiptvault/`.

## Instalacija na iPhone
1. Otvori taj link u **Safariju**.
2. Share (kvadrat sa strelicom) → **Add to Home Screen** → Add.
3. Pokreni app **sa ikonice** i tek tada se registruj (Safari i instalirana app imaju odvojene podatke).

## Šta radi
- Registracija email + lozinka, **obavezan TOTP 2FA** (dugme otvara authenticator app direktno na telefonu, ili QR / ručni ključ)
- Prijava: lozinka + 6-cifreni kod, opcija "ostani prijavljen"
- Kamera kao početni ekran: Photo, **QR mod**, galerija, Cancel, Manual
- **QR sa srpskog fiskalnog računa** (suf.purs.gov.rs) automatski popunjava datum, iznos i broj računa
- OCR (Tesseract, radi na telefonu) popunjava prodavnicu, datum i iznos
- Obavezna polja: tip, prodavnica, datum kupovine, datum isteka (+ brza dugmad +6m/+1y/+2y/+3y/+5y)
- **Folderi**: kreiranje (naziv + boja), preimenovanje, brisanje (dokumenti se ne brišu, prelaze u „No folder”), premeštanje dokumenta, izbor foldera pri čuvanju, filter po folderu u listi i pretrazi
- Lista sa filterima i sortiranjem, pretraga (tekst, tip, status, period), detalj, izmena, brisanje, deljenje slika
- Upozorenje za garancije koje ističu u narednih 30 dana
- Sve je **šifrovano (AES-256-GCM)** ključem izvedenim iz lozinke i čuva se samo na uređaju
- Backup: izvoz šifrovanog fajla preko Share sheet-a → iCloud Drive / Google Drive / OneDrive / Dropbox; uvoz backup-a; vraćanje na novom telefonu
- Promena lozinke (ponovno šifrovanje), prebacivanje 2FA na novi authenticator, brisanje svih podataka
- Radi offline (osim prvog preuzimanja OCR jezika)

## Ograničenja web verzije
- Nema Sign in with Apple / Google — bez servera nemaju smisla, nalog je lokalni.
- Cloud servisi nisu direktno povezani; čuva se kroz backup fajl.
- Zaboravljena lozinka = podaci se ne mogu povratiti (zato pravi backup).
- Nema push notifikacija; upozorenja za isticanje su u aplikaciji.
