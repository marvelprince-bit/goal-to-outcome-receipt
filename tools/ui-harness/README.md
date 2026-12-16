UI harness (local only, not part of the Forge app)

Runs the real built UI against the real resolver handlers with FAKE Jira issues, so the screens can be checked
without Forge. It proves the UI and handlers work together. It does not prove anything about Forge or live Jira.

1. Copy vite.harness.config.js into forge-app/static/frontend, run: npx vite build --config ./vite.harness.config.js, then delete the copy.
2. node server.mjs   (serves on port 8765)
3. python3 e2e.py    (needs playwright and a Chrome; writes screenshots and a proof file)
The paths inside these files point at /tmp/harness and /home/claude. Adjust them for your machine.
