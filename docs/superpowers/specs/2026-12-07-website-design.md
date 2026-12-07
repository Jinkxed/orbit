# Orbit's website (TOOL-295)

## Intent

The README tried to be a product page and a repo front page at once. Chad, 2026-12-07: "this would work better as a
github site where we could showcase the app instead of trying to smash it all into a readme." The site is for people
deciding whether to install Orbit and whether to trust it; the README goes back to being the repo's front page and
points at the site.

## Decided (Chad, 2026-12-07)

- **Address:** `jinkxed.github.io/orbit`, the GitHub Pages default. A custom domain can come later.
- **Pages:** Home, Features, Themes.
- **README after:** hero image, what Orbit is, download and verify, a link to the site, build from source, SECURITY.md,
  license. The tour, privacy detail and themes how-to live on the site.
- **Look:** after the most-visited sites built for open-source projects.
- **Light and dark:** both versions of the site, and every screenshot and video shot in the matching theme, "since
  that's more likely what the user wants to use."
- **How it's made:** plain HTML and CSS, no build step, Orbit's own palette and Inter.

## Calls made in building it

- **Where it lives:** `docs/site/`. The release tick counts `docs/` as docs, so site edits never cut an app release;
  only `docs/site/` is deployed (`.github/workflows/pages.yml`), so the specs and plans beside it never become pages.
- **Media is self-hosted** under `docs/site/media/`: GitHub attachment links play only inside github.com, and a
  logged-out fetch of one is a 404.
- **What goes where:** Home carries the pitch, the highlights, privacy and security, and download with signature
  verification, since trust decides the install. Features carries the tour (both videos), the supported-features table,
  where your data lives, and building from source. Themes carries a gallery of built-in color themes and the add-your-
  own how-to.
- **Theme switching:** the site follows the visitor's system setting, and a toggle in the header overrides it (kept in
  `localStorage`). Each image and video has a light and a dark source; a small script swaps them when the theme
  changes, so a visitor downloads only the set they see. Without script, the system setting still picks (`<picture>`
  media queries for stills).
- **Videos** loop muted inline, with a poster frame, as product sites do; nothing autoplays with sound.
- **Media capture** reuses the fixture preview (sample data, never Chad's), with the theme set through Orbit's own
  Appearance setting so it holds through the recordings.

## Non-goals

A docs site, a blog, analytics or any third-party script, a custom domain, and a build pipeline.

## Anti-goals

A template look; anything that loads from another origin (fonts, scripts, trackers): the privacy story the site tells
has to be true of the site itself.

## Plan

1. Shoot every still and video in dark and light, and the board in ten more color themes (fixture preview).
2. Write `docs/site/` (shared CSS and theme script, three pages, media), checked in a browser in both modes and at a
   phone width.
3. `.github/workflows/pages.yml` deploying `docs/site/` on pushes that touch it; turn Pages on for the repo with the
   workflow as its source.
4. Slim the README and point it at the site.
5. Gate, ship, then check the live site in both modes.
