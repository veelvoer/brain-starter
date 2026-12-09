# Brain starter

A starting point for a personal second brain: an Obsidian-style vault with rules for AI assistants, plus a small web editor and MCP server to read and propose changes to it.

## Contents
- `vault/`: folder structure, templates, and the rules AIs follow (`00_System/CLAUDE.md`).
- `server/`: the web editor and MCP server (Node.js). Secrets come from environment variables only, never from files in the repo.

## Setup
1. Copy `vault/` to where you keep notes. Open it in Obsidian or any Markdown editor.
2. Fill in `INDEX.md` and add your own notes. Keep personal information out of any shared copy.
3. To run the server, set the environment variables used in `server/` (see the top of `server.js`), for example `VAULT`, `PUBLIC_URL`, `BRAIN_PASSWORD_HASH`, `BRAIN_SESSION_SECRET`. Then run `node server.js`.
4. Put it behind HTTPS (for example Caddy) before exposing it outside your own machine.

## Notes
- Do not commit `.env` files or real credentials.
- Update the `your-domain.example` placeholder in `vault/00_System/CLAUDE.md` to your own URL.
