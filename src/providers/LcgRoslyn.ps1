param([Parameter(Mandatory=$true)][string]$Manifest)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$refs = @(Get-ChildItem -LiteralPath (Join-Path $PSHOME 'ref') -Filter '*.dll' -File | Select-Object -ExpandProperty FullName)
$refs += Join-Path $PSHOME 'Microsoft.CodeAnalysis.dll'
$refs += Join-Path $PSHOME 'Microsoft.CodeAnalysis.CSharp.dll'
# The PS host may carry .NET 11 reference assemblies alongside its own .NET
# 10-targeting Roslyn. CS1701 is the compiler's assembly unification warning
# for this trusted helper. It does not affect diagnostics on analyzed sources.
Add-Type -Path (Join-Path $PSScriptRoot 'LcgRoslyn.cs') -ReferencedAssemblies $refs -CompilerOptions '/nowarn:1701'
[LcgRoslyn]::Inspect($Manifest)
