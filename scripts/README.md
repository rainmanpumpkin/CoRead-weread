# CoRead release packaging

Run `python3 scripts/package-release.py <git-ref> <new-output-directory>` with Python 3.9+ and Git 2.30+. Use a fresh directory outside the checkout with an existing parent, such as a subdirectory of `mktemp -d`. The script resolves the ref once to a full commit ID and builds from its Git objects. A branch or tag is accepted as input; use the recorded full ID to reproduce the build. The archives never use working-tree or index contents.

The output directory contains:

| File | Contents |
| --- | --- |
| `CoRead-<commit>.tar` | Git source snapshot under `CoRead-<commit>/`, with the commit ID and commit timestamp in the archive and a fixed tar umask (`0022`). |
| `CoRead-extension-<commit>.zip` | Exactly seven root files from that tar: `characters.js`, `content.js`, `manifest.json`, `page_hook.js`, `service_worker.js`, `sidebar.html`, `sidebar.js`. Entries are sorted by name, stored without compression, dated `1980-01-01 00:00:00` and assigned Unix mode `0644`. |
| `release.json` | Full source commit, extension version and Chrome ID derived from the manifest's existing key (`gkndfnopaejfmdndamfeaomfekfmkhic`). |
| `SHA256SUMS` | SHA-256 checksums of the two archives, relative to the output directory. |

The script rejects unexpected committed paths and any archive entry that differs from its Git blob. The source path policy includes `agent/.env.example`, the unchanged empty `agent/open_topics.md` template, and the empty `.gitkeep` placeholders in `receiver/books/` and `receiver/inbox/`. It excludes live `.env` files, personal profiles and notes, pairing tokens, runtime data, browser profiles and dependencies. When adding a new source path outside the allowed layout, review it before updating the policy. Review the contents of committed source and templates before distribution; a path policy cannot detect secrets embedded in approved source files.

`agent` and `receiver` are launch directories inside the extracted source tree. They import `shared/` and are marked `private` in the candidate to prevent accidental npm publication. The release artifacts are the source tar and the unpacked-extension ZIP.

## Verified baseline: `ece41a4` (extension `0.6.1`)

From the repository root:

```sh
scratch=$(mktemp -d "${TMPDIR:-/tmp}/coread-package.XXXXXXXX")
ref=ece41a4a55ae2f15018eda8648a1d3f06e1632ac
python3 scripts/package-release.py "$ref" "$scratch/first"
python3 scripts/package-release.py "$ref" "$scratch/second"
(
  set -e
  cd "$scratch/first"
  for file in "CoRead-$ref.tar" "CoRead-extension-$ref.zip" release.json SHA256SUMS; do
    cmp "$file" "../second/$file"
  done
  shasum -a 256 -c SHA256SUMS
  cat release.json
  tar -tf "CoRead-$ref.tar"
  unzip -Z -v "CoRead-extension-$ref.zip"
)
```

Both builds matched byte for byte. The tar has 50 Git files: 3 at the top level, 28 under `agent/`, 8 under `extension/`, 6 under `receiver/`, and 5 under `shared/`. It includes source and tests; the extension ZIP has only the seven runtime files listed above. Expected baseline archive SHA-256 values (verified with Git 2.50.1 and Python 3.12.14):

```text
0b5e94be31768c497c7008cf0256ad6a3b59017e8136c27ada28b10c7a3d2ed6  CoRead-ece41a4a55ae2f15018eda8648a1d3f06e1632ac.tar
f0c6400461d248148f77acf9d14bafc89f5dfdb5d37fb317ef0847625a60f2a3  CoRead-extension-ece41a4a55ae2f15018eda8648a1d3f06e1632ac.zip
```

## Candidate and public release gates

Use the [lifecycle review's release gates](../LIFECYCLE-REVIEW.md#release-and-maintenance-gates) for the candidate. Freeze its immutable source ref and repeat the byte comparison and content review above. The current candidate targets extension `0.6.2`; verify its packaged extension and receiver together in Chrome 127 and current desktop Chrome, including the stable ID, worker version, token file, tab refresh, first share and stale pairing recovery. Verify the supported Node and storage upgrade/downgrade paths and the fresh local setup. Synthetic browser and provider results have separate scope from real WeRead selection, physical IME/VoiceOver and live provider checks.

Before redistribution, confirm the complete license and copyright notice and retain upstream attribution. The baseline build verifies packaging only; it does not certify the candidate or clear public release.
