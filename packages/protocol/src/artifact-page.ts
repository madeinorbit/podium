/**
 * THE SCRIPT EVERY HTML PAGE OF AN AGENT STARTS WITH (POD-9493).
 *
 * Podium shows such a page in a sandbox with an opaque origin, where reading `localStorage` or
 * `document.cookie` throws: a page that keeps its state there stopped at its first line. The
 * server puts this script into the pages of an artifact, the web app into its preview of a file.
 */

/**
 * Runs before anything else in the page. Plain ES5: it is sent as it stands.
 *
 * A link that leaves the artifact opens a tab of its own: inside the viewer's frame most sites
 * refuse to load at all, and a link to the top window is refused by the sandbox.
 */
export const ARTIFACT_PAGE_RUNTIME = `(function () {
  function define(target, name, descriptor) {
    try { descriptor.configurable = true; Object.defineProperty(target, name, descriptor); } catch (e) {}
  }
  function memoryStorage() {
    var values = new Map();
    var api = {
      getItem: function (k) { k = String(k); return values.has(k) ? values.get(k) : null; },
      setItem: function (k, v) { values.set(String(k), String(v)); },
      removeItem: function (k) { values.delete(String(k)); },
      clear: function () { values.clear(); },
      key: function (n) { var keys = Array.from(values.keys()); return n < keys.length ? keys[n] : null; }
    };
    return new Proxy(api, {
      get: function (t, k) {
        if (k === 'length') return values.size;
        if (typeof k === 'symbol' || k in t) return t[k];
        return values.has(k) ? values.get(k) : undefined;
      },
      set: function (t, k, v) { api.setItem(k, v); return true; },
      deleteProperty: function (t, k) { values.delete(k); return true; },
      has: function (t, k) { return k in t || values.has(k); },
      ownKeys: function () { return Array.from(values.keys()); },
      getOwnPropertyDescriptor: function (t, k) {
        return values.has(k)
          ? { value: values.get(k), writable: true, enumerable: true, configurable: true }
          : undefined;
      }
    });
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    try { window[name].length; } catch (e) { define(window, name, { value: memoryStorage() }); }
  });
  try { document.cookie; } catch (e) {
    var jar = new Map();
    define(document, 'cookie', {
      get: function () { return Array.from(jar).map(function (c) { return c[0] + '=' + c[1]; }).join('; '); },
      set: function (raw) {
        var pair = String(raw).split(';')[0], at = pair.indexOf('=');
        if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
    });
  }
  try { navigator.serviceWorker; } catch (e) { define(navigator, 'serviceWorker', { value: undefined }); }
  var home = location.pathname.split('/').slice(0, 6).join('/') + '/';
  window.addEventListener('click', function (event) {
    if (event.defaultPrevented) return;
    var path = event.composedPath ? event.composedPath() : [event.target], link = null;
    for (var i = 0; i < path.length && !link; i++) {
      if (path[i] && path[i].tagName && String(path[i].tagName).toLowerCase() === 'a' && path[i].href) link = path[i];
    }
    if (!link || link.hasAttribute('download')) return;
    var written = link.getAttribute('href') || '';
    if (written.charAt(0) === '#') {
      if (location.protocol !== 'about:') return;
      // A page without an address of its own would resolve #part against the page around it.
      event.preventDefault();
      var part = document.getElementById(decodeURIComponent(written.slice(1)));
      if (part) part.scrollIntoView(); else if (written === '#' || written === '#top') window.scrollTo(0, 0);
      return;
    }
    var url;
    try { url = new URL(typeof link.href === 'string' ? link.href : link.href.baseVal, document.baseURI); } catch (e) { return; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    var inside = url.host === location.host && url.pathname.indexOf(home) === 0;
    var target = String(link.target && link.target.baseVal !== undefined ? link.target.baseVal : link.target || '');
    if (inside) {
      if ((target === '_top' || target === '_parent') && window !== window.top) link.setAttribute('target', '_self');
    } else if (target === '' || target === '_self' || target === '_top' || target === '_parent') {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener');
    }
  });
})();`
