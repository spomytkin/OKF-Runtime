# Installing the okf-runtime skill

OKF Runtime is an [Agent Skill](https://agentskills.io): this repository is
the skill package (`SKILL.md` at the root, `name: okf-runtime`), and the
runtime itself is Python. Installing means placing this repository in your
agent's skills directory under the folder name **`okf-runtime`** — the
folder name must match the skill name.

**Prerequisites:** Python 3.10 or newer and git. That's all — the runtime
uses only the Python standard library, so there is no `pip install` step,
and **no Node.js is required**.

This page installs the *skill* (this repository, including `SKILL.md`).
The runtime alone also publishes to PyPI as `okf-runtime`
(`pip install okf-runtime`, or `uvx okf-runtime ...` with no install;
first publish lands via the `pypi-publish` workflow dispatch). The
PyPI wheel deliberately excludes `SKILL.md` and `references/` — the
skill installs from this repository, not from site-packages.

## Recommended: install script

The install script checks your Python and git, clones (or updates) this
repository to a managed location, links it into your agent's skills
directory, and verifies the result by running the CLI. It needs no
administrator rights, never deletes an existing non-empty directory, and
is safe to re-run — re-running is how you update.

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/spomytkin/OKF-Runtime/main/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/spomytkin/OKF-Runtime/main/install.ps1 | iex
```

By default this installs for Claude Code
(`~/.claude/skills/okf-runtime`, on Windows
`%USERPROFILE%\.claude\skills\okf-runtime`). Other agents:
`--agent codex` / `-Agent codex` installs into
`${CODEX_HOME:-~/.codex}/skills/okf-runtime`, and `--agent agents` /
`-Agent agents` into `~/.agents/skills/okf-runtime`. The managed clone
lives in `${XDG_DATA_HOME:-~/.local/share}/okf-runtime` (Windows:
`%LOCALAPPDATA%\okf-runtime`), and the skills-directory entry is a
symlink (Windows: a directory junction, which needs no administrator
rights; if junction creation fails, the Windows installer falls back to
copying).

> Status note: `install.sh` is tested end-to-end. `install.ps1` is new
> and has not yet had a verification run on a real Windows machine; if
> it misbehaves, the manual install below is the fallback, and a bug
> report with the output is welcome.

Prefer to read the script first, or need options? Clone, then run it:

```bash
git clone https://github.com/spomytkin/OKF-Runtime.git
cd OKF-Runtime
./install.sh --help
./install.sh --agent codex        # or: --agent agents, --dest DIR, --copy
```

```powershell
git clone https://github.com/spomytkin/OKF-Runtime.git
cd OKF-Runtime
.\install.ps1 -Agent codex        # or: -Dest DIR, -Copy
```

Run from inside a checkout, the script installs that checkout as-is and
does not modify it. Other options: `--source-dir` / `-SourceDir` (where
the managed clone lives), `--ref` / `-Ref` (branch or tag, default
`main`), `--repo-url` / `-RepoUrl`, and `--force` / `-Force` (replace a
symlink/junction that points somewhere else — it never deletes a real
directory). The same settings are available as environment variables
(flags/parameters take precedence): `OKF_RUNTIME_AGENT`,
`OKF_RUNTIME_DEST`, `OKF_RUNTIME_SRC_DIR`, `OKF_RUNTIME_REPO_URL`,
`OKF_RUNTIME_REF`, and `OKF_RUNTIME_PYTHON` (interpreter override).
Run `./install.sh --help` or `Get-Help .\install.ps1` for the full list.

After installing, restart your agent (or start a new session) so it
discovers the skill.

## Manual install

Clone the repository directly into your agent's skills directory, naming
the folder `okf-runtime`:

```bash
git clone https://github.com/spomytkin/OKF-Runtime.git ~/.claude/skills/okf-runtime
```

Update later with `git -C ~/.claude/skills/okf-runtime pull`. (Re-running
the install script also detects and updates this layout.)

## Alternative: `npx skills`

If you already have Node.js, the `skills` CLI can install the skill:

```bash
npx skills add spomytkin/OKF-Runtime
```

This is only an installer shortcut — the skill itself still runs on
Python 3.10+, and Node is not needed for anything else.

## Verify the installation

From the installed skill directory, run the CLI exactly the way
`SKILL.md` tells the agent to:

```bash
cd ~/.claude/skills/okf-runtime
python3 -B -m okf_runtime.cli --root tests/fixtures/samples bundle-info
```

(On Windows, use `py -3` or `python` instead of `python3`.) You should
get a JSON report about the sample bundle. The install script already
runs this check for you.

## Update

Re-run the install script (or `git pull` in a manual checkout). The
managed clone is fetched and fast-forwarded to the requested ref
(`main` by default); if it has local changes, or the fetch fails
(offline), the script leaves it as-is, warns, and installs the current
state.

## Uninstall

Remove the entry from the skills directory, and optionally the managed
clone (the installer prints both paths when it finishes):

```bash
rm ~/.claude/skills/okf-runtime        # symlink only; the clone remains
rm -rf ~/.local/share/okf-runtime      # optional: the managed clone
```

```powershell
rmdir "$HOME\.claude\skills\okf-runtime"                        # junction only
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\okf-runtime"    # optional clone
```

If you installed with `--copy` / `-Copy`, delete the copied directory
instead (`rm -rf` / `Remove-Item -Recurse -Force`).

## Troubleshooting

- **"Python 3.10 or newer is required / not found"** — install Python
  from <https://www.python.org/downloads/>. On Windows, tick *Add
  python.exe to PATH* during setup; the installer also tries the `py`
  launcher. If you have several Pythons, point `OKF_RUNTIME_PYTHON` at
  the right interpreter.
- **"git not found"** — install git from <https://git-scm.com/downloads>
  (Windows: Git for Windows), then re-run the installer.
- **"already exists and is not empty; refusing to overwrite"** — the
  installer never deletes an existing directory. Move the old folder
  aside, or install elsewhere with `--dest DIR` / `-Dest DIR`.
- **The agent doesn't see the skill** — restart the agent or start a new
  session, and check the folder is named exactly `okf-runtime` inside
  the skills directory your agent actually reads (see `--agent` /
  `-Agent` above).
- **`No module named okf_runtime`** — the CLI is invoked from the skill
  directory (`python -B -m okf_runtime.cli ...` with the skill folder as
  the working directory), as `SKILL.md` specifies. Running it from
  elsewhere needs the package installed (`pip install -e .` in the
  checkout, which also provides the `okf` command).
- **Windows: "running scripts is disabled on this system"** — when
  running the cloned `install.ps1` file, allow it for the current
  session first: `Set-ExecutionPolicy -Scope Process Bypass`. The
  `irm ... | iex` one-liner is not affected.
- **Windows: junction creation failed** — the installer falls back to
  copying the skill automatically; updates then refresh the copy when
  you re-run it with `-Copy`.
