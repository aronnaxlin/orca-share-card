# Orca Share Card

**A port of [Lody](https://github.com/LodyAI/Lody)'s share-card experience to [Orca](https://onorca.dev).**
Pick part of an agent conversation, get a clean PNG card, copy it or save it. Works with local sessions and sessions on a paired Orca server.

<p align="center">
  <img src="docs/demos/hero.png" alt="Three example cards showing a CSS fix, a database migration plan, and a Node.js tip" />
</p>

<p align="center">
  <a href="docs/demos/card-chat-light-shallow.png">Light chat</a> ·
  <a href="docs/demos/card-post-dark-deep-sea.png">Dark post</a> ·
  <a href="docs/demos/card-chat-dark-aurora.png">Aurora chat</a>
</p>

<details>
  <summary>See the Orca sidebar in action</summary>
  <p align="center">
    <img src="docs/demos/sidebar.png" width="720" alt="Card preview on the left and conversation search with selected messages on the right" />
  </p>
</details>

## What you get

- Follows the conversation you are looking at, including ones on a paired server
- Two sizes, light/dark cards, six backdrops
- Search your conversation and share a single exchange in one click
- Paste mode for messages older than what Orca exposes
- **Copy** or **Save As…**. Nothing else to think about

## Install

In Orca: **Settings → Plugins**, search for **Share Card**, and click Install. That's it — no build step, nothing to configure.

Or from a terminal:

```bash
orca plugin install aronnaxlin/orca-share-card
```

Requires Orca 1.4.291 or newer.

## Permissions

Share Card asks for read-only access to your current workspace and agent status (to follow what you're viewing), plus private storage and notifications. It never writes to your workspaces or launches agents.

## Credits & license

The card design (layouts, backdrops, spacing) comes from [Lody](https://github.com/LodyAI/Lody), which is Apache-2.0 licensed. This project is released under the same license, the most permissive one Lody's license allows for a derivative like this: **Apache License 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

How it works: [IMPLEMENTATION.md](IMPLEMENTATION.md).
