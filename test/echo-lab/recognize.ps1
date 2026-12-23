# Dictates each WAV file with the installed Windows recognizer; prints JSON.
param([Parameter(Mandatory)][string]$List)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new([System.Globalization.CultureInfo]'en-US')
$engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
$texts = [ordered]@{}
foreach ($file in Get-Content -LiteralPath $List) {
  $engine.SetInputToWaveFile($file)
  $words = @()
  while ($true) {
    # Recognize throws once the file's audio is used up.
    try { $result = $engine.Recognize() } catch [System.InvalidOperationException] { break }
    if (-not $result) { break }
    $words += $result.Text
  }
  $engine.SetInputToNull()
  $texts[$file] = $words -join ' '
}
$texts | ConvertTo-Json -Compress
