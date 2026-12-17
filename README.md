# TrackEtcher

An archive of your **YouTube Music** library, so you never lose track of a song again.

Music services quietly drop songs. One day a track in your playlist turns into *Deleted video* or goes grey, and there's no way to tell what it was. TrackEtcher keeps a record of every song in your Liked Music, the songs saved to your library and every playlist: **title, artist, album and which playlists it was in**. When something disappears, it's still in your archive with its real name.

- **Lost & Found:** songs that went unavailable or vanished from your library, with when it happened and where they were. One click searches YouTube Music for another upload.
- **Removed-from-playlist tracking:** see what left each playlist, and when.
- **Search** the whole archive by title, artist or album. Filter by status or playlist.
- **History per song:** when it was archived, added, removed, greyed out or came back. Add your own notes ("found it on Bandcamp").
- **Export** to CSV (opens in Excel) or a full JSON backup.
- Works offline, and installs on your PC or phone.

It's a plain static web app with no accounts, no server and no build step. The archive is stored in the browser (IndexedDB). Optionally, [cloud sync](#cloud-sync-private-github-repo) keeps a copy in a **private** GitHub repo and shares it between your devices, alongside your own local JSON backups.

**Live site:** https://lonesurvivor112.github.io/TrackEtcher/

---

## How songs get in

YouTube Music has no public API, and browsers can't read it directly. A small Python script, [`tools/fetch_ytm.py`](tools/fetch_ytm.py), reads your library with the open-source [ytmusicapi](https://github.com/sigma67/ytmusicapi) and writes a **snapshot** (`ytm-library.json`). TrackEtcher merges each snapshot into the archive.

The script runs in one of two places.

### One-click sync (needs cloud sync)

A GitHub Action in your private data repo runs the script for you. Click **Sync** in the top bar; the first time, it walks you through the setup:

1. Turn on [cloud sync](#cloud-sync-private-github-repo).
2. Edit your fine-grained GitHub token and add **Actions: Read and write** and **Workflows: Read and write**.
3. Copy your YouTube Music request headers:
   - On a computer, open [music.youtube.com](https://music.youtube.com) in Chrome or Edge, signed in.
   - Press <kbd>F12</kbd> → **Network**, and type `browse` in the filter box.
   - Click **Library** in YouTube Music so requests show up.
   - Right-click a `browse` request → **Copy** → **Copy as cURL (bash)**. Paste the whole thing; it holds the headers and your sign-in cookie.
   - (Firefox: click the request → **Headers** → switch on **Raw** → copy the request headers.)
4. In your private repo, go to **Settings → Secrets and variables → Actions → New repository secret**. Name it `YTM_HEADERS` and paste the headers.

The first sync commits `.github/workflows/trackEtcher-ytm.yml` and `tools/fetch_ytm.py` to the private repo by itself. Each sync takes from about 30 seconds to a few minutes, depending on how big your library is. You can close the sync window and keep using the app. If the app is closed before the sync finishes, the snapshot is merged the next time it opens.

### On your own PC

If you'd rather not keep the headers on GitHub (or if Google ever turns GitHub's servers away), run the same script yourself:

```sh
pip install ytmusicapi
python fetch_ytm.py --headers headers.txt      # headers.txt = the copied request headers
```

Then click **Import file** in TrackEtcher and choose the `ytm-library.json` it wrote. The script is also available from the app (**Sync & backup → How?**).

### About the headers

The copied headers contain your YouTube sign-in cookie, so **treat them like a password**. In one-click mode they live only as an encrypted secret in your private repo, and the web page never sees them. They keep working until you sign out of YouTube Music in the browser you copied them from. When a sync reports that they've expired, copy fresh ones and update the secret.

## What a sync does

Each snapshot is compared with the archive:

| What happened on YouTube Music | What TrackEtcher does |
| --- | --- |
| A new song in a tracked playlist, Liked Music or your library | Archives it |
| A song greys out or turns into "Deleted video" | Marks it **Unavailable** and keeps the last real name and artist it saw |
| A song leaves one playlist but is still elsewhere in your library | Records **Removed from *playlist*** with the date |
| A song is gone from your whole library | Marks it **Removed** and keeps everything about it |
| A playlist is deleted | Marks the playlist **Deleted**. Its songs count as removed from it |
| A lost song comes back | Marks it **Back again** |

**A sync never deletes anything from the archive.** Dates are when the change was *noticed*, which is the time of the snapshot that first showed it. A removed song shows both its *last seen* date and the date it was noticed.

Safety checks:
- If a snapshot looks broken (a big playlist suddenly empty, or most playlists missing), the app asks before applying it.
- A snapshot that's older than the last one merged is refused.
- So is one that has already been merged.
- The script itself writes nothing if any request fails, so a half-finished read can't make songs look removed.

On the **Playlists** page you can turn **Track** off for playlists you don't want archived (auto-generated mixes, for example).

## Install it

On a PC, use the install icon in Chrome or Edge's address bar. On iPhone, open the live link in Safari, tap **Share**, then **Add to Home Screen**.

## Back it up

Click the **cloud icon** in the top bar:

- **Save backup (JSON):** the full archive. This is the file to keep.
- **Export spreadsheet (CSV):** title, artist, album, status, playlists, dates and notes, for Excel. It isn't a restore file.
- **Restore from JSON:** replaces what's in the app with a backup, after asking first.

If you haven't backed up in 30 days and cloud sync isn't on, the home page shows a reminder.

## Cloud sync (private GitHub repo)

This works the same way as GameList, Bin & Shelf, VehicleVault and SnakApp. The app is public on GitHub Pages. Your **data** is one JSON file in a separate **private** repo, read and written through the GitHub API. The browser's copy stays the working copy, so the app still opens with no signal.

### Set it up once

1. On GitHub, create a new **private** repo, e.g. `trackEtcher-db`. **Never use the app repo** (`TrackEtcher`): it's public, and the app refuses to sync into a public repo.
2. GitHub → Settings → Developer settings → **Fine-grained tokens** → Generate new token:
   - **Expiration:** 180 days (put a renewal reminder in your calendar)
   - **Repository access:** *Only select repositories* → `trackEtcher-db`
   - **Permissions → Repository → Contents:** Read and write. For one-click YouTube Music sync, also **Actions: Read and write** and **Workflows: Read and write**.
3. In the app, click the cloud icon, enter your username, the repo name and the token, then **Connect**. Do the same on each device.

Classic tokens (`ghp_…`) are refused on purpose, because they usually reach every repo you own.

### How it behaves

- Changes upload about 2 seconds after they're made. Every upload is a commit, so the repo history is a **full version history** of your archive.
- Other devices pick up changes within a minute, or as soon as the app is reopened.
- **Conflicts:** if two devices both changed things between syncs, the newer copy wins and the other is kept: in `conflicts/` for a device copy, or in the repo history for a cloud copy.
- **Disconnect** stops syncing and wipes the token from that device.
- The cloud file is a normal backup file, so *Restore from JSON* accepts it.

## Security notes

- The GitHub token is stored in this browser's localStorage only. It's never put in the archive, the cloud file or a backup.
- The YouTube Music headers never touch the web page. They're either a GitHub secret or a file on your PC.
- A Content-Security-Policy limits the page to its own scripts. It can only talk to `api.github.com`, and only load images from YouTube's thumbnail hosts.
- Anything from a backup file, a snapshot or the cloud is sanitized before it's stored and escaped before it's shown.
- **Shared origin:** every app at `lonesurvivor112.github.io/*` shares one browser origin. Give each app its **own** fine-grained token, scoped to that app's one data repo.

## Hosting on GitHub Pages

The site deploys itself on every push to `main` (`.github/workflows/pages.yml`). Turn it on once under **Settings → Pages → Source: GitHub Actions**.

When you change app files, bump `VERSION` in `sw.js` so installed copies pick up the update. If you add a new `.js` file, also add it to `SHELL_FILES` in `sw.js` and to the `cp` line in the workflow.

## Running it locally

```sh
python -m http.server 8080
# then open http://localhost:8080/
node tools/test-merge.mjs     # merge-engine tests
```

## What is in here

```
index.html            the page shell and Content-Security-Policy
app.js                home, Lost & Found, songs, playlists, song details, sync & backup UI
store.js              IndexedDB adapter + data sanitizing
sync.js               optional GitHub cloud sync to a private repo
ytm.js                snapshot parsing, the merge engine, the Action workflow
styles.css            dark theme
sw.js                 service worker: offline app shell
manifest.webmanifest  name, icons, standalone display
icons/                icon SVGs and the PNGs made from them
tools/fetch_ytm.py    reads YouTube Music and writes a snapshot (Action or local)
tools/test-merge.mjs  tests for the merge engine
tools/make-icons.py   regenerates the PNGs from the SVGs (needs Pillow)
```

### Data model

```js
track = {
  id,                                   // the YouTube video ID
  title, artists[], album, duration, thumb, explicit,
  status,                               // active | unavailable | removed
  statusChangedAt, firstSeenAt, lastSeenAt,
  playlists: { [playlistId]: { since, removedAt } },
  history: [{ at, event, playlist }],   // added | readded | removed | unavailable | restored | gone
  note
}
playlist = { id, title, kind, owned, trackCount, firstSeenAt, lastSeenAt, gone, goneAt, tracked }
syncLog  = { id, at, fetchedAt, playlists, songs, added, unavailable, restored, removed, removedFrom }
```

A backup or cloud file looks like `{ "app": "trackEtcher", "version": 1, "tracks": [...], "playlists": [...], "syncLog": [...] }`.
A snapshot looks like `{ "app": "trackEtcher-ytm", "version": 1, "fetchedAt": "...", "playlists": [{ "id", "title", "kind", "owned", "tracks": [...] }] }`.
