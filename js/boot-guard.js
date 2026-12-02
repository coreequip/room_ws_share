// Watches the start of the app and repairs a stale cache once.
//
// GitHub Pages ignores the ?v= query and lets browsers and its CDN cache every
// file for ten minutes. Right after a deploy a browser can therefore combine an
// old index.html or old modules with new ones; the module graph then fails to
// link or to find its elements, and nothing runs -- the buttons stay empty.
// A forced reload fixes that, so this does the same: fetch the page and every
// script and stylesheet past the cache, then reload. At most once per session,
// because a page broken for any other reason would otherwise reload forever.
//
// A classic script on purpose, loaded before the modules: it must run exactly
// when the module graph cannot.
function installBootGuard(env) {
  var MARKER = 'roomshare.bootRepair';
  var TIMEOUT_MS = 10000;
  var ready = false;
  var repairing = false;

  function sameOriginAsset(url) {
    return url.indexOf(env.location.origin + '/') === 0 && /\.(js|css)(\?|$)/.test(url);
  }

  function repair(reason) {
    if (ready || repairing) return;
    repairing = true;
    try {
      if (env.storage.getItem(MARKER)) {
        env.log('roomshare: start failed again after a cache repair, giving up (' + reason + ')');
        return;
      }
      env.storage.setItem(MARKER, '1');
    } catch (err) {
      // Without storage there is no way to stop a reload loop.
      return;
    }
    env.log('roomshare: start failed (' + reason + '), refetching past the cache and reloading');
    var page = env.location.href.split('#')[0];
    var urls = [page].concat(env.resourceUrls().filter(sameOriginAsset));
    Promise.all(urls.map(function (url) {
      return env.fetch(url, { cache: 'reload' }).catch(function () {});
    })).then(function () { env.location.reload(); });
  }

  env.window.addEventListener('roomshare:ready', function () {
    ready = true;
    try { env.storage.removeItem(MARKER); } catch (err) { /* nothing to clear */ }
  });
  env.window.addEventListener('error', function (event) {
    repair('error: ' + (event && event.message));
  });
  env.setTimeout(function () { repair('no ready signal'); }, TIMEOUT_MS);
}

if (typeof window !== 'undefined') {
  installBootGuard({
    window: window,
    location: location,
    storage: (function () { try { return window.sessionStorage; } catch (err) { return { getItem: function () { throw err; } }; } })(),
    setTimeout: function (fn, ms) { return window.setTimeout(fn, ms); },
    fetch: function (url, options) { return fetch(url, options); },
    resourceUrls: function () {
      var fromDom = Array.prototype.map.call(document.querySelectorAll('script[src], link[rel="stylesheet"][href]'), function (el) {
        return el.src || el.href;
      });
      var loaded = (performance.getEntriesByType ? performance.getEntriesByType('resource') : []).map(function (entry) { return entry.name; });
      return fromDom.concat(loaded).filter(function (url, i, all) { return all.indexOf(url) === i; });
    },
    log: function (message) { console.warn(message); },
  });
}
