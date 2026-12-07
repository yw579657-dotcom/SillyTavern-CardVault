# Card Vault — hot/cold character card storage for SillyTavern

Move the cards you rarely use out of `characters/` into a separate cold vault, browse them on a cover wall inside the
character panel, preview their content, and pull them back with one click. **Cards in the vault are not loaded by
SillyTavern at all** — they never enter the character list, the disk cache, or the refresh path.

> Community extension, not an official SillyTavern project. Chinese docs: [README.md](README.md).

---

## Why

`/api/characters/all` reads metadata of every top-level `.png` in `characters/` (~2 ms each), so the list gets slower
with every card you add. A real measurement on a 1993-card library:

| Metric | Before | After (683 hot / 1310 cold) |
|---|---|---|
| Median character-list response | 3.80 s | **2.19 s** |
| List payload size | — | **−77%** |
| Daily backup size | full | **−694 MB** |

⚠ To be precise: this saves **refresh time, cold-start time, backup size and tidiness — not RAM.** SillyTavern does
not keep card bodies in memory when `useDiskCache` hits, so process memory is roughly unchanged.

Rule of thumb: worth it above ~1000 cards; pointless with a few hundred.

---

## Features

- Two vaults in one panel: a 🗄 button in the character-management button row.
- Two-way moves (freeze / thaw) from card buttons; thawing updates the character list **without a page reload**.
- Batch scan of "never chatted" cards with a preview (count, size, names) before anything moves.
- Click a cover to preview card text: description, personality, scenario, first message, examples, system prompt,
  post-history, author notes, tags, alternate greetings, world-info entry names. Read-only — no files, index or
  chat are touched.
- One-click open chat from either vault.
- 200×300 JPEG thumbnails cached on disk and in the browser (1 day); a 12.4 MB card becomes **15.3 KB**.
- Search matches the displayed card name only, IME-aware.
- Sort options adapt per vault (cold: added-time / name / size; hot: name / recently added / recently chatted).
- Per-account isolation: every SillyTavern account gets its own vault.
- **Zero third-party dependencies** — single-file backend (~35 KB) using only `node:fs`, `node:path`, `node:zlib`.

---

## Install

> ⚠ **Frontend and backend are two separate steps.**
> SillyTavern's "Install extension" only installs the **frontend** (the cover wall in your browser). The backend is a
> single file you must copy by hand, then enable and restart. Installing only the frontend does not error out — the
> panel just opens with an empty list.

### 1. Frontend — install from inside SillyTavern

Extensions → Install extension → paste:

```
https://github.com/yw579657-dotcom/SillyTavern-CardVault
```

Reload the page. Manual install also works: copy `manifest.json`, `index.js`, `style.css` into
`<SillyTavern>/public/scripts/extensions/third-party/<any-name>/` (any name, but exactly one level under
`third-party/` — `index.js` resolves `../../../../script.js`).

### 2. Backend — one command

```bash
curl -fsSL https://raw.githubusercontent.com/yw579657-dotcom/SillyTavern-CardVault/main/install.sh \
  | bash -s -- /path/to/SillyTavern
```

It backs up `config.yaml`, sets `enableServerPlugins` / `enableUserAccounts` to true, downloads the backend to
`plugins/card-vault/index.mjs`, restarts SillyTavern and self-checks (401/403 = route registered, 404 = not loaded).
Docker: add `--docker <container>` (the tavern directory must be a mounted volume). Dry run: `--dry-run`.

The backend directory name **must** be `card-vault` (plugin id and API prefix are fixed at
`/api/plugins/card-vault`).

### 3. Enable two flags (already done by the script)

`config.yaml`:

```yaml
enableServerPlugins: true    # required
enableUserAccounts: true     # required: per-account vaults come from req.user.profile.handle
```

### 4. Restart

Restart SillyTavern (the backend is not hot-reloaded; the port takes a dozen seconds to come back), then reload the
page. A 🗄 icon appears at the right end of the character-management button row.

Optional: `CARD_VAULT_ROOT` overrides the vault root (default `D:/card-vault` on Windows, `/opt/card-vault` elsewhere).

---

## Upgrade / rollback / uninstall

- **Frontend**: pull the update from the extension panel, then reload the page. Upstream SillyTavern serves `public/`
  files with `maxAge` **0**; only if you patched `express.static` yourself (e.g. `maxAge: '1d'`) do you need Ctrl+F5
  after a pull, otherwise phones may show the old file for up to a day.
- **Backend**: re-run the one-command installer (or re-download `backend/index.mjs`), then restart SillyTavern.
- **Rollback**: put the old `index.mjs` / old frontend back and restart. Vault data is plain files + JSON, so moving
  between versions never loses cards.
- **Uninstall**: thaw every card first, confirm the character list and chats open, then delete both directories.

---

## Layout

```
<CARD_VAULT_ROOT>/users/<handle>/
        cold/  thumbs/  vault-index.json  vault-log.jsonl
```

The vault is **not a backup** — it lives on the same disk as the hot library. Back up the whole account directory if
you want safety.

---

## API

Prefix `/api/plugins/card-vault`, login required: `GET /status`, `GET /list`, `GET /thumb`, `GET /card`,
`POST /freeze`, `POST /thaw`, `POST /scan-unplayed`.

---

## Known limits

- Vault cards do not appear in the native character list; find them through this panel.
- Don't freeze the card you are currently chatting with.
- Thumbnails use the host's `pngjs` / `jpeg-js`; if unavailable the original image is served (slower, still works).
- Previews list world-info entry **names** only.
- Tested on SillyTavern **1.19.0**, Node 18+.

---

## License

MIT — see [LICENSE](LICENSE). Character cards and their contents belong to their respective authors.
