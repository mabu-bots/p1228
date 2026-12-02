# p1228

Five Discord bots — **星燈 (Seitō)**, its backstage counterpart
**影縫 (Kagenui)**, the official-site notification bot **月結
(Tsuyu)**, **言ノ葉 (Kotonoha)**, and **紡言 (Tsumugi)** — that run
the Yonagi Discord server: server administration and community
features (split between the front-facing 星燈 and a backstage
automation bot), site notifications, plus two independent
read-aloud (text-to-speech) bots.

[日本語版 README](README.ja.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/mabu-bots/p1228/actions/workflows/ci.yml/badge.svg)](https://github.com/mabu-bots/p1228/actions/workflows/ci.yml)

> **Status: Running in production (cut over on 2026-12-02).**
> This repository is a from-scratch re-implementation of p1228 in a
> single TypeScript codebase. It replaced the previous implementation
> (a Go gateway plus TypeScript workers) on the production server on
> 2026-12-02; see [DESIGN.md](DESIGN.md) for the plan, the
> feature-parity spec, and what is still undecided. The version
> numbering restarts at v0.1.0 for the rebuild.

## The bots

| Bot | Role |
|---|---|
| 星燈 (general) | Front-facing bot: server feature and administration commands, role panels, a points economy (daily fortune, lottery, role shop), tickets, the Tsukigakure support rooms, and an `/ai` command backed by a local LLM |
| 影縫 (backstage) | Backstage automation (no commands): welcome/goodbye messages, auto-roles, message rewards, sticky reposting, temporary voice channels, audit logs |
| 月結 (tsuyu) | Official-site integration (notifications only, no commands): posts new site join applications and contact submissions to the staff channel |
| 言ノ葉 (read_aloud_a) | Read-aloud bot with its own voice session: joins a voice channel and reads text-channel messages aloud via a VOICEVOX-compatible engine |
| 紡言 (read_aloud_b) | A second, independent read-aloud bot (same code, separate process and voice session) |

## Architecture

- **Single TypeScript codebase** (Node.js ≥ 22, discord.js). One entry
  point starts any or all of the four bots; shared modules (database
  layer, presence cycle, voice helpers) are used by all of them. The
  previous split into a Go gateway and TypeScript workers is gone —
  each bot now connects to Discord directly with its own token.
- **SQLite storage** via better-sqlite3. The rebuild reads the
  existing production database as-is (schema migrations 001–004,
  25 application tables); no data conversion is performed.
- **Presence cycle**: all bots show a minute-granularity "Playing"
  presence alternating between uptime and the current JST time,
  phase-aligned to the wall clock and sent 200 ms ahead of each minute
  boundary (measured propagation delay), exactly as the previous
  implementation did.

Feature parity with the previous implementation is the acceptance
bar: 24 top-level slash commands (18 for 星燈 incl. 25 subcommands,
3 each for the read-aloud bots), the presence spec above, and the
existing database contents (points balances, shop purchases, settings,
dictionaries). On top of parity, the read-aloud bots gained settings,
dictionary and speaker commands (/config, /guild-config, /dictionary,
/speakers; 7 commands each, 32 in total) so they can be operated
end-to-end from Discord.

## Requirements

- Node.js 22 or later
- Four Discord applications (one bot user per bot)
- For read-aloud: a VOICEVOX ENGINE compatible HTTP API
- For `/ai`: a llama.cpp llama-server (OpenAI-compatible API)

## Setup

```bash
npm ci
cp .env.example .env   # fill in the four bot tokens
npm run build
npm start              # all bots; or: node dist/src/index.js general
```

A bot whose token is not set is reported clearly and skipped; the
process exits normally instead of crash-looping.

## Operations

The bots run as one systemd unit per bot, and scheduled jobs run as
systemd timers independent of the bot processes (unit definitions,
scripts, and the production cutover procedure in
[deploy/](deploy/README.md)):
daily SQLite backup (03:50 UTC), daily log archive (03:20 UTC,
90-day retention), and a storage monitor every 10 minutes that only
notifies and never deletes automatically.

## Development

This repository follows the family's unified development workflow:
issue first, branch `<type>/<issue-number>-<slug>`, pull request with
`Closes #<number>`, "Rebase and merge". See
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT — see [LICENSE](LICENSE).
