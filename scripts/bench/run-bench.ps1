<#
.SYNOPSIS
  Mede o impacto da transmissão no FPS do CS2 com PresentMon (baseline x transmitindo).

.DESCRIPTION
  1. Baixe o PresentMon (console) em https://github.com/GameTechDev/PresentMon/releases
  2. Abra o CS2, carregue sempre a MESMA demo (ex.: console: playdemo <arquivo>) para repetir a cena.
  3. Rode este script como administrador. Ele mede N segundos SEM transmitir; depois pede para
     você iniciar a transmissão no app e mede mais N segundos. O resumo sai no console e em CSV.

.EXAMPLE
  .\run-bench.ps1 -PresentMon "C:\Tools\PresentMon.exe" -Seconds 60 -Label "1080p30"
#>
param(
  [Parameter(Mandatory = $true)][string]$PresentMon,
  [int]$Seconds = 60,
  [string]$Process = "cs2.exe",
  [string]$Label = "1080p30",
  [string]$OutDir = (Join-Path $PSScriptRoot "results")
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path $PresentMon)) { throw "PresentMon não encontrado em $PresentMon" }
New-Item -ItemType Directory -Force $OutDir | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"

function Measure-Run([string]$name) {
  $csv = Join-Path $OutDir "$stamp-$name.csv"
  Write-Host "Medindo '$name' por $Seconds s..." -ForegroundColor Cyan
  & $PresentMon --process_name $Process --output_file $csv --timed $Seconds --terminate_after_timed --stop_existing_session | Out-Null
  $rows = Import-Csv $csv
  # PresentMon 2.x: MsBetweenPresents; 1.x: msBetweenPresents
  $col = ($rows[0].PSObject.Properties.Name | Where-Object { $_ -match '^(Ms|ms)BetweenPresents$' } | Select-Object -First 1)
  if (-not $col) { $col = ($rows[0].PSObject.Properties.Name | Where-Object { $_ -match 'FrameTime' } | Select-Object -First 1) }
  $ft = $rows | ForEach-Object { [double]$_.$col } | Where-Object { $_ -gt 0 } | Sort-Object
  $avgFps = 1000 / (($ft | Measure-Object -Average).Average)
  $p99 = $ft[[int][math]::Floor($ft.Count * 0.99)]
  [pscustomobject]@{ Cenario = $name; Quadros = $ft.Count; FpsMedio = [math]::Round($avgFps, 1); Low1 = [math]::Round(1000 / $p99, 1) }
}

$base = Measure-Run "baseline"
Read-Host "Agora inicie a transmissão ($Label) no app, com um espectador conectado, e pressione Enter"
$live = Measure-Run "transmitindo-$Label"

$drop = [math]::Round((1 - $live.FpsMedio / $base.FpsMedio) * 100, 1)
$summary = @($base, $live)
$summary | Format-Table -AutoSize
Write-Host ("Queda de FPS médio: {0}% (meta: até 5% em 1080p30)" -f $drop) -ForegroundColor ($(if ($drop -le 5) { 'Green' } else { 'Yellow' }))
$summary | Export-Csv (Join-Path $OutDir "$stamp-resumo.csv") -NoTypeInformation -Encoding UTF8
