/**
 * The authorization server's two human pages (POD-6318): the consent screen
 * and the error page. Server-rendered, no script, no external resources, in
 * Podium's paper palette.
 *
 * Every value from a client (its name, its URLs) is escaped. The consent form
 * posts to its own URL with a CSRF token; the page's CSP allows that form, and
 * the redirect it leads to, only towards this origin and the client's
 * registered redirect URI (Chrome applies `form-action` to the redirects that
 * follow a submission).
 */

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const STYLE = `
:root{--paper:#f2f1ed;--card:#fbfaf7;--ink:#1d1c19;--dim:#5f5b52;--rule:#d8d4ca;--bronze:#7a6134;--bisque:#d9b477;--deny:#ebe8e1}
@media (prefers-color-scheme:dark){:root{--paper:#16150f;--card:#1f1d17;--ink:#f2f1ed;--dim:#b3ad9f;--rule:#38342b;--bronze:#d9b477;--bisque:#d9b477;--deny:#2a2720}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--paper);color:var(--ink);font:16px/1.5 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px 16px}
main{width:100%;max-width:440px;background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:28px 28px 24px}
.eyebrow{font:500 12px/1 "Geist Mono",ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;color:var(--bronze);margin:0 0 14px}
h1{font-size:22px;line-height:1.25;letter-spacing:-.01em;margin:0 0 12px}
p{margin:0 0 12px;color:var(--dim)}
p strong{color:var(--ink);font-weight:600}
.facts{margin:16px 0 20px;padding:0;list-style:none;border-top:1px solid var(--rule)}
.facts li{display:flex;justify-content:space-between;gap:16px;padding:9px 0;border-bottom:1px solid var(--rule);font-size:14px}
.facts span:first-child{color:var(--dim)}
.facts span:last-child{text-align:right;overflow-wrap:anywhere}
.actions{display:flex;gap:10px;justify-content:flex-end}
button{font:inherit;font-weight:600;border-radius:9px;padding:10px 18px;border:1px solid var(--rule);cursor:pointer}
button[value=allow]{background:var(--ink);color:var(--paper);border-color:var(--ink)}
button[value=deny]{background:var(--deny);color:var(--ink)}
.fine{font-size:13px;margin-top:16px}
`

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`
}

/** The CSP for a page: nothing but its own inline style, and its form targets. */
export function pageCsp(formAction: string[] = []): string {
  const targets = formAction.length > 0 ? `'self' ${formAction.join(' ')}` : `'none'`
  return `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action ${targets}`
}

export interface ConsentView {
  /** The assistant, as the client names itself (`client_name`). */
  clientName: string
  clientId: string
  /** The Podium host the assistant will reach (the issuer's host). */
  host: string
  /** Who receives task summaries: the assistant's vendor. */
  vendor: string
  /** Where the browser returns to (the client's registered redirect URI). */
  redirectHost: string
  csrfToken: string
  action: string
}

export function renderConsentPage(view: ConsentView): string {
  const name = escapeHtml(view.clientName)
  const host = escapeHtml(view.host)
  const vendor = escapeHtml(view.vendor)
  return page(
    `Connect ${view.clientName} to Podium`,
    `<p class="eyebrow">Connect an assistant</p>
<h1>${name} wants to hand coding tasks to Podium on ${host}</h1>
<p>Its tasks are filed as sub-issues of a <strong>${name}</strong> issue in Podium and start right away on your machines. Landing a change still waits for you in Podium.</p>
<p>Task summaries will be shared with <strong>${vendor}</strong>.</p>
<ul class="facts">
<li><span>Assistant</span><span>${name}</span></li>
<li><span>Client</span><span>${escapeHtml(view.clientId)}</span></li>
<li><span>Returns to</span><span>${escapeHtml(view.redirectHost)}</span></li>
</ul>
<form method="post" action="${escapeHtml(view.action)}">
<input type="hidden" name="csrf" value="${escapeHtml(view.csrfToken)}">
<div class="actions">
<button type="submit" name="decision" value="deny">Deny</button>
<button type="submit" name="decision" value="allow" autofocus>Allow</button>
</div>
</form>
<p class="fine">Change which repos it may use, or disconnect it, in Settings → Connections. Closing the ${name} issue pauses it.</p>`,
  )
}

export function renderErrorPage(message: string): string {
  return page(
    'Podium could not connect the assistant',
    `<p class="eyebrow">Connect an assistant</p>
<h1>Podium could not connect the assistant</h1>
<p>${escapeHtml(message)}</p>
<p class="fine">Start the connection again from your assistant. If this keeps happening, check that you are signed in to Podium.</p>`,
  )
}
