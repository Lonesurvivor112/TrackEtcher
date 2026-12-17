# TrackEtcher: project notes

An archive of the owner's YouTube Music library: song names, artists, albums and playlist membership. It flags songs that go unavailable or disappear, and never forgets their names. The user-facing docs are in README.md.

## Shape (same family as GameList, Bin & Shelf, VehicleVault)
- Static PWA on GitHub Pages, from the **public** repo `Lonesurvivor112/TrackEtcher`. There's no build step. Every path is relative (`./`).
- IndexedDB is the working copy (`store.js`). Optional cloud sync goes to one JSON file in a **private** data repo through a fine-grained token (`sync.js`). `sync.js` is a near-verbatim port of `GameList/sync.js`, so keep them in step when fixing either.
- Browsers can't call YouTube Music. `tools/fetch_ytm.py` (ytmusicapi with browser-header auth) writes `ytm-library.json` in one of two ways:
  - As a GitHub Action in the private repo. The app commits the script and the workflow there (`ensureWorkflow` in app.js), dispatches it, polls `latestRun`, then reads the file.
  - Locally, after which the user imports the file.
- `ytm.js` holds `plan(snapshot, archive)`, the merge engine. It's pure and has no DOM, and `tools/test-merge.mjs` tests it under Node.

## Rules that matter
- **Never overwrite a real title or artist** with a blank or a placeholder ("Deleted video", "Private video"…). That is the point of the app.
- A sync never deletes records. Removal is a status (`removed`) or a membership `removedAt`.
- `fetch_ytm.py` must exit non-zero and write nothing on any error. A partial snapshot would mark songs as removed.
- Snapshots that were already merged, or are older than the newest merged one, are refused (keyed on `fetchedAt` in `syncLog`).
- Note that ytmusicapi drops "Song deleted" rows entirely, and greyed-out rows come back with `isAvailable: false`.
- The headers and cookies never go through the web page. Keep `*headers*` and `ytm-library*.json` gitignored, because this repo is public.

## When changing things
- Bump `VERSION` in `sw.js` for any app-file change. New `.js` files also go in `SHELL_FILES` (sw.js) and the `cp` line in `.github/workflows/pages.yml`.
- Changing `tools/fetch_ytm.py` is enough. The app re-commits it to the private repo on the next sync when it differs. To bump ytmusicapi, change `YTMUSICAPI_VERSION` in ytm.js.
- Run `node tools/test-merge.mjs` after touching `ytm.js`.
- Test locally with `python -m http.server 8080`.
