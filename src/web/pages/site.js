import { BRAND } from '../../brand.js';
import { html, raw } from '../html.js';

const logo = html`<a class="logo" href="/"><img src="/assets/icon.svg" alt="" width="30" height="30" />${BRAND}</a>`;

const topBar = (signedIn, minimal) =>
  html`<header class="top ${minimal ? 'minimal' : 'wide'}">
    ${logo}
    <nav>
      ${minimal
        ? ''
        : html` <a href="/#how" class="extra">How it works</a>
            <a href="/#suppliers" class="extra">For suppliers</a>
            <a href="/#questions" class="extra">Questions</a>`}
      ${minimal && !signedIn
        ? ''
        : signedIn
          ? html`<a class="btn" href="/admin">Open your dashboard</a>`
          : html`<a href="/login">Log in</a><a class="btn" href="/signup">Sign up free</a>`}
    </nav>
  </header>`;

const footer = html`<footer class="bottom">
  <div class="wide">
    <p>${logo}</p>
    <nav><a href="/signup">Create free account</a><a href="/login">Log in</a><a href="/privacy">Privacy</a></nav>
    <p class="small">
      Shopify is a trademark of Shopify Inc. WhatsApp is a trademark of WhatsApp LLC. ${BRAND} is independent and is not run or endorsed by
      either.
    </p>
  </div>
</footer>`;

/** The public pages: landing, sign-up, log-in and privacy (`minimal`: without menu and footer). The dashboard has its own layout (html.js). */
export function sitePage({ title, description, body, signedIn = false, minimal = false, script }) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        ${description
          ? html`<meta name="description" content="${description}" />
              <meta property="og:title" content="${title}" />
              <meta property="og:description" content="${description}" />
              <meta property="og:type" content="website" />`
          : html`<meta name="robots" content="noindex" />`}
        <meta name="theme-color" content="#ffffff" />
        <link rel="icon" href="/assets/icon.svg" type="image/svg+xml" />
        <link rel="preload" href="/assets/fonts/archivo.woff2" as="font" type="font/woff2" crossorigin />
        <link rel="stylesheet" href="/assets/fonts.css" />
        <link rel="stylesheet" href="/assets/site.css" />
        ${script ? raw(`<script src="/assets/${script}" defer></script>`) : ''}
      </head>
      <body>
        ${topBar(signedIn, minimal)} ${body} ${minimal ? '' : footer}
      </body>
    </html>`.value;
}
