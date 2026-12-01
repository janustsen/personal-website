# janustsen.com

Janus's static personal site, served by Cloudflare Pages from `dist/`. Brief: BRIEF.md.

## Run and test

- `npm ci` installs the one dev dependency used by the verification script.
- `npm test` drives both pages in a real browser; `npm run lint` checks syntax and stale asset stamps.
- After editing the stylesheet, scripts or drawings, run `npm run stamp` and commit the updated HTML.

## Prove a change

- `.agents/skills/verify-janus-site` on phone and desktop widths. The live site is the final proof.
