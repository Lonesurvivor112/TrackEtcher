/* sw.js — offline shell for TrackEtcher.
   The whole app is a handful of static files, so they all get pre-cached.
   Thumbnails and the GitHub API go straight to the network. */

/* Bump VERSION whenever the app files change: it re-primes the cache so an
   installed phone picks the new code up on its next open. */
var VERSION = 'v2';
/* Every app under <user>.github.io shares ONE origin, and so one Cache
   Storage. The prefix keeps this app's caches apart, and the cleanup below
   only ever deletes caches carrying it, never a sibling app's. */
var PREFIX = 'trackEtcher-';
var SHELL = PREFIX + 'shell-' + VERSION;
var FONTS = PREFIX + 'fonts-' + VERSION;

var SHELL_FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './store.js',
  './sync.js',
  './ytm.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', function(e){
  e.waitUntil(
    caches.open(SHELL).then(function(cache){
      /* one miss should not fail the whole install */
      return Promise.all(SHELL_FILES.map(function(url){
        return cache.add(new Request(url, {cache:'reload'})).catch(function(){});
      }));
    }).then(function(){ return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.map(function(k){
        var mine = k.indexOf(PREFIX) === 0;
        if (mine && k !== SHELL && k !== FONTS) return caches.delete(k);
        return null;
      }));
    }).then(function(){ return self.clients.claim(); })
  );
});

function isFont(url){
  return url.host === 'fonts.googleapis.com' || url.host === 'fonts.gstatic.com';
}

self.addEventListener('fetch', function(e){
  var req = e.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  /* Fonts: serve what we have, refresh quietly in the background. */
  if (isFont(url)){
    e.respondWith(
      caches.open(FONTS).then(function(cache){
        return cache.match(req).then(function(hit){
          var net = fetch(req).then(function(res){
            if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
            return res;
          }).catch(function(){ return hit; });
          return hit || net;
        });
      })
    );
    return;
  }

  /* GitHub API (cloud sync), thumbnails - anything off-site: straight to
     the network, never cached. The token and the archive stay out of
     caches. */
  if (url.origin !== self.location.origin) return;

  /* only this app's own folder; sibling apps on the same origin are not ours */
  var scope = new URL(self.registration.scope);
  if (url.pathname.indexOf(scope.pathname) !== 0) return;

  /* tools/fetch_ytm.py is read only to copy it into the private repo:
     always the deployed version, never a cached one. */
  if (url.pathname.indexOf(scope.pathname + 'tools/') === 0) return;

  /* Pages: try the network so a deploy shows up, fall back to the shell.
     Only a good copy of the start page is cached: a 404 or error page must
     never replace the offline shell. */
  if (req.mode === 'navigate'){
    e.respondWith(
      fetch(req).then(function(res){
        var isShell = url.pathname === scope.pathname || url.pathname === scope.pathname + 'index.html';
        if (res && res.ok && res.type === 'basic' && isShell){
          var copy = res.clone();
          caches.open(SHELL).then(function(c){ c.put('./index.html', copy); }).catch(function(){});
        }
        return res;
      }).catch(function(){
        return caches.open(SHELL).then(function(c){
          return c.match('./index.html', {ignoreSearch:true}).then(function(hit){
            return hit || c.match('./');
          });
        });
      })
    );
    return;
  }

  /* Everything else: cache first, then top the cache up. */
  e.respondWith(
    caches.open(SHELL).then(function(c){ return c.match(req, {ignoreSearch:true}); }).then(function(hit){
      if (hit){
        fetch(req).then(function(res){
          if (res && res.ok && res.type === 'basic') caches.open(SHELL).then(function(c){ c.put(req, res); });
        }).catch(function(){});
        return hit;
      }
      return fetch(req).then(function(res){
        if (res && res.ok && res.type === 'basic'){
          var copy = res.clone();
          caches.open(SHELL).then(function(c){ c.put(req, copy); });
        }
        return res;
      });
    })
  );
});
