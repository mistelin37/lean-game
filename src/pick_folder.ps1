Add-Type -AssemblyName System.Windows.Forms
$dll = Join-Path (Split-Path $PSScriptRoot -Parent) 'bin\modern_folder_picker.dll'
$asm = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($dll))
$type = $asm.GetType('ModernFolderPicker')
$path = $type.GetMethod('Pick').Invoke($null, @('Select Lean or Mathlib folder'))
if ($path) { Write-Output $path }