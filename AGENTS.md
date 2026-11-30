# janustsen.com

Janus's static personal site, served by Cloudflare Pages from `dist/`. Brief: BRIEF.md.

## Run and test

- `npm ci` installs the one dev dependency used by the verification script.
- `npm test` drives both pages in a real browser; `npm run lint` checks syntax and stale asset stamps.
- After editing the stylesheet, scripts or drawings, run `npm run stamp` and commit the updated HTML.

## Prove a change

- `.agents/skills/verify-janus-site` on phone and desktop widths. The live site is the final proof.

## Shipping

- Open a pull request. Capy agents merge only on a founder's explicit word for that PR and never enable auto-merge. A founder's own firstmate keeps the merge policy he set for it.
- Done means proven: drive the change through the verify skill above, diff against a real reference where one exists, and check it live after deploy. Green CI is not done. Full rules: the dev-flow and verify-by-proof skills in cadelen/agent-skills.
- Held for a founder's word: DB migrations, sign-in or security changes, payments, anything destructive, and any contact with people outside the founders.
