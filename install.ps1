<#
.SYNOPSIS
Install the okf-runtime Agent Skill (https://github.com/spomytkin/OKF-Runtime).

.DESCRIPTION
1. Checks for Python 3.10+ (via the py launcher or python) and git.
2. Clones (or updates) the OKF-Runtime repository to a managed location,
   unless run from inside an existing checkout, which is used as-is.
3. Links the checkout into your agent's skills directory as "okf-runtime"
   (the folder name must match the skill's frontmatter name) using a
   directory junction, which needs no administrator rights. If junction
   creation fails, it falls back to copying.
4. Verifies the install by running the CLI the way SKILL.md invokes it.

No administrator rights, no Node, no pip install: the runtime is
Python 3.10+ standard library only. Safe to re-run: re-running updates
the managed clone.

.EXAMPLE
irm https://raw.githubusercontent.com/spomytkin/OKF-Runtime/main/install.ps1 | iex

.EXAMPLE
.\install.ps1 -Agent codex

.EXAMPLE
.\install.ps1 -Dest "$HOME\.claude\skills\okf-runtime" -Copy

.PARAMETER Agent
Skills directory to install into:
  claude  $HOME\.claude\skills\okf-runtime   (default)
  codex   $env:CODEX_HOME\skills\okf-runtime (default $HOME\.codex\skills)
  agents  $HOME\.agents\skills\okf-runtime

.PARAMETER Dest
Install to this exact directory instead of -Agent's.

.PARAMETER SourceDir
Clone/update the repository here instead of the default
$env:LOCALAPPDATA\okf-runtime.

.PARAMETER RepoUrl
Repository to clone (default: the GitHub repo above).

.PARAMETER Ref
Branch or tag to install (default: main).

.PARAMETER Copy
Copy the skill instead of creating a junction.

.PARAMETER Force
Replace an existing junction/symlink that points elsewhere.
Never deletes a real directory.

.NOTES
Environment variables (parameters take precedence):
  OKF_RUNTIME_AGENT, OKF_RUNTIME_DEST, OKF_RUNTIME_SRC_DIR,
  OKF_RUNTIME_REPO_URL, OKF_RUNTIME_REF, OKF_RUNTIME_PYTHON

Uninstall: remove the junction (or copy) from the skills directory, and
optionally delete the managed clone. The script prints both paths.
Requires Windows PowerShell 5.1 or PowerShell 7+.
#>
[CmdletBinding()]
param(
    [string]$Agent,
    [string]$Dest,
    [string]$SourceDir,
    [string]$RepoUrl,
    [string]$Ref,
    [switch]$Copy,
    [switch]$Force
)

function Write-Info([string]$Message) { Write-Host $Message }
function Write-Warn([string]$Message) { Write-Warning $Message }

function Test-SkillDir([string]$Path) {
    if (-not $Path) { return $false }
    $skillFile = Join-Path $Path 'SKILL.md'
    if (-not (Test-Path -LiteralPath $skillFile -PathType Leaf)) { return $false }
    if (-not (Test-Path -LiteralPath (Join-Path $Path 'okf_runtime') -PathType Container)) { return $false }
    $match = Select-String -LiteralPath $skillFile -Pattern '^name:\s*okf-runtime\s*$' -Quiet
    return [bool]$match
}

function Normalize-Path([string]$Path) {
    if (-not $Path) { return '' }
    return [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
}

function Find-Python {
    $candidates = @()
    if ($env:OKF_RUNTIME_PYTHON) {
        $candidates += @{ Exe = $env:OKF_RUNTIME_PYTHON; Args = @() }
    } else {
        $candidates += @{ Exe = 'py'; Args = @('-3') }
        $candidates += @{ Exe = 'python'; Args = @() }
        $candidates += @{ Exe = 'python3'; Args = @() }
    }
    foreach ($cand in $candidates) {
        $cmd = Get-Command $cand.Exe -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }
        $exeArgs = @($cand.Args)
        try {
            # Also guards against the Microsoft Store stub, which prints no version.
            $version = & $cand.Exe @exeArgs -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])'
        } catch {
            continue
        }
        if ($LASTEXITCODE -ne 0) { continue }
        if ("$version" -notmatch '^(\d+)\.(\d+)\.(\d+)$') { continue }
        $major = [int]$Matches[1]; $minor = [int]$Matches[2]
        if (($major -gt 3) -or (($major -eq 3) -and ($minor -ge 10))) {
            return @{ Exe = $cand.Exe; Args = $exeArgs; Version = "$version" }
        }
        Write-Warn "$($cand.Exe) is Python $version; OKF Runtime needs 3.10 or newer."
    }
    return $null
}

function Copy-Skill([string]$From, [string]$To) {
    # robocopy exit codes 0-7 are success; 8+ is failure.
    & robocopy $From $To /E /XD .git .cache __pycache__ /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "copying the skill from $From to $To failed (robocopy exit code $LASTEXITCODE)."
    }
}

function Install-OkfRuntime {
    $skillName = 'okf-runtime'
    if (-not $Agent)     { $Agent = $env:OKF_RUNTIME_AGENT }
    if (-not $Agent)     { $Agent = 'claude' }
    if (-not $Dest)      { $Dest = $env:OKF_RUNTIME_DEST }
    if (-not $SourceDir) { $SourceDir = $env:OKF_RUNTIME_SRC_DIR }
    if (-not $RepoUrl)   { $RepoUrl = $env:OKF_RUNTIME_REPO_URL }
    if (-not $RepoUrl)   { $RepoUrl = 'https://github.com/spomytkin/OKF-Runtime.git' }
    if (-not $Ref)       { $Ref = $env:OKF_RUNTIME_REF }
    if (-not $Ref)       { $Ref = 'main' }

    if (-not $HOME) { throw 'HOME is not set; cannot determine install locations.' }

    $python = Find-Python
    if (-not $python) {
        throw ("Python 3.10 or newer not found. Install it from " +
               "https://www.python.org/downloads/ (tick 'Add python.exe to PATH'), " +
               "then re-run this installer. Or set OKF_RUNTIME_PYTHON to a " +
               "Python 3.10+ interpreter.")
    }
    Write-Info "Python: $($python.Version) (via $($python.Exe))"
    $haveGit = [bool](Get-Command git -ErrorAction SilentlyContinue)

    # Destination
    if (-not $Dest) {
        switch ($Agent) {
            'claude' { $Dest = Join-Path $HOME ".claude\skills\$skillName" }
            'codex' {
                $codexHome = $env:CODEX_HOME
                if (-not $codexHome) { $codexHome = Join-Path $HOME '.codex' }
                $Dest = Join-Path $codexHome "skills\$skillName"
            }
            'agents' { $Dest = Join-Path $HOME ".agents\skills\$skillName" }
            default { throw "unknown -Agent '$Agent' (expected: claude, codex, agents; or use -Dest DIR)" }
        }
    }
    if ((Split-Path -Leaf $Dest) -ne $skillName) {
        Write-Warn "destination folder is not named '$skillName'; some agents require the folder name to match the skill name."
    }

    # Source: run from inside a checkout? Use it as-is, never modify it.
    $managed = $false
    if ($SourceDir) {
        $managed = $true
    } elseif ($PSScriptRoot -and (Test-SkillDir $PSScriptRoot)) {
        $SourceDir = $PSScriptRoot
        Write-Info "Using existing checkout: $SourceDir (left unmodified)"
    } elseif ((Test-Path -LiteralPath (Join-Path $Dest '.git')) -and (Test-SkillDir $Dest) -and
              -not ((Get-Item -LiteralPath $Dest -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        $SourceDir = $Dest
        $managed = $true
        Write-Info "Found existing install (checkout) at: $Dest"
    } else {
        $base = $env:LOCALAPPDATA
        if (-not $base) { $base = Join-Path $HOME 'AppData\Local' }
        $SourceDir = Join-Path $base $skillName
        $managed = $true
    }

    if ($managed) {
        if (-not $haveGit) {
            throw ("git not found. Install Git for Windows from " +
                   "https://git-scm.com/download/win, then re-run this installer.")
        }
        if (Test-Path -LiteralPath (Join-Path $SourceDir '.git')) {
            if (-not (Test-SkillDir $SourceDir)) {
                throw "$SourceDir is a git checkout but not the okf-runtime skill; refusing to touch it. Use -SourceDir to pick another location."
            }
            Write-Info "Updating $SourceDir ..."
            $dirty = & git -C $SourceDir status --porcelain
            if ($dirty) {
                Write-Warn "$SourceDir has local changes; skipping update and installing the current state."
            } else {
                & git -C $SourceDir fetch --quiet origin $Ref
                if ($LASTEXITCODE -ne 0) {
                    Write-Warn "could not fetch from origin (offline?); installing the current state of $SourceDir."
                } else {
                    & git -C $SourceDir checkout --quiet $Ref
                    if ($LASTEXITCODE -ne 0) {
                        Write-Warn "could not check out '$Ref' in $SourceDir; installing the current state."
                    } else {
                        & git -C $SourceDir pull --quiet --ff-only origin $Ref
                        if ($LASTEXITCODE -ne 0) {
                            Write-Warn "could not fast-forward $SourceDir to origin/$Ref; installing the current state."
                        }
                    }
                }
            }
        } elseif ((Test-Path -LiteralPath $SourceDir) -and
                  (Get-ChildItem -LiteralPath $SourceDir -Force | Select-Object -First 1)) {
            throw "$SourceDir already exists and is not a git checkout; refusing to overwrite it. Move it aside or use -SourceDir DIR."
        } else {
            Write-Info "Cloning $RepoUrl ($Ref) to $SourceDir ..."
            $parent = Split-Path -Parent $SourceDir
            if ($parent -and -not (Test-Path -LiteralPath $parent)) {
                New-Item -ItemType Directory -Force -Path $parent | Out-Null
            }
            & git clone --quiet --branch $Ref $RepoUrl $SourceDir
            if ($LASTEXITCODE -ne 0) {
                throw 'git clone failed. Check the repository URL/ref and your network connection.'
            }
        }
    }

    if (-not (Test-SkillDir $SourceDir)) {
        throw "$SourceDir does not look like the okf-runtime skill (SKILL.md with name: $skillName plus okf_runtime\ expected)."
    }

    # Install into the skills directory
    $destItem = Get-Item -LiteralPath $Dest -Force -ErrorAction SilentlyContinue
    $samePlace = (Normalize-Path $Dest) -ieq (Normalize-Path $SourceDir)
    if ($samePlace -and $destItem) {
        Write-Info "Skill already in place at: $Dest"
    } elseif ($destItem -and ($destItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        $target = @($destItem.Target)[0]
        if ((Normalize-Path "$target") -ieq (Normalize-Path $SourceDir)) {
            Write-Info "Link already in place: $Dest -> $SourceDir"
        } elseif ($Force) {
            Write-Info "Replacing link $Dest (was -> $target)"
            # Delete the link itself only, never its target.
            [System.IO.Directory]::Delete($Dest, $false)
            if ($Copy) {
                Copy-Skill $SourceDir $Dest
            } else {
                New-Item -ItemType Junction -Path $Dest -Target $SourceDir | Out-Null
            }
        } else {
            throw "$Dest is a link to $target, not to $SourceDir. Re-run with -Force to replace the link, or use -Dest DIR."
        }
    } elseif ($destItem -and $destItem.PSIsContainer) {
        $children = Get-ChildItem -LiteralPath $Dest -Force | Select-Object -First 1
        if (-not $children) {
            [System.IO.Directory]::Delete($Dest, $false)
            $destItem = $null
        } elseif ($Copy -and (Test-SkillDir $Dest)) {
            Write-Info "Refreshing copied skill at: $Dest"
            Copy-Skill $SourceDir $Dest
            $destItem = Get-Item -LiteralPath $Dest -Force
        } else {
            throw "$Dest already exists and is not empty; refusing to overwrite it. Move it aside, or install elsewhere with -Dest DIR."
        }
        if (-not $destItem) {
            $parent = Split-Path -Parent $Dest
            if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
            if ($Copy) {
                Copy-Skill $SourceDir $Dest
                Write-Info "Copied skill to: $Dest"
            } else {
                New-Item -ItemType Junction -Path $Dest -Target $SourceDir | Out-Null
                Write-Info "Linked skill: $Dest -> $SourceDir"
            }
        }
    } elseif ($destItem) {
        throw "$Dest already exists and is not a directory; refusing to overwrite it."
    } else {
        $parent = Split-Path -Parent $Dest
        if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        if ($Copy) {
            Copy-Skill $SourceDir $Dest
            Write-Info "Copied skill to: $Dest"
        } else {
            try {
                New-Item -ItemType Junction -Path $Dest -Target $SourceDir | Out-Null
                Write-Info "Linked skill: $Dest -> $SourceDir"
            } catch {
                Write-Warn "could not create a junction ($($_.Exception.Message)); copying instead."
                Copy-Skill $SourceDir $Dest
                Write-Info "Copied skill to: $Dest"
            }
        }
    }

    # Verify, exactly the way SKILL.md invokes the CLI
    Write-Info "Verifying: (cd $Dest; $($python.Exe) -B -m okf_runtime.cli --root tests\fixtures\samples bundle-info)"
    Push-Location $Dest
    try {
        $pythonArgs = @($python.Args)
        $verifyOut = & $python.Exe @pythonArgs -B -m okf_runtime.cli --root tests\fixtures\samples bundle-info
        $verifyCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($verifyCode -ne 0) {
        throw "verification failed: the CLI did not run from $Dest. See INSTALL.md troubleshooting."
    }
    $verifyOut | Select-Object -First 8 | ForEach-Object { Write-Info "$_" }
    Write-Info 'Verification OK.'

    Write-Info ''
    Write-Info 'okf-runtime skill installed:'
    Write-Info "  Skill directory: $Dest"
    Write-Info "  Source checkout: $SourceDir"
    Write-Info ''
    Write-Info 'Next steps:'
    Write-Info '  1. Restart your agent (or start a new session) so it discovers the skill.'
    Write-Info '  2. Ask it to use OKF Runtime on a bundle, e.g. "catalog the OKF bundle in .\my-bundle".'
    Write-Info ''
    Write-Info 'Update later by re-running this installer.'
    Write-Info 'Uninstall:'
    if ($Copy) {
        Write-Info "  Remove-Item -Recurse -Force `"$Dest`""
    } else {
        Write-Info "  rmdir `"$Dest`"   # removes the junction only, not the checkout"
    }
    if ($managed) {
        Write-Info "  Remove-Item -Recurse -Force `"$SourceDir`"   # optional: remove the managed clone"
    } else {
        Write-Info "  (your checkout at $SourceDir is yours; the installer never modifies it)"
    }
}

Install-OkfRuntime
