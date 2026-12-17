#!/usr/bin/env python3
"""fetch_ytm.py - snapshot your YouTube Music library for TrackEtcher.

Reads Liked Music, the songs saved to your library and every playlist in your
library, and writes them as one JSON file (ytm-library.json) that TrackEtcher
merges into its archive.

It runs in two places, and is the same file in both:

  * GitHub Actions, in your PRIVATE data repo. The app commits this script and
    a workflow there; the workflow passes your headers in the YTM_HEADERS repo
    secret.

  * Your own PC, if you'd rather not keep the headers in GitHub (or if Google
    turns GitHub's servers away):

        pip install ytmusicapi
        python fetch_ytm.py --headers headers.txt --out ytm-library.json

    then load the file in TrackEtcher with "Import YouTube Music file".

The headers are the request headers of any signed-in music.youtube.com request
(DevTools > Network > a "browse" request > Copy > Copy as cURL (bash), or the
plain Request Headers from Firefox's Raw view). They hold
your login cookie: treat them like a password and never commit them.

Any error stops the run with a non-zero exit and writes nothing, so a partial
snapshot can never make TrackEtcher think songs were removed.
"""

import argparse
import json
import os
import re
import sys
import time
from datetime import datetime, timezone

APP = "trackEtcher-ytm"
VERSION = 1
LIKED_ID = "LM"
LIBRARY_SONGS_ID = "_library"
SKIP_PLAYLISTS = {"SE"}  # "Episodes for later" holds podcasts, not songs
IN_ACTIONS = os.environ.get("GITHUB_ACTIONS") == "true"


class FetchError(Exception):
    pass


def fail(msg):
    if IN_ACTIONS:
        print("::error::" + msg.replace("\n", " "))
    else:
        print("Error: " + msg, file=sys.stderr)
    sys.exit(1)


def log(msg):
    print(msg, flush=True)


def retry(what, fn, attempts=3):
    """Call fn(), retrying transient failures with a short backoff."""
    for n in range(1, attempts + 1):
        try:
            return fn()
        except Exception as e:  # ytmusicapi raises plain exceptions for HTTP errors
            if n == attempts:
                raise FetchError("%s failed: %s" % (what, e)) from e
            log("  %s failed (%s), retrying..." % (what, e))
            time.sleep(3 * n)


# ---------------------------------------------------------------- auth

CURL_ARG = re.compile(
    r"""(?:^|\s)(-H|--header|-b|--cookie)\s+\$?(['"])((?:\\.|(?!\2).)*)\2""", re.S)


def curl_to_headers(text):
    """'Copy as cURL (bash)' or '(cmd)' -> raw 'name: value' header lines."""
    if '^"' in text:  # cmd format escapes everything with ^
        text = re.sub(r"\^(.)", r"\1", text)
    lines = []
    for flag, _q, value in CURL_ARG.findall(text):
        value = re.sub(r"""\\(['"\\])""", r"\1", value)
        lines.append("cookie: " + value if flag in ("-b", "--cookie") else value)
    return "\n".join(lines)


def load_auth(headers_file):
    """-> the auth string YTMusic() takes, from raw headers or a browser.json."""
    if headers_file:
        try:
            with open(headers_file, "r", encoding="utf-8-sig") as f:
                text = f.read()
        except OSError as e:
            fail("Could not read %s: %s" % (headers_file, e))
    else:
        text = os.environ.get("YTM_HEADERS", "")

    text = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        fail("No YouTube Music headers. Add the YTM_HEADERS secret under Settings > "
             "Secrets and variables > Actions (or pass --headers FILE).")

    # Already a ytmusicapi browser.json? Use it as is.
    if text.startswith("{"):
        try:
            json.loads(text)
            return text
        except ValueError:
            fail("The headers look like JSON but don't parse. Paste the 'Copy as cURL (bash)' text instead.")

    # Edge/Chrome "Copy as cURL" (bash or cmd)? Turn it into plain headers.
    if re.match(r"curl(\.exe)?\s", text):
        text = curl_to_headers(text)

    from ytmusicapi import setup
    try:
        return setup(headers_raw=text)
    except Exception as e:
        fail("Those headers didn't work (%s). Copy them again from a signed-in "
             "music.youtube.com 'browse' request." % e)


# ---------------------------------------------------------------- shaping

def clean(s, limit=300):
    return str(s).strip()[:limit] if s is not None else ""


def pick_thumb(thumbs):
    """Smallest thumbnail that's still at least 60px wide: enough for a list row."""
    thumbs = [t for t in (thumbs or []) if isinstance(t, dict) and t.get("url")]
    if not thumbs:
        return ""
    thumbs.sort(key=lambda t: t.get("width") or 0)
    for t in thumbs:
        if (t.get("width") or 0) >= 60:
            return t["url"]
    return thumbs[-1]["url"]


def shape_track(t):
    if not isinstance(t, dict) or not t.get("videoId"):
        return None
    artists = [clean(a.get("name"), 200) for a in (t.get("artists") or []) if isinstance(a, dict) and a.get("name")]
    album = t.get("album")
    return {
        "videoId": clean(t["videoId"], 64),
        "title": clean(t.get("title")),
        "artists": artists,
        "album": clean(album.get("name")) if isinstance(album, dict) else "",
        "duration": clean(t.get("duration"), 20),
        "available": t.get("isAvailable") is not False,
        "explicit": bool(t.get("isExplicit")),
        "thumb": pick_thumb(t.get("thumbnails")),
    }


def shape_tracks(items):
    out, seen = [], set()
    for t in items or []:
        s = shape_track(t)
        # A playlist can hold the same song twice; one entry is enough here.
        if s and s["videoId"] not in seen:
            seen.add(s["videoId"])
            out.append(s)
    return out


# ---------------------------------------------------------------- fetch

def fetch(yt):
    playlists = []

    log("Liked Music...")
    liked = retry("Liked Music", lambda: yt.get_playlist(LIKED_ID, limit=None))
    if not isinstance(liked, dict) or "tracks" not in liked:
        raise FetchError("YouTube Music didn't return Liked Music. The headers may have expired.")
    playlists.append({"id": LIKED_ID, "title": "Liked Music", "owned": True, "kind": "liked",
                      "tracks": shape_tracks(liked.get("tracks"))})
    log("  %d songs" % len(playlists[-1]["tracks"]))

    log("Songs saved to your library...")
    lib = retry("Library songs", lambda: yt.get_library_songs(limit=None))
    playlists.append({"id": LIBRARY_SONGS_ID, "title": "Library songs", "owned": True, "kind": "library",
                      "tracks": shape_tracks(lib)})
    log("  %d songs" % len(playlists[-1]["tracks"]))

    log("Library playlists...")
    found = retry("Library playlists", lambda: yt.get_library_playlists(limit=None))
    log("  %d playlists" % len(found))
    seen = {LIKED_ID}
    for p in found:
        pid = clean(p.get("playlistId"), 128)
        if not pid or pid in seen or pid in SKIP_PLAYLISTS:
            continue
        seen.add(pid)
        title = clean(p.get("title")) or pid
        log("  %s..." % title)
        full = retry("Playlist '%s'" % title, lambda: yt.get_playlist(pid, limit=None))
        if not isinstance(full, dict) or "tracks" not in full:
            raise FetchError("YouTube Music returned no track list for '%s'." % title)
        playlists.append({"id": pid, "title": clean(full.get("title")) or title,
                          "owned": bool(p.get("owned")), "kind": "playlist",
                          "tracks": shape_tracks(full.get("tracks"))})
        log("    %d songs" % len(playlists[-1]["tracks"]))
        time.sleep(0.3)  # be gentle

    return playlists


def main():
    ap = argparse.ArgumentParser(description="Snapshot your YouTube Music library for TrackEtcher.")
    ap.add_argument("--headers", help="file with the copied request headers (or a ytmusicapi browser.json). "
                                      "Default: the YTM_HEADERS environment variable.")
    ap.add_argument("--out", default="ytm-library.json", help="where to write the snapshot (default: %(default)s)")
    args = ap.parse_args()

    try:
        from ytmusicapi import YTMusic
    except ImportError:
        fail("ytmusicapi isn't installed. Run: pip install ytmusicapi")

    auth = load_auth(args.headers)
    try:
        yt = YTMusic(auth)
    except Exception as e:
        fail("Could not sign in to YouTube Music: %s" % e)

    try:
        playlists = fetch(yt)
    except FetchError as e:
        fail(str(e))
    except Exception as e:
        fail("Unexpected error while reading YouTube Music: %s" % e)

    snapshot = {
        "app": APP,
        "version": VERSION,
        "fetchedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "playlists": playlists,
    }
    tmp = args.out + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(snapshot, f, ensure_ascii=False, indent=1)
        f.write("\n")
    os.replace(tmp, args.out)

    songs = len({t["videoId"] for p in playlists for t in p["tracks"]})
    log("Saved %s: %d playlists, %d different songs." % (args.out, len(playlists), songs))


if __name__ == "__main__":
    main()
