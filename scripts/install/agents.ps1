# Claude, Codex, and Gemini for the Windows installer and updater; dot-sourced by both.
# Claude and Codex each use a pinned adapter beside Open Terminal; Gemini CLI
# speaks native ACP (`gemini --acp`) directly when installed on PATH (or pinned
# @google/gemini-cli with -WithGemini). People sign in with those programs,
# never with MoreHelm. Matches the pins and behaviour of setup_agents in
# install.sh. ASCII only, for Windows PowerShell.

$ClaudeAcpVersion = '0.120.1'
$CodexAcpVersion = '2.18.0'
$GeminiCliVersion = '0.74.1'

function Find-AgentCli([string]$Name) {
    $exeCandidates = @()
    $otherCandidates = @()
    $commands = @(Get-Command $Name -CommandType Application -All -ErrorAction SilentlyContinue)
    foreach ($command in $commands) {
        if (-not $command -or -not $command.Source) { continue }
        if ($command.Source -like '*.exe') {
            $exeCandidates += $command.Source
        } else {
            $otherCandidates += $command.Source
        }
    }
    if ($env:USERPROFILE) { $exeCandidates += (Join-Path $env:USERPROFILE ".local\bin\$Name.exe") }
    if ($env:APPDATA) { $otherCandidates += (Join-Path $env:APPDATA "npm\$Name.cmd") }
    foreach ($candidate in ($exeCandidates + $otherCandidates)) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    return $null
}

# Resolves a Claude CLI path to a directly spawnable native `.exe` or Node JS
# entry point (`cli.js`). Node.js >= 18.20 refuses to spawn `.cmd`/`.bat` shims
# without a shell (CVE-2024-27980 -> EINVAL), which makes claude-agent-acp fail
# with an opaque JSON-RPC "Internal error". Returns $null rather than a `.cmd`.
function Resolve-ClaudeExecutable([string]$Candidate) {
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return $null }
    $clean = $Candidate.Trim().TrimStart([char]0xFEFF)
    if (-not $clean -or -not (Test-Path -LiteralPath $clean -PathType Leaf)) { return $null }
    if ($clean -notlike '*.cmd' -and $clean -notlike '*.bat') { return $clean }

    $shimDir = Split-Path -Parent $clean
    if ($shimDir) {
        $npmCli = Join-Path $shimDir 'node_modules\@anthropic-ai\claude-code\cli.js'
        if (Test-Path -LiteralPath $npmCli -PathType Leaf) { return $npmCli }
        try {
            $raw = [IO.File]::ReadAllText($clean)
            if ($raw.Length -gt 4096) { $raw = $raw.Substring(0, 4096) }
            $match = [regex]::Match($raw, '(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+?(?:cli\.js|claude\.exe))', 'IgnoreCase')
            if ($match.Success) {
                $rel = $match.Groups[1].Value.Replace('/', '\').TrimStart('\')
                $resolved = Join-Path $shimDir $rel
                if (Test-Path -LiteralPath $resolved -PathType Leaf) { return $resolved }
            }
        } catch {
            # Ignore unreadable shim and continue to native fallback.
        }
    }
    if ($env:USERPROFILE) {
        $nativeExe = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
        if (Test-Path -LiteralPath $nativeExe -PathType Leaf) { return $nativeExe }
    }
    return $null
}

# Returns the adapter's entry point, or $null when it could not be installed.
function Install-Adapter([string]$RootPath, [string]$Id, [string]$Package, [string]$Version, [string]$Npm, [string[]]$Extra) {
    $directory = Join-Path $RootPath "agents\$Id"
    $module = Join-Path $directory "node_modules\@agentclientprotocol\$Package"
    $entry = Join-Path $module 'dist\index.js'
    $manifest = Join-Path $module 'package.json'
    $have = $null
    if (Test-Path -LiteralPath $manifest) { $have = (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).version }
    if ($have -ne $Version) {
        # Piped to the host, so npm's output is not part of this function's result.
        & $Npm install --prefix $directory --no-audit --no-fund @Extra "@agentclientprotocol/$Package@$Version" | Out-Host
        if ($LASTEXITCODE -ne 0) { return $null }
    }
    return $entry
}

# Installs pinned @google/gemini-cli under <root>\agents\gemini when -WithGemini is requested.
function Install-GeminiCli([string]$RootPath, [string]$Version, [string]$Npm) {
    $directory = Join-Path $RootPath 'agents\gemini'
    $module = Join-Path $directory 'node_modules\@google\gemini-cli'
    $entry = Join-Path $module 'bundle\gemini.js'
    $manifest = Join-Path $module 'package.json'
    $have = $null
    if (Test-Path -LiteralPath $manifest) { $have = (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).version }
    if ($have -ne $Version) {
        & $Npm install --prefix $directory --no-audit --no-fund "@google/gemini-cli@$Version" | Out-Host
        if ($LASTEXITCODE -ne 0) { return $null }
    }
    return $entry
}

# Writes <root>\acp-agents.json and <root>\claude-path.txt, which windows-task.ps1
# hands to Open Terminal. Other people's entries in the JSON are kept.
function Install-Agents([string]$RootPath, [string]$Node, [switch]$WithCodex, [switch]$WithGemini) {
    $listPath = Join-Path $RootPath 'acp-agents.json'
    $claude = Find-AgentCli 'claude'
    $codex = Find-AgentCli 'codex'
    $gemini = Find-AgentCli 'gemini'
    if (-not (
        $claude -or $codex -or $gemini -or $WithCodex -or $WithGemini -or
        (Test-Path -LiteralPath (Join-Path $RootPath 'agents\codex')) -or
        (Test-Path -LiteralPath (Join-Path $RootPath 'agents\gemini')) -or
        (Test-Path -LiteralPath $listPath)
    )) { return }
    Write-Host '==> Setting up Claude, Codex, and Gemini'
    try {
        $npm = Join-Path (Split-Path -Parent $Node) 'npm.cmd'
        if (-not (Test-Path -LiteralPath $npm)) { throw "npm.cmd was not found next to $Node." }
        $agents = @{}
        if (Test-Path -LiteralPath $listPath) {
            $old = Get-Content -LiteralPath $listPath -Raw | ConvertFrom-Json
            foreach ($property in $old.PSObject.Properties) { $agents[$property.Name] = $property.Value }
        }
        $agents.Remove('claude')
        $agents.Remove('codex')
        $agents.Remove('gemini')
        # Forward slashes: Open Terminal splits the command the way a POSIX shell does.
        $quoted = { param($path) '"' + $path.Replace('\', '/') + '"' }
        if ($claude) {
            # The adapter runs the person's own claude, so its bundled copy is left out.
            $entry = Install-Adapter $RootPath 'claude' 'claude-agent-acp' $ClaudeAcpVersion $npm @('--omit=optional')
            if ($entry) {
                $agents['claude'] = @{ name = 'Claude'; command = "$(& $quoted $Node) $(& $quoted $entry)" }
                $claudePointer = Join-Path $RootPath 'claude-path.txt'
                $claudeExecutable = Resolve-ClaudeExecutable $claude
                if ($claudeExecutable) {
                    [IO.File]::WriteAllText($claudePointer, $claudeExecutable, (New-Object System.Text.UTF8Encoding $false))
                } elseif (Test-Path -LiteralPath $claudePointer) {
                    Remove-Item -LiteralPath $claudePointer -Force -ErrorAction SilentlyContinue
                }
            } else {
                Write-Warning 'The Claude adapter could not be installed; re-run the installer to try again.'
            }
        }
        # Once set up it stays, so a re-run without -WithCodex does not take it away.
        if ($codex -or $WithCodex -or (Test-Path -LiteralPath (Join-Path $RootPath 'agents\codex'))) {
            $entry = Install-Adapter $RootPath 'codex' 'codex-acp' $CodexAcpVersion $npm @()
            if ($entry) {
                $agents['codex'] = @{ name = 'Codex'; command = "$(& $quoted $Node) $(& $quoted $entry)" }
            } else {
                Write-Warning 'The Codex adapter could not be installed; re-run the installer to try again.'
            }
        }
        # Gemini CLI speaks native ACP (`gemini --acp`). When npm installed a
        # `.cmd` shim (e.g. %APPDATA%\npm\gemini.cmd), invoke its JS bundle
        # directly with node.exe so Open Terminal never spawns a cmd.exe wrapper.
        if ($gemini) {
            $geminiJs = if ($gemini -like '*.cmd') {
                Join-Path (Split-Path -Parent $gemini) 'node_modules\@google\gemini-cli\bundle\gemini.js'
            } else {
                $null
            }
            if ($geminiJs -and (Test-Path -LiteralPath $geminiJs -PathType Leaf)) {
                $agents['gemini'] = @{ name = 'Gemini'; command = "$(& $quoted $Node) $(& $quoted $geminiJs) --acp" }
            } else {
                $agents['gemini'] = @{ name = 'Gemini'; command = "$(& $quoted $gemini) --acp" }
            }
        } elseif ($WithGemini -or (Test-Path -LiteralPath (Join-Path $RootPath 'agents\gemini'))) {
            $entry = Install-GeminiCli $RootPath $GeminiCliVersion $npm
            if ($entry) {
                $agents['gemini'] = @{ name = 'Gemini'; command = "$(& $quoted $Node) $(& $quoted $entry) --acp" }
            } else {
                Write-Warning 'Gemini CLI could not be installed; re-run the installer to try again.'
            }
        }
        [IO.File]::WriteAllText($listPath, ($agents | ConvertTo-Json -Compress -Depth 5))
    } catch {
        Write-Warning "Claude, Codex, and Gemini could not be set up ($($_.Exception.Message))"
    }
}
