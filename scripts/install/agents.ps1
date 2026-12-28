# Claude and Codex for the Windows installer and updater; dot-sourced by both.
# Each needs an adapter beside Open Terminal and is set up only when its own
# program is here (Codex also with -WithCodex, its adapter being ~400 MB).
# People sign in with those programs, never with MoreHelm. Matches the pins and
# behaviour of setup_agents in install.sh. ASCII only, for Windows PowerShell.

$ClaudeAcpVersion = '0.120.1'
$CodexAcpVersion = '2.18.0'

function Find-AgentCli([string]$Name) {
    $candidates = @()
    $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { $candidates += $command.Source }
    if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE ".local\bin\$Name.exe") }
    if ($env:APPDATA) { $candidates += (Join-Path $env:APPDATA "npm\$Name.cmd") }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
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

# Writes <root>\acp-agents.json and <root>\claude-path.txt, which windows-task.ps1
# hands to Open Terminal. Other people's entries in the JSON are kept.
function Install-Agents([string]$RootPath, [string]$Node, [switch]$WithCodex) {
    $listPath = Join-Path $RootPath 'acp-agents.json'
    $claude = Find-AgentCli 'claude'
    $codex = Find-AgentCli 'codex'
    if (-not ($claude -or $codex -or $WithCodex -or (Test-Path -LiteralPath $listPath))) { return }
    Write-Host '==> Setting up Claude and Codex'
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
        # Forward slashes: Open Terminal splits the command the way a POSIX shell does.
        $quoted = { param($path) '"' + $path.Replace('\', '/') + '"' }
        if ($claude) {
            # The adapter runs the person's own claude, so its bundled copy is left out.
            $entry = Install-Adapter $RootPath 'claude' 'claude-agent-acp' $ClaudeAcpVersion $npm @('--omit=optional')
            if ($entry) {
                $agents['claude'] = @{ name = 'Claude'; command = "$(& $quoted $Node) $(& $quoted $entry)" }
                Set-Content -LiteralPath (Join-Path $RootPath 'claude-path.txt') -Value $claude -Encoding UTF8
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
        [IO.File]::WriteAllText($listPath, ($agents | ConvertTo-Json -Compress -Depth 5))
    } catch {
        Write-Warning "Claude and Codex could not be set up ($($_.Exception.Message))"
    }
}
