# Speaks each line of the script with an installed Windows OneCore voice.
param([Parameter(Mandatory)][string]$Script, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$synth = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::new()
$lines = Get-Content -LiteralPath $Script -Raw | ConvertFrom-Json
foreach ($line in $lines) {
  $voice = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices |
    Where-Object DisplayName -eq "Microsoft $($line.voice)"
  if (-not $voice) { throw "missing voice $($line.voice)" }
  $synth.Voice = $voice
  $operation = $synth.SynthesizeTextToStreamAsync($line.text)
  $stream = $asTask.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream]).Invoke($null, @($operation)).Result
  $file = [System.IO.File]::Create((Join-Path $Out "$($line.name).wav"))
  [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream).CopyTo($file)
  $file.Close()
}
