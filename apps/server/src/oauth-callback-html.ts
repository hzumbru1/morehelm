/**
 * Self-contained offline HTML response shown when a browser lands on
 * `GET /api/oauth-connectors/callback` without a session cookie on that origin
 * (for example, after switching from a Tailscale URL to a Cloudflare Tunnel).
 */
export const OAUTH_CALLBACK_UNAUTHORIZED_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Sign in required — MoreHelm</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #161616; color: #f4f4f4; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
  main { max-width: 460px; background: #202020; border: 1px solid #393939; padding: 24px; }
  h1 { margin: 0 0 10px; font-size: 18px; }
  p { margin: 0 0 14px; color: #c6c6c6; line-height: 1.5; font-size: 14px; }
  a { display: inline-block; background: #42be65; color: #0c0c0c; text-decoration: none; font-weight: 600; padding: 10px 14px; font-size: 14px; }
</style>
</head>
<body>
<main>
  <h1>Sign in on this address first</h1>
  <p>MoreHelm received your app authorization callback on this public URL, but this browser is not signed in here yet (for example, if you started connecting from another address or your session expired).</p>
  <p>Open MoreHelm on this address, sign in, and click <strong>Connect</strong> again.</p>
  <a href="/">Open MoreHelm &amp; sign in</a>
</main>
</body>
</html>`
