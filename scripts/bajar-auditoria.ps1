# Descarga la bitácora de auditoría del servidor a una carpeta de ESTE computador.
# Úsalo cuando quieras (por ejemplo cada semana) para tener una copia fuera de Railway.
#   .\scripts\bajar-auditoria.ps1            -> baja todos los meses
#   .\scripts\bajar-auditoria.ps1 -Carpeta D:\Respaldos\auditoria
param(
  [string]$Carpeta = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'appagent-auditoria'),
  [string]$Servidor = 'https://json-server-production-0af6.up.railway.app'
)
New-Item -ItemType Directory -Force -Path $Carpeta | Out-Null
$lista = Invoke-RestMethod "$Servidor/api/audit-log?lista=1"
foreach ($archivo in $lista.meses) {
  $mes = $archivo -replace '^auditoria_(\d{4}-\d{2})\.log\.gz$', '$1'
  $destino = Join-Path $Carpeta $archivo
  Invoke-WebRequest "$Servidor/api/audit-log?mes=$mes" -OutFile $destino
  Write-Host "Guardado: $destino ($([math]::Round((Get-Item $destino).Length/1KB,1)) KB)"
}
Write-Host "`nPara leer un mes: abre el .gz con 7-Zip o usa  Get-Content con gzip, o pide a Claude que lo lea."
