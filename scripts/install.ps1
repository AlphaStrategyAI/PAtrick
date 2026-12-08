param(
    [string]$Version,
    [string]$Repo = 'PatrickFeng1024/PAtrick',
    [string]$InstallDir = "$env:USERPROFILE\.patrick\app",
    [string]$DataDir = "$env:USERPROFILE\.patrick\local",
    [ValidateSet('auto', 'cn', 'official')]
    [string]$Mirror = 'auto',
    [string]$FromLocal,
    [switch]$DryRun,
    [Alias('h')][switch]$Help
)

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false # Check native exit codes explicitly on PS 5.1 and 7.

if ($Help -or ($args -contains '--help')) {
    @'
PAtrick Windows x64 安装器 (PowerShell 5.1+)
  .\install.ps1 [-Version v1.2.3] [-Repo owner/repo] [-InstallDir PATH]
               [-DataDir PATH] [-Mirror auto|cn|official] [-FromLocal PATH] [-DryRun]
  默认从最新 GitHub Release 安装；没有 Windows ZIP 时从源码构建。
  -FromLocal 指定本地源码目录，不查找 Release。 -DryRun 只显示安装计划。
  -Help / --help 显示此帮助。
'@
    return
}
if ($args.Count -ne 0) { throw "未知参数：$args。请使用 -Help。" }
if ($env:OS -ne 'Windows_NT') { throw '此安装脚本仅用于 Windows。macOS / Linux 请使用 install.sh。' }
if ($Repo -notmatch '^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*$') { throw '请用 owner/repo 格式指定 -Repo。' }
if ($Version -and $Version -notmatch '^v?[0-9][0-9A-Za-z.+-]*$') { throw '版本格式无效，例如 v1.2.3。' }
$tag = if ($Version -and $Version -notmatch '^v') { "v$Version" } else { $Version }
$nodeVersion = '26.13.0'
$nodeName = "node-v$nodeVersion-win-x64"
$nodeOfficial = "https://nodejs.org/dist/v$nodeVersion"
$nodeMirror = "https://npmmirror.com/mirrors/node/v$nodeVersion"

function Get-FullFilePath([string]$Path) {
    $absolute = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    return [IO.Path]::GetFullPath($absolute).TrimEnd('\')
}
function Test-Within([string]$Path, [string]$Parent) {
    return $Path.Equals($Parent, [StringComparison]::OrdinalIgnoreCase) -or
        $Path.StartsWith("$Parent\", [StringComparison]::OrdinalIgnoreCase)
}
function Assert-NotLinked([string]$Path) {
    # Do not replace a tree through an existing junction or symbolic link.
    for ($p = $Path; $p; $p = [IO.Path]::GetDirectoryName($p)) {
        $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "请使用非链接目录：$p"
        }
    }
}
function Receive-File([string]$Url, [string]$Destination, [switch]$AllowMissing) {
    Write-Host "下载 $Url"
    try {
        Invoke-WebRequest -UseBasicParsing -UserAgent 'PAtrick-Installer' -Uri $Url -OutFile $Destination -TimeoutSec 180 | Out-Null
    } catch {
        $response = $_.Exception.Response
        if ($AllowMissing -and $response -and [int]$response.StatusCode -eq 404) { return $false }
        throw
    }
    if ((Get-Item -LiteralPath $Destination).Length -eq 0) { throw "下载文件为空：$Url" }
    return $true
}
function Assert-Sha256([string]$Archive, [string]$Manifest, [string]$Name) {
    $pattern = '^([0-9a-fA-F]{64})[ \t]+\*?' + [regex]::Escape($Name) + '[ \t]*$'
    $hashes = @(foreach ($line in [IO.File]::ReadAllLines($Manifest)) {
        if ($line -cmatch $pattern) { $Matches[1] }
    })
    if ($hashes.Count -ne 1) { throw "找不到唯一的 SHA-256 校验值：$Name" }
    if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ine $hashes[0]) {
        throw "SHA-256 校验失败：$Name。已停止安装。"
    }
}
function Find-AppRoot([string]$Folder, [string]$Entry) {
    if ([IO.File]::Exists((Join-Path $Folder $Entry))) { return $Folder }
    $found = @(Get-ChildItem -LiteralPath $Folder -Directory | Where-Object {
        [IO.File]::Exists((Join-Path $_.FullName $Entry))
    })
    if ($found.Count -ne 1) { throw "压缩包不包含预期的目录结构（$Entry）。" }
    return $found[0].FullName
}
function Add-UserPath([string]$Folder) {
    # Preserve existing entries (and unexpanded references such as %USERPROFILE%).
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try {
        $old = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        foreach ($entry in ($old -split ';')) {
            $expanded = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"')).TrimEnd('\')
            if ($expanded -ieq $Folder) { return }
        }
        $newPath = if ($old) { $old.TrimEnd(';') + ';' + $Folder } else { $Folder }
        if ($newPath.Length -ge 32767) { throw '用户 PATH 已过长。' }
        $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { 'ExpandString' }
        $key.SetValue('Path', $newPath, $kind)
        # Notify Explorer of the change (the registry call preserves the original value type).
        if (-not ('PAtrick.PatrickEnvironment' -as [type])) {
            Add-Type -Name PatrickEnvironment -Namespace PAtrick -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr window, int msg, System.IntPtr wParam, string lParam, int flags, int timeout, out System.IntPtr result);
'@
        }
        $result = [IntPtr]::Zero
        [void][PAtrick.PatrickEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [IntPtr]::Zero, 'Environment', 2, 2000, [ref]$result)
    } finally {
        $key.Dispose()
    }
}

$InstallDir = Get-FullFilePath $InstallDir
$DataDir = Get-FullFilePath $DataDir
$profileDir = Get-FullFilePath $env:USERPROFILE
$binFallback = Join-Path $profileDir '.patrick\bin'
$windowsApps = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps' }
if ($FromLocal) { $FromLocal = Get-FullFilePath $FromLocal }
foreach ($folder in @($InstallDir, $DataDir, $binFallback, $windowsApps)) {
    if ($folder -and ($folder -match '[%"\r\n;]' -or $folder -match '^[A-Za-z]:$')) {
        throw "请选择有效的非根目录，路径不能含有百分号、引号或分号：$folder"
    }
}
if (Test-Within $profileDir $InstallDir) { throw '安装目录不能包含整个用户目录。' }
foreach ($protected in @($DataDir, $FromLocal, $binFallback, $windowsApps)) {
    if ($protected -and ((Test-Within $protected $InstallDir) -or (Test-Within $InstallDir $protected))) {
        throw "安装目录不能与此目录重叠：$protected"
    }
}
if ($DryRun) {
    $source = if ($FromLocal) { $FromLocal } elseif ($tag) { "$Repo ($tag)" } else { "$Repo (latest / main)" }
    Write-Host "[预演] 来源：$source；镜像：$Mirror；应用：$InstallDir；数据：$DataDir"
    Write-Host '[预演] 不下载文件，不修改 PATH 或桌面。'
    return
}
Assert-NotLinked $InstallDir
$marker = '.patrick-windows-install'
if ((Test-Path -LiteralPath $InstallDir) -and -not [IO.File]::Exists((Join-Path $InstallDir $marker))) {
    throw "为保护原有文件，不覆盖非本脚本创建的目录：$InstallDir。请另选 -InstallDir。"
}
if ($FromLocal -and -not [IO.File]::Exists((Join-Path $FromLocal 'scripts\install-deps.mjs'))) {
    throw "-FromLocal 请指向完整的 PAtrick 源码目录：$FromLocal"
}
if ("$InstallDir\$DataDir\" -match '(?i)[\\/](OneDrive[^\\/]*|Dropbox|Google Drive|iCloudDrive|坚果云|同步空间)[\\/]') {
    Write-Warning '检测到云同步路径；建议改用本机非同步目录。'
}

[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($InstallDir))
$work = "$InstallDir.stage-$([Guid]::NewGuid().ToString('N'))"
[void][IO.Directory]::CreateDirectory($work)
$archive = Join-Path $work 'download.zip'
$manifest = Join-Path $work 'SHA256SUMS.txt'
$unpacked = Join-Path $work 'app'
$backup = "$work.previous"
$standalone = $false
try {
    if (-not $FromLocal) {
        $releaseBase = "https://api.github.com/repos/$Repo/releases"
        $releaseUrl = if ($tag) { "$releaseBase/tags/$tag" } else { "$releaseBase/latest" }
        $metadata = Join-Path $work 'release.json'
        if (Receive-File $releaseUrl $metadata -AllowMissing) {
            $release = [IO.File]::ReadAllText($metadata) | ConvertFrom-Json
            $releaseTag = [string]$release.tag_name
            if ($releaseTag -notmatch '^v?[0-9][0-9A-Za-z.+-]*$') { throw 'GitHub Release 版本格式无效。' }
            $asset = 'PAtrick-' + ($releaseTag -creplace '^v', '') + '-windows-x64.zip'
            if (@($release.assets | Where-Object { $_.name -ceq $asset }).Count -eq 1) {
                $downloadBase = "https://github.com/$Repo/releases/download/$releaseTag"
                if (Receive-File "$downloadBase/$asset" $archive -AllowMissing) {
                    [void](Receive-File "$downloadBase/SHA256SUMS.txt" $manifest)
                    Assert-Sha256 $archive $manifest $asset
                    Expand-Archive -LiteralPath $archive -DestinationPath $unpacked
                    $app = Find-AppRoot $unpacked 'server.mjs'
                    foreach ($file in @('node\node.exe', 'web\dist\index.html', 'scripts\patrick-cli.mjs')) {
                        if (-not [IO.File]::Exists((Join-Path $app $file))) { throw "发行包缺少 $file。" }
                    }
                    $standalone = $true
                }
            }
        }
    }

    if (-not $standalone) {
        if ($FromLocal) {
            & robocopy.exe $FromLocal $unpacked /E /XJ /SL /R:1 /W:1 /NFL /NDL /NJH /NJS /XD .git node_modules dist .patrick /XF .env '.env.*'
            if ($LASTEXITCODE -ge 8 -or $LASTEXITCODE -lt 0) { throw "复制本地源码失败（robocopy $LASTEXITCODE）。" }
        } else {
            Write-Host '没有找到对应的 Windows Release ZIP，将下载源码并本机构建。'
            $ref = if ($tag) { "tags/$tag" } else { 'heads/main' }
            if ($Mirror -eq 'cn') {
                [void](Receive-File "https://codeload.github.com/$Repo/zip/refs/$ref" $archive)
            } else {
                try { [void](Receive-File "https://github.com/$Repo/archive/refs/$ref.zip" $archive) }
                catch {
                    if ($Mirror -ne 'auto') { throw }
                    [void](Receive-File "https://codeload.github.com/$Repo/zip/refs/$ref" $archive)
                }
            }
            Expand-Archive -LiteralPath $archive -DestinationPath $unpacked
        }
        $app = Find-AppRoot $unpacked 'scripts\install-deps.mjs'
        # Even when using the mirror, only the official Node checksums are accepted.
        [void](Receive-File "$nodeOfficial/SHASUMS256.txt" $manifest)
        if ($Mirror -eq 'cn') {
            [void](Receive-File "$nodeMirror/$nodeName.zip" $archive)
        } else {
            try { [void](Receive-File "$nodeOfficial/$nodeName.zip" $archive) }
            catch {
                if ($Mirror -ne 'auto') { throw }
                [void](Receive-File "$nodeMirror/$nodeName.zip" $archive)
            }
        }
        Assert-Sha256 $archive $manifest "$nodeName.zip"
        Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $work 'runtime')
        [IO.Directory]::Move((Join-Path $work "runtime\$nodeName"), (Join-Path $app 'node'))
    }

    $nodeExe = Join-Path $app 'node\node.exe'
    & $nodeExe -e "require('node:sqlite')"
    if ($LASTEXITCODE -ne 0) { throw "便携 Node.js 无法运行（退出码 $LASTEXITCODE）。" }
    if (-not $standalone) {
        $bundle = Join-Path $work 'standalone'
        Push-Location -LiteralPath $app
        $savedPath = $env:Path
        $savedWebDist = $env:PATRICK_WEB_DIST
        try {
            $env:Path = "$(Join-Path $app 'node');$savedPath"
            $env:PATRICK_WEB_DIST = $null
            # Node's Windows spawn cannot directly run npm.cmd. Invoke npm's JS entry instead.
            & $nodeExe 'node\node_modules\npm\bin\npm-cli.js' ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "依赖安装失败（npm $LASTEXITCODE）。" }
            & $nodeExe 'scripts\install-deps.mjs' --skip-npm --skip-hub --rebuild --data-dir $DataDir
            if ($LASTEXITCODE -ne 0) { throw "Web 工作台构建失败（退出码 $LASTEXITCODE）。" }
            # Package before moving: Windows npm workspace junctions point at the staging tree.
            & $nodeExe 'scripts\build-standalone.mjs' --stage-dir $bundle --skip-web-build
            if ($LASTEXITCODE -ne 0) { throw "应用打包失败（退出码 $LASTEXITCODE）。" }
            [void][IO.Directory]::CreateDirectory((Join-Path $bundle 'node'))
            [IO.File]::Copy($nodeExe, (Join-Path $bundle 'node\node.exe'))
            [IO.File]::Copy((Join-Path $app 'node\LICENSE'), (Join-Path $bundle 'node\LICENSE'))
            $batch = Join-Path $app 'scripts\start-patrick.bat'
            if ([IO.File]::Exists($batch)) { [IO.File]::Copy($batch, (Join-Path $bundle 'start-patrick.bat')) }
        } finally {
            $env:Path = $savedPath
            $env:PATRICK_WEB_DIST = $savedWebDist
            Pop-Location
        }
        $app = $bundle
    }

    [void][IO.Directory]::CreateDirectory($DataDir)
    [IO.File]::WriteAllText((Join-Path $app $marker), 'PAtrick')
    if ([IO.Directory]::Exists($InstallDir)) { [IO.Directory]::Move($InstallDir, $backup) }
    try { [IO.Directory]::Move($app, $InstallDir) }
    catch {
        if ([IO.Directory]::Exists($backup)) { [IO.Directory]::Move($backup, $InstallDir) }
        throw
    }
    if ([IO.Directory]::Exists($backup)) {
        try { [IO.Directory]::Delete($backup, $true) }
        catch { Write-Warning "无法清理旧应用目录：$backup" }
    }
} finally {
    try { [IO.Directory]::Delete($work, $true) }
    catch { Write-Warning "无法清理临时目录：$work" }
}

$launcher = @"
@echo off
rem PAtrick Windows installer launcher
setlocal DisableDelayedExpansion
for /f "tokens=2 delims=:" %%P in ('chcp') do set "PATRICK_OLD_CP=%%P"
chcp 65001 >nul
set "PATRICK_DATA_DIR=$DataDir"
set "PATRICK_APP_DIR=$InstallDir"
if not defined PATRICK_PROFILE set "PATRICK_PROFILE=local"
if not defined PATRICK_AUTO_PORT set "PATRICK_AUTO_PORT=1"
pushd "%PATRICK_APP_DIR%" || goto failed
if "%~1"=="" goto start_default
if /i "%~1"=="start" goto start_args
"node\node.exe" "scripts\patrick-cli.mjs" %*
goto done
:start_default
"node\node.exe" "scripts\patrick-cli.mjs" start --open --no-auto-install
goto done
:start_args
"node\node.exe" "scripts\patrick-cli.mjs" %* --no-auto-install
:done
set "PATRICK_EXIT_CODE=%ERRORLEVEL%"
popd
goto finish
:failed
set "PATRICK_EXIT_CODE=1"
:finish
if defined PATRICK_OLD_CP chcp %PATRICK_OLD_CP% >nul
exit /b %PATRICK_EXIT_CODE%
"@
$launcher = ($launcher -replace '\r?\n', "`r`n") + "`r`n"
$binCandidates = @($binFallback)
if ($windowsApps -and [IO.Directory]::Exists($windowsApps)) { $binCandidates = @($windowsApps, $binFallback) }
$cmdPath = $null
foreach ($binDir in $binCandidates) {
    try {
        [void][IO.Directory]::CreateDirectory($binDir)
        $candidate = Join-Path $binDir 'patrick.cmd'
        if ([IO.File]::Exists($candidate) -and -not [IO.File]::ReadAllText($candidate).Contains('rem PAtrick Windows installer launcher')) {
            throw "已有同名命令：$candidate"
        }
        [System.IO.File]::WriteAllText($candidate, $launcher, [System.Text.UTF8Encoding]::new($false))
        $cmdPath = $candidate
        break
    } catch { Write-Warning "无法在 $binDir 注册命令：$_" }
}
if (-not $cmdPath) { throw "应用已安装到 $InstallDir，但无法创建 patrick.cmd。" }
try { Add-UserPath $binDir }
catch { Write-Warning "未能添加用户 PATH；可直接运行 $cmdPath。$_" }

try {
    $desktop = [Environment]::GetFolderPath('Desktop')
    if (-not $desktop -or -not (Test-Path -LiteralPath $desktop -PathType Container)) { throw '找不到桌面目录。' }
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $desktop 'PAtrick.lnk'))
    $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $shortcut.Arguments = '/d /v:off /c ""' + $cmdPath + '" start --open || pause"'
    $shortcut.WorkingDirectory = $InstallDir
    $shortcut.Description = 'PAtrick local workbench'
    $shortcut.Save()
} catch { Write-Warning "无法创建桌面快捷方式：$_" }
Write-Host "安装完成！双击桌面上的 PAtrick，或在新终端运行 patrick start --open。命令位置：$cmdPath"
