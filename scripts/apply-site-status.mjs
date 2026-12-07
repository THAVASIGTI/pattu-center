/**
 * Takes the site down, and puts it back up.
 *
 * ──────────────────────────────────────────────────────────────────────────
 *  TO PUT THE SITE BACK: set SITE_DISABLED to false, rebuild, commit, push.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * This runs after `next build`, as part of `npm run build`, so it applies
 * locally and in CI without anybody remembering an extra command.
 *
 * WHY IT IS A POST-BUILD STEP AND NOT A FLAG IN THE APP. The site is a
 * static export on GitHub Pages: there is no server, so there is nothing
 * that can answer a request with a status code or a redirect. The only way
 * to make a path show something else is for the file at that path to BE
 * something else. So when the site is disabled every .html file the export
 * produced, all 29 of them, is overwritten with the same short document.
 * That covers every page, every branch page, the console, and 404.html,
 * which is what Pages serves for a path that has no file at all. There is
 * no route left that can render the site, because no route still contains
 * it.
 *
 * Doing it this way also means the disabled page carries none of the site:
 * no stylesheet, no framework runtime, no fonts. It is about 1 KB of HTML
 * that looks like a service returning an error, which is the point.
 *
 * WHAT IT DOES NOT DO is delete the images and scripts under out/. They are
 * still reachable by their own URLs, and they are thousands of files, so
 * removing them would make an enormous commit and an equally enormous one
 * to undo. Nobody types an image URL. If the site needs to be gone rather
 * than closed, that is a different job: empty the repo's Pages branch.
 */

import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

/* ------------------------------------------------------------------ */
/* The switch                                                          */
/* ------------------------------------------------------------------ */

/** true takes the site down. false builds and deploys it as normal. */
const SITE_DISABLED = true;

/** The body of the error, exactly as it should read. */
const ERROR_CODE = "OptInRequired";
const ERROR_MESSAGE = "Service Disabled";

/* The export, and the file that tells the deploy workflow which of the two
   states it is looking at. Without the marker the workflow's base-path and
   canonical checks would fail a disabled build and nothing would deploy. */
const OUT = path.resolve(process.cwd(), "out");
const MARKER = path.join(OUT, ".site-disabled");

/* ------------------------------------------------------------------ */
/* The document                                                        */
/* ------------------------------------------------------------------ */

/**
 * A fresh request id on every refresh.
 *
 * The id has to change per view, and a static file cannot do that on its
 * own, so it is written by the page. crypto.randomUUID is the one-liner and
 * needs a secure context, which https gives it; getRandomValues is the
 * fallback and is everywhere. The bit fiddling is what makes it a v4
 * rather than 16 random bytes: version nibble 4, variant bits 10.
 *
 * The script sits immediately after the id it replaces so it runs while the
 * page is still parsing. The id already in the HTML is generated at build
 * time, so the document is complete and well formed with JavaScript off; it
 * is simply the same id for everyone until the script replaces it.
 */
const SCRIPT = `(function(){var c=window.crypto||window.msCrypto,i,b,h,n;
if(!c)return;
if(c.randomUUID){i=c.randomUUID();}
else if(c.getRandomValues){b=new Uint8Array(16);c.getRandomValues(b);
b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;h=[];
for(n=0;n<256;n++)h[n]=(n+256).toString(16).slice(1);
i=h[b[0]]+h[b[1]]+h[b[2]]+h[b[3]]+"-"+h[b[4]]+h[b[5]]+"-"+h[b[6]]+h[b[7]]+"-"+h[b[8]]+h[b[9]]+"-"+h[b[10]]+h[b[11]]+h[b[12]]+h[b[13]]+h[b[14]]+h[b[15]];}
if(i)document.getElementById("rid").textContent=i;})();`;

/**
 * The page.
 *
 * Styled to read as a raw response rather than as a page: monospace at the
 * size a browser uses for a plain text document, black on white, an 8px
 * margin. color-scheme is pinned to light so a browser in dark mode does
 * not invert it into something that looks designed.
 *
 * noindex matters more than it looks. Without it a crawler that calls
 * during the outage records "Service Disabled" as what this domain says,
 * and that is what shows in search results afterwards.
 */
function disabledPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${ERROR_MESSAGE}</title>
<style>
html{color-scheme:light}
body{margin:8px;background:#fff;color:#000}
pre{margin:0;font-family:monospace;font-size:13px;line-height:normal;white-space:pre-wrap;word-wrap:break-word}
</style>
</head>
<body>
<pre>&lt;?xml version="1.0" encoding="UTF-8"?&gt;
&lt;Response&gt;
  &lt;Errors&gt;
    &lt;Error&gt;
      &lt;Code&gt;${ERROR_CODE}&lt;/Code&gt;
      &lt;Message&gt;${ERROR_MESSAGE}&lt;/Message&gt;
    &lt;/Error&gt;
  &lt;/Errors&gt;
  &lt;RequestID&gt;<span id="rid">${randomUUID()}</span>&lt;/RequestID&gt;
&lt;/Response&gt;</pre>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

/* ------------------------------------------------------------------ */
/* Doing it                                                            */
/* ------------------------------------------------------------------ */

/**
 * Everything under out/ that holds a copy of a page, at any depth.
 *
 * Two kinds. The .html files are the pages themselves. The .txt files are
 * the React payloads the framework fetches when a visitor clicks a link
 * instead of loading a fresh page, and they are easy to forget: each one
 * holds the full text of a page, and sits at a guessable URL next to it.
 * Replacing about/index.html while leaving about/index.txt readable would
 * take the site down for people and leave it up for anybody who looked.
 *
 * They are matched by name rather than by extension, so that a robots.txt
 * or any other real text file added to public/ later is not swept up with
 * them. Next names them index.txt, or __next.<segment>.txt.
 */
async function pageFiles(dir) {
  const html = [];
  const payloads = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = await pageFiles(full);
      html.push(...inner.html);
      payloads.push(...inner.payloads);
    } else if (entry.name.endsWith(".html")) {
      html.push(full);
    } else if (entry.name === "index.txt" || entry.name.startsWith("__next.")) {
      payloads.push(full);
    }
  }
  return { html, payloads };
}

const { html: files, payloads } = await pageFiles(OUT);

if (!SITE_DISABLED) {
  /* next build regenerates every page, so the files are already the real
     site by the time this runs. Only the marker needs clearing, and if a
     disabled build was never deployed there will not even be one. */
  await rm(MARKER, { force: true });

  /* Cheap insurance against the opposite mistake: shipping the live site
     while believing it is down, or shipping a half-rewritten export. */
  const stale = [];
  for (const file of files) {
    if ((await readFile(file, "utf8")).includes(ERROR_CODE)) stale.push(file);
  }
  if (stale.length) {
    console.error(`site-status: ${stale.length} page(s) still hold the disabled response:`);
    for (const f of stale) console.error(`  ${path.relative(OUT, f)}`);
    process.exit(1);
  }

  console.log(`site-status: live, ${files.length} pages, ${payloads.length} payloads`);
} else {
  for (const file of files) await writeFile(file, disabledPage(), "utf8");

  /* The payloads are deleted rather than overwritten. Nothing requests them
     any more, because no page left in the export can navigate; and a path
     with no file behind it is served 404.html by Pages, which is now this
     same response. Deleting is therefore both the smaller change and the
     one that actually removes the text. The next build writes them back. */
  for (const file of payloads) await rm(file, { force: true });

  await writeFile(MARKER, `${ERROR_CODE}\n`, "utf8");

  console.log(`site-status: DISABLED, ${files.length} pages replaced, ${payloads.length} payloads removed`);
  console.log(`site-status: code "${ERROR_CODE}", message "${ERROR_MESSAGE}"`);
  console.log("site-status: set SITE_DISABLED to false in this file to put it back");
}
