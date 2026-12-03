# Battle Ledger

A fast, offline-capable single-page app for tracking Pokémon Showdown VGC replays and planning matchups.

- **Reports:** game-by-game log with filters, Bo3 sets, usage and win rates, lead pairs, matchup stats against every opposing Pokémon, and move usage.
- **Game Plans:** save opposing archetypes, write plans (lead, back, notes, reference replays), and see your real record with each plan from your replays.
- **Fast and offline:** replays are parsed once in the browser and stored in IndexedDB. Filters recompute in milliseconds, and the whole app works without a connection after the first load.

Report design is modelled on PASRS by Bauerdad and v0Lt, and the planner on SPAMS by SableyeVGC.

## Run locally
    python3 -m http.server 8931 --bind 127.0.0.1
    # open http://localhost:8931

## Files
- `core.js`: replay parser, paste parser, filters, stats and Bo3 grouping (pure JS, no DOM).
- `app.js`: UI, IndexedDB storage, fetch queue, game planner.
- `sw.js`: offline cache for the app shell and sprites.
