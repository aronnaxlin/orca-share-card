# AGENTS.md

Instructions for coding agents working in this repository.

## What this is

Share Card — an Orca plugin (trusted-worker + sandboxed-ui panel) that renders
Orca agent conversations as shareable PNG cards. Card template design is
adapted from Lody's open-source share-card implementation (Apache-2.0, see
NOTICE).

## Release rules — read before tagging anything

**Never tag a commit whose `orca-plugin.json` version does not match the tag.**

1. Bump `version` in `orca-plugin.json` AND `PLUGIN_VERSION` in `src/worker.ts`
   to the new version first (keep them identical).
2. Commit, then tag that exact commit: `git tag -a vX.Y.Z -m "..."`.
3. Push: `git push origin main vX.Y.Z`.
4. Create the GitHub Release **after** the tag is on the remote
   (`gh release create vX.Y.Z --latest --title ... --notes ...`).

Why this is strict:

- Orca's catalog lockfile (`releases.lock.json` in the community catalog) is an
  append-only, first-seen-wins record: a version is locked with the commit and
  content hash it was first listed with, and **a moved tag is refused**. If you
  tag before bumping the manifest, that version number is burned forever
  (v0.2.2 was wasted this way — its manifest still said 0.2.1).
- The community catalog sweep lists whatever ref it finds; an entry pointing at
  a tag that does not exist yet breaks every install from the marketplace
  ("Couldn't fetch this Git revision") until the tag lands. Submit listings
  and push tags before (or at the same time as) asking anyone to install.

**Docs-only changes do not get a version bump or release.** Editing README,
AGENTS.md or comments goes straight to `main` — versions are for plugin
changes users install. (A version burn is just as wasteful on docs as a moved
tag.)

## Update flow for users

`orca plugin update <plugin-key>` moves git installs to the newest version
tag. Approval is kept when the update adds no new access.

## House style

- Validate before delivering: `orca plugin validate . --json`,
  `orca plugin test . --json`, `orca plugin check . --json` — all must pass.
- Never bump capabilities or add host calls without asking the owner; consent
  is bound to an exact fingerprint.
- Do not publish to a catalog without the owner's say-so.
