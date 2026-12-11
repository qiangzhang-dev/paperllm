param(
    [string]$NodeSdk = (Join-Path $env:LOCALAPPDATA ("node-gyp\Cache\" + (node -p "process.versions.node"))),
    [ValidateSet("x64","arm64")][string]$Arch = (node -p process.arch)
)
$ErrorActionPreference = 'Stop'
$programFilesX86 = [Environment]::GetFolderPath('ProgramFilesX86')
$locator = Join-Path $programFilesX86 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $locator -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw "Install Visual Studio C++ Build Tools to rebuild the native addon." }
$msvc = (Get-ChildItem -Directory -LiteralPath (Join-Path $vs 'VC\Tools\MSVC') | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1).FullName
$kit = Join-Path $programFilesX86 'Windows Kits\10'
$sdkVersion = (Get-ChildItem -Directory -LiteralPath (Join-Path $kit 'Include') | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1).Name
$compiler = Join-Path $msvc "bin\Hostx64\$Arch"
$output = New-Item -Force -ItemType Directory -Path (Join-Path $PSScriptRoot "bin\$Arch")
$intermediate = New-Item -ItemType Directory -Force -Path (Join-Path ([IO.Path]::GetTempPath()) ("paperdesk-native-" + [guid]::NewGuid().ToString('N')))
$oldPath = $env:Path
try {
    $env:Path = "$compiler;$oldPath"
    $options = @('/nologo','/LD','/MD','/O2','/Brepro','/std:c17','/DNAPI_VERSION=8',
        "/I$NodeSdk\include\node", "/I$msvc\include", "/I$kit\Include\$sdkVersion\um",
        "/I$kit\Include\$sdkVersion\ucrt", "/I$kit\Include\$sdkVersion\shared",
        "/Fo$($intermediate.FullName)\", (Join-Path $PSScriptRoot 'native.c'), '/link','/Brepro',
        "/OUT:$($output.FullName)\paperdesk.node", "/IMPLIB:$($intermediate.FullName)\paperdesk.lib",
        "/LIBPATH:$msvc\lib\$Arch", "/LIBPATH:$kit\Lib\$sdkVersion\um\$Arch", "/LIBPATH:$kit\Lib\$sdkVersion\ucrt\$Arch",
        (Join-Path $NodeSdk "$Arch\node.lib"), 'kernel32.lib', 'advapi32.lib')
    & (Join-Path $compiler 'cl.exe') @options
    if ($LASTEXITCODE) { throw "Native addon build failed ($LASTEXITCODE)" }
} finally {
    $env:Path = $oldPath
    Get-ChildItem -LiteralPath $intermediate.FullName -File | Remove-Item
    Remove-Item -LiteralPath $intermediate.FullName
}
