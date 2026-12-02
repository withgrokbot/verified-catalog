// Human-readable status page. /health stays the machine JSON {ok, version}.
import { chromePage, esc } from "./chrome.js";

export function statusHtml(origin, { ok, version } = {}) {
  const up = ok === true;
  const ver = esc(version || "");
  return chromePage({
    title: "Status · 402xAgent",
    desc: "402xAgent service status. The same liveness data as GET /health.",
    canonical: origin + "/status",
    main: `<div class="pg-hero">
<p class="pg-crumb"><a href="/">Home</a> / Status</p>
<h1>Status</h1>
<p class="pg-lead">This page reads the same liveness data as <a href="/health"><code>GET /health</code></a>, which remains the machine-readable JSON endpoint.</p>
</div>
<div class="pg-body">
<p><strong>${up ? "All systems up." : "The service is not reporting as up."}</strong></p>
<p>Version <code>${ver}</code>. Health: <code>ok: ${up ? "true" : "false"}</code>.</p>
</div>`,
  });
}
