$ErrorActionPreference = 'Stop'
$exe = Join-Path ([Environment]::GetFolderPath('Desktop')) 'project-graph.exe'
if (-not (Test-Path $exe)) { Write-Error "exe not found: $exe"; exit 1 }

$ext = 'HKCU:\Software\Classes\.prg'
$prog = 'HKCU:\Software\Classes\ZNotesProjectGraph'

New-Item -Force -Path $ext | Out-Null
Set-ItemProperty -Path $ext -Name '(default)' -Value 'ZNotesProjectGraph'

New-Item -Force -Path $prog | Out-Null
Set-ItemProperty -Path $prog -Name '(default)' -Value 'Project Graph'

New-Item -Force -Path "$prog\DefaultIcon" | Out-Null
Set-ItemProperty -Path "$prog\DefaultIcon" -Name '(default)' -Value "$exe,0"

New-Item -Force -Path "$prog\shell\open\command" | Out-Null
Set-ItemProperty -Path "$prog\shell\open\command" -Name '(default)' -Value ('"' + $exe + '" "%1"')

# notify Explorer of association change
Add-Type -Namespace Win32 -Name Shell32 -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, int f, IntPtr a, IntPtr b);'
[Win32.Shell32]::SHChangeNotify(0x08000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)

Write-Output "OK: .prg -> $exe"
Write-Output ("command = " + (Get-ItemProperty -Path "$prog\shell\open\command").'(default)')
Write-Output ("ext     = " + (Get-ItemProperty -Path $ext).'(default)')
