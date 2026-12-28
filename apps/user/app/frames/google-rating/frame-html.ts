import { isGooglePlaceId } from '@repo/data/google-place-id'

/** postMessage `type` the frame sends to the venue page (same origin only). */
export const RATING_FRAME_MESSAGE = 'sunbnb:google-rating'

/**
 * Layout of `gmp-place-details-compact` (horizontal, rating + attribution) as measured 2026-12-28:
 * 105px in Chrome, of which the top 46px is the button row (fixed-size button + padding). Text
 * metrics differ by a few px between engines (iOS Safari), so the crop applies across a height
 * range rather than at one exact value.
 */
const MIN_KNOWN_HEIGHT = 92
const MAX_KNOWN_HEIGHT = 124
const TOP_ROW_HEIGHT = 46

const LANG_PATTERN = /^[a-z]{2}$/
/** Browser API keys are URL-safe; anything else is not interpolated into the page. */
const API_KEY_PATTERN = /^[A-Za-z0-9_-]{20,100}$/

/**
 * The key the rating frame loads Maps with. Track 037: Places UI Kit must be enabled on the key's
 * Cloud project, and the project that owns the map key (and its cloud map style) is not one we
 * can administer — so the rating may use its own key. A page loads Maps once, with one key, which
 * is why the rating lives in a frame at all.
 */
export function ratingFrameKey(env: Record<string, string | undefined> = process.env): string | null {
  const key = env.NEXT_PUBLIC_GOOGLE_PLACES_UI_KIT_KEY || env.NEXT_PUBLIC_GOOGLE_MAPS_CLIENT_KEY || ''
  return API_KEY_PATTERN.test(key) ? key : null
}

/**
 * Self-contained document for the rating frame, or null when the inputs are not usable. No React:
 * the frame holds one Google web component and reports `loaded` (with its height) or `failed` to
 * the parent, which keeps the frame collapsed until `loaded`.
 */
export function buildRatingFrameHtml(placeId: unknown, lang: unknown, apiKey: string | null): string | null {
  if (!isGooglePlaceId(placeId) || !apiKey) return null
  const language = typeof lang === 'string' && LANG_PATTERN.test(lang) ? lang : 'en'
  // JSON.stringify + the validated patterns above: nothing here can close the script element.
  const config = JSON.stringify({ placeId, type: RATING_FRAME_MESSAGE })
  const src =
    `https://maps.googleapis.com/maps/api/js?key=${apiKey}&v=weekly&loading=async` +
    `&language=${language}&callback=__ratingInit`
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Google rating</title>
<style>
  html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
  body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
  #host { width: 500px; max-width: 100vw; overflow: visible; }
  gmp-place-details-compact {
    /* Leaves a strip free at the right edge for the dialog hit-test in the script below. */
    width: calc(100% - 4px);
    border: none;
    color-scheme: light;
    --gmp-mat-color-surface: transparent;
    --gmp-mat-color-on-surface: #4b5563;
    --gmp-mat-color-on-surface-variant: #6b7280;
    --gmp-mat-font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
  }
</style>
</head>
<body>
<div id="host"></div>
<script>
(function () {
  var cfg = ${config};
  var done = false;
  var host = document.getElementById('host');
  function send(state, height) {
    try { parent.postMessage({ type: cfg.type, state: state, height: height || 0 }, location.origin); } catch (e) {}
  }
  function fail() { if (!done) { done = true; send('failed'); } }
  window.gm_authFailure = fail;
  window.__ratingInit = function () {
    google.maps.importLibrary('places').then(function () {
      var el = document.createElement('gmp-place-details-compact');
      el.setAttribute('orientation', 'horizontal');
      var request = document.createElement('gmp-place-details-place-request');
      request.setAttribute('place', cfg.placeId);
      var attribution = document.createElement('gmp-place-attribution');
      attribution.setAttribute('light-scheme-color', 'gray');
      attribution.setAttribute('dark-scheme-color', 'white');
      el.append(request, document.createElement('gmp-place-rating'), attribution);
      // Google's compact element always draws a top row holding an "open in Maps" button, which
      // without a place name is an empty band above the stars. Its shadow root is closed, so the
      // only lever is to slide that row out of the frame. Guarded by the known total height: if
      // Google changes the layout we show the element whole rather than cut into the rating.
      // The count next to the stars still links to Google Maps and the attribution stays visible.
      function report() {
        if (done || dialogOpen) return;
        var full = Math.ceil(el.offsetHeight);
        var crop = full >= ${MIN_KNOWN_HEIGHT} && full <= ${MAX_KNOWN_HEIGHT} ? ${TOP_ROW_HEIGHT} : 0;
        el.style.marginTop = crop ? '-' + crop + 'px' : '0';
        send('loaded', full - crop);
      }
      // The attribution's info button opens a modal dialog inside the element. In a frame the
      // height of the rating it would be clipped to a grey sliver, so the parent stretches the
      // frame over the viewport while it is open. The dialog is in a closed shadow root; a modal
      // makes the rest of the document inert, so a point outside the element (the strip its
      // width leaves free) hit-tests to the element only while the dialog is up.
      var dialogOpen = false;
      var poll = null;
      function isDialogOpen() {
        return document.elementFromPoint(window.innerWidth - 1, 1) === el;
      }
      function check() {
        var open = isDialogOpen();
        if (open === dialogOpen) return;
        dialogOpen = open;
        if (open) {
          // The dialog paints on the element's surface colour, which is transparent for the
          // inline rating: give it a real surface while it is open.
          el.style.setProperty('--gmp-mat-color-surface', '#ffffff');
          send('dialog-open');
          if (!poll) poll = setInterval(check, 150);
        } else {
          clearInterval(poll); poll = null;
          el.style.setProperty('--gmp-mat-color-surface', 'transparent');
          host.style.transform = '';
          send('dialog-closed');
        }
      }
      function checkSoon() { setTimeout(check, 60); setTimeout(check, 300); }
      document.addEventListener('click', checkSoon, true);
      document.addEventListener('keyup', checkSoon, true);
      // The parent answers dialog-open with where the frame sat on the page, so the rating
      // stays put under the dialog's backdrop instead of jumping to the viewport corner.
      window.addEventListener('message', function (event) {
        if (event.origin !== location.origin || event.source !== parent) return;
        var d = event.data;
        if (!d || d.type !== cfg.type || d.state !== 'offset' || !dialogOpen) return;
        var x = Number(d.x), y = Number(d.y);
        if (isFinite(x) && isFinite(y)) host.style.transform = 'translate(' + x + 'px,' + y + 'px)';
      });
      el.addEventListener('gmp-load', function () {
        report();
        if (window.ResizeObserver) new ResizeObserver(report).observe(el);
      });
      el.addEventListener('gmp-error', fail);
      host.replaceChildren(el);
    }).catch(fail);
  };
  setTimeout(function () { if (!document.querySelector('gmp-place-details-compact')) fail(); }, 15000);
})();
</script>
<script async src="${src}" onerror="window.gm_authFailure && window.gm_authFailure()"></script>
</body>
</html>`
}
