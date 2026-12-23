# IsolView Official Website (`isolview.github.io`)

Official website and engineering documentation for **IsolView** — kernel-level filesystem view and write-layer isolation for Android GKI (`6.1.172` reference).

## Ready-to-Deploy Bundle Contents

- **Exact IsolView Geometric SVG Logo** (`128x128`, `stroke-width="11"`): `logo-light.svg`, `logo-dark.svg`, and theme-adaptive `favicon.svg`.
- **100% Repo-Aligned Copy**: Synced with the `#176` source baseline (`fs/isolview/`, `kernel/isolation*.c`, `kernel/pid.c`, `isolview-storage` Rust daemon, dual `GPL-2.0-only` / `AGPL-3.0-only` licensing, and real Pixel 8 Pro benchmarks).
- **Two Complete Bilingual Engineering Articles (Already Included)**:
  1. `docs/engineering/why-not-overlayfs.md` & `docs/zh/engineering/why-not-overlayfs.md`
  2. `docs/engineering/f2fs-debugging.md` & `docs/zh/engineering/f2fs-debugging.md`

## Quick Start & Deploy

1. Replace `contact@example.com` with your inquiry email in:
   - `docs/services.md`
   - `docs/zh/services.md`
2. Preview locally:

```powershell
npm install
npm run docs:dev
```

3. In `isolview/isolview.github.io` on GitHub, open **Settings → Pages** and set **Source** to **GitHub Actions**.
4. Push to `main`:

```powershell
git init
git branch -M main
git remote add origin https://github.com/isolview/isolview.github.io.git
git add .
git commit -m "feat: launch IsolView official website"
git push -u origin main
```
