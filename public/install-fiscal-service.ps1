# ============================================================
# Instalador del Servicio Fiscal (1 clic, autocontenido)
#
# No necesita git, no necesita la carpeta del proyecto,
# no necesita Python. Descarga el binario FiscalService.exe
# del servidor de updates y genera los scripts auxiliares
# automaticamente.
#
# Uso: doble clic en el archivo (o: powershell -ExecutionPolicy Bypass -File este.ps1)
# ============================================================

$ErrorActionPreference = "Stop"

# Auto-elevacion: registrar tareas en el Programador y el protocolo HKLM requiere
# privilegios de administrador. Si este proceso no es admin, se relanza elevado
# (UAC) y se sale.
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "Solicitando permisos de administrador (UAC)..." -ForegroundColor Yellow
    Start-Process powershell -Verb RunAs -ArgumentList (
        "-NoProfile -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`""
    )
    exit 0
}

$Dest = Join-Path $env:LOCALAPPDATA "Medizin\fiscal_service"
$UpdateBaseUrl = "https://updates.medizins.com/fiscal-service"
$ExePath = Join-Path $Dest "FiscalService.exe"
$LogFile = Join-Path $Dest "install.log"
function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg) { Write-Host "    $msg" -ForegroundColor Green }
function Write-Fail($msg) { Write-Host "    $msg" -ForegroundColor Red }
function Write-Log($msg) { "$(Get-Date -Format o) $msg" | Out-File -FilePath $LogFile -Append -Encoding utf8 }

try {
    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $Dest "logs") | Out-Null
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Write-Log "=== Inicio de instalacion ==="

    # 1. Descargar el binario del servidor de updates.
    Write-Step "Descargando el Servicio Fiscal..."
    $manifest = Invoke-RestMethod "$UpdateBaseUrl/latest.json" -TimeoutSec 30
    $tmp = Join-Path $env:TEMP "FiscalService.download.exe"
    Invoke-WebRequest $manifest.url -OutFile $tmp -TimeoutSec 600
    $hash = (Get-FileHash $tmp -Algorithm SHA256).Hash.ToLower()
    if ($hash -ne ([string]$manifest.sha256).ToLower()) {
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
        throw "La descarga esta corrupta (sha256 no coincide)."
    }
    Move-Item -Force $tmp $ExePath
    Set-Content -Path (Join-Path $Dest "version.txt") -Value $manifest.version -Encoding utf8
    Write-Ok "Version $($manifest.version) descargada correctamente."
    Write-Log "Binario descargado: version $($manifest.version)"

    # 2. Crear los scripts auxiliares.
    Write-Step "Creando scripts de arranque y actualizacion..."

    $startScript = @'
$ErrorActionPreference = "Continue"

Add-Type -Name WindowHelper -Namespace Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'
$win = [Win32.WindowHelper]::GetConsoleWindow()
if ($win -ne [IntPtr]::Zero) { [Win32.WindowHelper]::ShowWindow($win, 0) | Out-Null }

$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir = Join-Path $ProjectDir "logs"
$LogFile = Join-Path $LogDir "fiscal_service.log"
$ServiceLogFile = Join-Path $LogDir "service_output.log"
$ExePath = Join-Path $ProjectDir "FiscalService.exe"
$VersionFile = Join-Path $ProjectDir "version.txt"

$env:HKA_BAUDRATE = "9600"
$env:HKA_REPORT_Z_DELAY_SECONDS = "25"
$env:HKA_REPORT_Z_COMMAND = "I0Z"
$env:HKA_ENABLE_INVOICE_COMMANDS = "true"
$env:FISCAL_PRINT_RETRY_ENABLED = "true"
$env:BEMATECH_USE_DLL = "true"

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
Set-Location $ProjectDir

function Write-Log($msg) {
    try {
        $stream = [System.IO.File]::Open($LogFile, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        try {
            $bytes = [System.Text.Encoding]::UTF8.GetBytes("$(Get-Date -Format o) $msg`r`n")
            $stream.Write($bytes, 0, $bytes.Length)
        } finally {
            $stream.Close()
        }
    } catch {
        Write-Host "$(Get-Date -Format o) $msg"
    }
}

$localVersion = "0.0.0"
if (Test-Path $VersionFile) { $localVersion = (Get-Content $VersionFile -Raw).Trim() }

$runningVersion = $null
try {
    $health = Invoke-RestMethod "http://127.0.0.1:8000/health" -TimeoutSec 3
    if ($health.status -eq "ok") { $runningVersion = [string]$health.version }
} catch {
}

if ($runningVersion) {
    if ([version]$runningVersion -ge [version]$localVersion) {
        Write-Log "Service already running v$runningVersion (>= installed $localVersion), skip start"
        exit 0
    }
    Write-Log "Running v$runningVersion is older than installed $localVersion, restarting with newer"
    Stop-Process -Name FiscalService -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

& (Join-Path $ProjectDir "update.ps1")

Write-Log "Starting fiscal service (installed $localVersion)"
if (Test-Path $ExePath) {
    & $ExePath *>> $ServiceLogFile
} else {
    Write-Log "FiscalService.exe no encontrado"
}
'@
    Set-Content -Path (Join-Path $Dest "start_fiscal_service.ps1") -Value $startScript -Encoding utf8

    $updateScript = @'
# Actualizacion periodica del servicio fiscal.
# Uso:
#   - Al arranque (desde start_fiscal_service.ps1):  powershell -File update.ps1
#   - Tarea programada periodica (cada 30-60 min):  powershell -File update.ps1 -Restart
#
# Variables de entorno opcionales:
#   FISCAL_UPDATE_URL  -> base URL del manifest (default: dominio de produccion)
#   FISCAL_NOTIFY_URL  -> webhook POST {version, service} cuando se actualiza

param([switch]$Restart)

$ErrorActionPreference = "Continue"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir = Join-Path $ProjectDir "logs"
$LogFile = Join-Path $LogDir "fiscal_service.log"
$ExePath = Join-Path $ProjectDir "FiscalService.exe"
$VersionFile = Join-Path $ProjectDir "version.txt"
$UpdateBaseUrl = if ($env:FISCAL_UPDATE_URL) { $env:FISCAL_UPDATE_URL } else { "https://updates.medizins.com/fiscal-service" }
$NotifyUrl = $env:FISCAL_NOTIFY_URL

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-Log($msg) {
    # FileStream con FileShare.ReadWrite: tolera que el servicio u otro script
    # tenga el archivo de log abierto y no falla con IOException.
    try {
        $stream = [System.IO.File]::Open($LogFile, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        try {
            $bytes = [System.Text.Encoding]::UTF8.GetBytes("$(Get-Date -Format o) $msg`r`n")
            $stream.Write($bytes, 0, $bytes.Length)
        } finally {
            $stream.Close()
        }
    } catch {
        # Ultimo recurso: si el archivo esta bloqueado, escribir igual al stdout.
        Write-Host "$(Get-Date -Format o) $msg"
    }
}

# --- Auto-reparacion (S3/S4) ---------------------------------------------
# La tarea "Medizin Fiscal Update" corre cada 30 min y ELEVADA en cada POS: es
# la unica via que llega a todas las maquinas ya instaladas. Por eso el registro
# del watchdog (S3) y del protocolo medizin:// que abre el boton del ERP (S4)
# vive aca y no solo en el instalador: un POS instalado antes de esta feature
# nunca los tiene, y sin esto una caida del sidecar no se autorrepara y el
# boton "Reactivar servicio fiscal" no abre nada.
#
# Corre en cada ciclo, asi que tiene que ser idempotente y callado: si la tarea
# y la clave ya estan, no escribe nada ni loguea. Solo se actua cuando falta.
function Install-SelfHealing {
    $VbsPath = Join-Path $PSScriptRoot "run_hidden.vbs"
    $WatchdogPath = Join-Path $PSScriptRoot "fiscal_watchdog.ps1"
    $LauncherPath = Join-Path $PSScriptRoot "fiscal_launcher.ps1"

    # 1. Tarea del watchdog. Se consulta con schtasks.exe (igual que el
    #    watchdog) porque funciona con cualquier nivel de privilegio.
    #    Registro identico al del instalador: misma accion (wscript +
    #    run_hidden.vbs, sin consola), mismo principal elevado e interactivo,
    #    mismo trigger (cada 2 min + AtLogOn) y mismos ajustes.
    $WatchdogTaskName = "Medizin Fiscal Watchdog"
    & schtasks.exe /Query /TN $WatchdogTaskName *> $null
    $watchdogPresent = ($LASTEXITCODE -eq 0)
    if (-not $watchdogPresent) {
        # Nunca registrar una tarea que apunta a un archivo que no esta.
        if ((Test-Path -LiteralPath $WatchdogPath) -and (Test-Path -LiteralPath $VbsPath)) {
            try {
                # -ErrorAction Stop en cada cmdlet: el script corre con
                # "Continue" global (los sondeos de red no deben abortar), y sin
                # esto un fallo de registro seria un error no terminante que el
                # catch no ve: se loguearia "registrado" sin haberlo hecho.
                $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
                $HealPrincipal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Highest -ErrorAction Stop
                $HealWatchdogAction = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$VbsPath`" `"$WatchdogPath`"" -ErrorAction Stop
                $HealWatchdogTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 9999) -ErrorAction Stop
                $HealWatchdogLogon = New-ScheduledTaskTrigger -AtLogOn -ErrorAction Stop
                $HealWatchdogSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ErrorAction Stop
                Register-ScheduledTask -TaskName $WatchdogTaskName -Action $HealWatchdogAction -Trigger @($HealWatchdogTrigger, $HealWatchdogLogon) -Principal $HealPrincipal -Settings $HealWatchdogSettings -Description "Sondea /health cada 2 min y arranca el servicio fiscal si esta caido" -Force -ErrorAction Stop | Out-Null
                Write-Log "Self-healing: watchdog task registered (each 2 min, RunLevel Highest)"
            } catch {
                # Sin derechos o Programador no disponible: se loguea y se sigue.
                # Un registro roto no puede tumbar el update de todo el parque.
                Write-Log "Self-healing: watchdog task registration failed ($($_.Exception.Message)); update continues"
            }
        } else {
            Write-Log "Self-healing: watchdog task missing; fiscal_watchdog.ps1 or run_hidden.vbs not found, not registering it"
        }
    }

    # 2. Protocolo medizin:// (HKCU): es lo que abre el boton "Reactivar servicio
    #    fiscal" del ERP. Solo HKCU: es por usuario y no necesita admin. Misma
    #    indireccion wscript + run_hidden.vbs que las tareas, apuntando al
    #    fiscal_launcher.ps1; el `"%1`" entrega la URL como argumento.
    $MedizinRoot = "HKCU:\Software\Classes\medizin"
    if (-not (Test-Path -LiteralPath $MedizinRoot)) {
        if ((Test-Path -LiteralPath $LauncherPath) -and (Test-Path -LiteralPath $VbsPath)) {
            try {
                New-Item -Path $MedizinRoot -Force -ErrorAction Stop | Out-Null
                Set-ItemProperty -Path $MedizinRoot -Name "(default)" -Value "URL:Medizin Protocol" -Force -ErrorAction Stop
                Set-ItemProperty -Path $MedizinRoot -Name "URL Protocol" -Value "" -Force -ErrorAction Stop
                New-Item -Path (Join-Path $MedizinRoot "shell\open\command") -Force -ErrorAction Stop | Out-Null
                Set-ItemProperty -Path (Join-Path $MedizinRoot "shell\open\command") -Name "(default)" -Value "`"wscript.exe`" `"$VbsPath`" `"$LauncherPath`" `"%1`"" -Force -ErrorAction Stop
                Write-Log "Self-healing: medizin:// protocol registered (HKCU, via wscript run_hidden.vbs)"
            } catch {
                Write-Log "Self-healing: medizin:// registration failed ($($_.Exception.Message)); update continues"
            }
        } else {
            Write-Log "Self-healing: medizin:// missing; fiscal_launcher.ps1 or run_hidden.vbs not found, not registering it"
        }
    }
}

# Envoltorio: este paso NUNCA puede abortar la actualizacion. Si el registro
# falla (sin derechos, Programador caido) se loguea y el update sigue.
try {
    Install-SelfHealing
} catch {
    Write-Log "Self-healing registration skipped ($($_.Exception.Message)); update continues"
}

$local = "0.0.0"
if (Test-Path $VersionFile) { $local = (Get-Content $VersionFile -Raw).Trim() }

try {
    $manifest = Invoke-RestMethod "$UpdateBaseUrl/latest.json" -TimeoutSec 30
    $remote = [string]$manifest.version
    if ([version]$remote -le [version]$local) {
        # "Al dia" no significa "corriendo": si el servicio esta caido se arranca
        # antes de salir, si no la maquina queda sin sidecar hasta el proximo
        # logon. El watchdog es idempotente: sondea /health y si responde no hace
        # nada, asi que llamarlo siempre es seguro.
        #
        # El watchdog se lanza como PROCESO HIJO (powershell.exe -File) y no dentro
        # del proceso del update: asi su codigo de salida (0 sano, 2 la tarea no
        # existe, 3 la tarea no arranco, 1 fallo) y cualquier "exit" suyo se quedan
        # en el hijo. Compartiendo proceso, el veredicto del watchdog se volvia el
        # de esta tarea programada, que reportaba 0x2/0x3 con las actualizaciones
        # perfectas: ruido operativo que tapaba un fallo de verdad.
        $watchdog = Join-Path $PSScriptRoot "fiscal_watchdog.ps1"
        $healthNote = "skipped: fiscal_watchdog.ps1 not found"
        if (Test-Path -LiteralPath $watchdog) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $watchdog
            # A proposito: no se lee el codigo de salida del hijo.
            $healthNote = "service started if it was down"
        }
        Write-Log "No update needed ($local); health check done ($healthNote)"
        exit 0
    }

    Write-Log "Update available: $local -> $remote"
    $tmp = Join-Path $ProjectDir "FiscalService.update.exe"
    Invoke-WebRequest $manifest.url -OutFile $tmp -TimeoutSec 600
    $hash = (Get-FileHash $tmp -Algorithm SHA256).Hash.ToLower()
    if ($hash -ne ([string]$manifest.sha256).ToLower()) {
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
        throw "sha256 mismatch"
    }

    if ($NotifyUrl) {
        try {
            $body = @{ version = $remote; service = "fiscal" } | ConvertTo-Json
            Invoke-RestMethod -Method Post -Uri $NotifyUrl -ContentType "application/json" -Body $body -TimeoutSec 10 | Out-Null
        } catch {
            Write-Log "Notification failed: $($_.Exception.Message)"
        }
    }

    # Guarda: no reiniciar si el servicio esta en medio de una operacion fiscal.
    # Se difiere al proximo check (tarea programada cada 30-60 min).
    $busy = $false
    try {
        $busy = (Invoke-RestMethod "http://127.0.0.1:8000/busy" -TimeoutSec 5).busy
    } catch {
        # Servicio no responde: no esta corriendo, no hay operacion que cortar.
        $busy = $false
    }
    if ($busy) {
        Write-Log "Service busy, deferring update to next check"
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
        exit 0
    }

    # Detener el servicio. En Windows el exe corriendo bloquea el archivo: si no
    # se puede detener (p.ej. corre elevado y este script no), NO se reemplaza ni
    # se marca la version -> se reintenta en el proximo check (tarea elevada).
    Stop-Process -Name FiscalService -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    if (Get-Process -Name FiscalService -ErrorAction SilentlyContinue) {
        Write-Log "Service still running, deferring update to next check"
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
        exit 0
    }

    # Reemplazar el exe. Si falla (archivo bloqueado), NO marcar la version: asi
    # el proximo check vuelve a intentar en vez de quedar 'al dia' falsamente.
    try {
        Move-Item -Force -ErrorAction Stop $tmp $ExePath
    } catch {
        Write-Log "No se pudo reemplazar el exe ($($_.Exception.Message)); se reintenta al proximo check"
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
        exit 1
    }
    if (-not (Test-Path $ExePath)) {
        Write-Log "El exe no quedo en su lugar tras el reemplazo; se reintenta al proximo check"
        exit 1
    }
    Set-Content -Path $VersionFile -Value $remote -Encoding utf8
    Write-Log "Updated to $remote"

    if ($Restart) {
        # Relanzar SIN ventana de consola: -WindowStyle Hidden evita la ventana
        # negra del exe al aplicar una actualizacion.
        if (Test-Path $ExePath) {
            Start-Process -FilePath $ExePath -WorkingDirectory $ProjectDir -WindowStyle Hidden
        } else {
            Start-Process -FilePath (Join-Path $ProjectDir ".venv\Scripts\python.exe") -ArgumentList "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8000" -WorkingDirectory $ProjectDir -WindowStyle Hidden
        }
        Write-Log "Service restarted with $remote"
    }
} catch {
    # Red caida o manifest invalido: no tocar nada, el servicio sigue con su version.
    Write-Log "Update check failed (continuing): $($_.Exception.Message)"
    exit 1
}
'@
    Set-Content -Path (Join-Path $Dest "update.ps1") -Value $updateScript -Encoding utf8

    $launcherScript = @'
$ErrorActionPreference = "Continue"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir = Join-Path $ProjectDir "logs"
$LogFile = Join-Path $LogDir "fiscal_service.log"

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-Log($msg) {
    try {
        $stream = [System.IO.File]::Open($LogFile, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        try {
            $bytes = [System.Text.Encoding]::UTF8.GetBytes("$(Get-Date -Format o) $msg`r`n")
            $stream.Write($bytes, 0, $bytes.Length)
        } finally {
            $stream.Close()
        }
    } catch {
        Write-Host "$(Get-Date -Format o) $msg"
    }
}

function Test-Health {
    try {
        $h = Invoke-RestMethod "http://127.0.0.1:8000/health" -TimeoutSec 3
        return ($h.status -eq "ok")
    } catch {
        return $false
    }
}

Write-Log "Launcher triggered via medizin-fiscal://install"

& (Join-Path $ProjectDir "update.ps1") -Restart 2>&1 | Out-Null

Start-Sleep -Seconds 3
if (-not (Test-Health)) {
    Write-Log "Service still down, launching via run_hidden.vbs"
    Start-Process wscript.exe -ArgumentList (Join-Path $ProjectDir "run_hidden.vbs"), (Join-Path $ProjectDir "start_fiscal_service.ps1")
    Start-Sleep -Seconds 8
}

if (Test-Health) {
    Write-Log "Service is up: http://127.0.0.1:8000/health"
} else {
    Write-Log "Service did not come up after launch"
}
'@
    Set-Content -Path (Join-Path $Dest "fiscal_launcher.ps1") -Value $launcherScript -Encoding utf8

    $watchdogScript = @'
# ============================================================
# Watchdog del Servicio Fiscal
#
# Lo registra el instalador como tarea programada
# "Medizin Fiscal Watchdog": cada 2 minutos y al iniciar sesion.
# Sondea GET /health. Si responde, no hace nada y sale 0. Si no
# responde, dispara la tarea elevada "Medizin Fiscal Service", que
# es la que arranca el servicio.
#
# Lo que este script NO hace (a proposito): no crea tareas, no
# detiene procesos, no abre puertos, no toca el puerto serial, no
# escribe en SurrealDB. Solo sondea y delega.
#
# Silencioso: lo lanza wscript.exe run_hidden.vbs, todo el feedback
# va al log (<instalacion>\logs\fiscal_watchdog.log).
# Idempotente y con guarda de instancia unica.
#
# Windows PowerShell 5.1: sin ?? , sin ternario, sin
# -SkipCertificateCheck, sin cmdlets de PS7.
# ============================================================

param(
    [string]$ServiceUrl = "http://127.0.0.1:8000/health",
    [string]$TaskName = "Medizin Fiscal Service",
    [int]$TimeoutSeconds = 5
)

# Un probe caido es un camino normal, no una excepcion: con "Stop" el script
# abortaria en el primer timeout y nunca llegaria a arrancar el servicio.
$ErrorActionPreference = "Continue"

$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir = Join-Path $ProjectDir "logs"
$LogFile = Join-Path $LogDir "fiscal_watchdog.log"
$StateFile = Join-Path $LogDir "fiscal_watchdog.last"

# Tope del log: pasado 1 MB se conservan solo las ultimas lineas.
$MaxLogBytes = 1048576
$KeepLogLines = 400

# Ventana anti-tormenta: no disparar la tarea dos veces dentro de la ventana.
# Hace falta porque start_fiscal_service.ps1 llama a update.ps1, y update.ps1
# (rama "al dia") vuelve a llamar a este watchdog: sin la marca, un servicio
# que no puede arrancar encadenaria watchdog -> tarea -> update -> watchdog sin
# fin. 110 s < 120 s (intervalo de repeticion) para reintentar cada ciclo.
$MinTriggerIntervalSeconds = 110

function Write-Log($msg) {
    # FileStream con FileShare.ReadWrite: tolera que otro script tenga el log
    # abierto y no falla con IOException.
    try {
        New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
        $stream = [System.IO.File]::Open($LogFile, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        try {
            $bytes = [System.Text.Encoding]::UTF8.GetBytes("$(Get-Date -Format o) $msg`r`n")
            $stream.Write($bytes, 0, $bytes.Length)
        } finally {
            $stream.Close()
        }
    } catch {
        # Corre oculto, sin consola: si el log no se puede escribir no hay otro
        # destino util. Se ignora para no abortar el sondeo.
    }
}

function Invoke-LogTrim {
    # Recorte por tamano: el watchdog escribe cada 2 minutos, sin tope el log
    # crece sin fin. Pasado 1 MB se queda con las ultimas 400 lineas (unos 40 KB).
    try {
        if (-not (Test-Path -LiteralPath $LogFile)) { return }
        $info = Get-Item -LiteralPath $LogFile -ErrorAction SilentlyContinue
        if (-not $info) { return }
        if ($info.Length -le $MaxLogBytes) { return }

        $tail = Get-Content -LiteralPath $LogFile -Tail $KeepLogLines -ErrorAction SilentlyContinue
        if (-not $tail) { return }
        Set-Content -LiteralPath $LogFile -Value $tail -Encoding utf8
    } catch {
        # Si el recorte falla se sigue igual: el log crece un poco mas.
    }
}

function Test-ServiceHealth {
    # Unico acceso de red del watchdog: GET en loopback. Sin
    # -SkipCertificateCheck: es http local y la validacion TLS se queda como esta.
    try {
        $response = Invoke-WebRequest -Uri $ServiceUrl -UseBasicParsing -TimeoutSec $TimeoutSeconds -ErrorAction Stop
        if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300) {
            return $true
        }
        return $false
    } catch {
        # Timeout, conexion rechazada o no-2xx: el servicio esta caido.
        return $false
    }
}

function Get-SecondsSinceLastTrigger {
    try {
        if (-not (Test-Path -LiteralPath $StateFile)) { return [double]::MaxValue }
        $raw = (Get-Content -LiteralPath $StateFile -Raw -ErrorAction Stop).Trim()
        if (-not $raw) { return [double]::MaxValue }
        $last = [datetime]::ParseExact($raw, "o", [System.Globalization.CultureInfo]::InvariantCulture)
        return ((Get-Date) - $last).TotalSeconds
    } catch {
        # Marca ilegible o ausente: se trata como "hace mucho", o sea se dispara.
        return [double]::MaxValue
    }
}

function Invoke-Watchdog {
    Invoke-LogTrim
    Write-Log "Watchdog start (url=$ServiceUrl, task=$TaskName, timeout=${TimeoutSeconds}s)"

    if (Test-ServiceHealth) {
        Write-Log "Service healthy, nothing to do"
        return 0
    }

    Write-Log "Service is down ($ServiceUrl did not answer 2xx)"

    # La tarea se verifica, no se crea: el watchdog no registra nada. Se usa
    # schtasks.exe (y no Get-ScheduledTask) para que el chequeo funcione con
    # cualquier nivel de privilegio del proceso que llame al watchdog.
    & schtasks.exe /Query /TN $TaskName *> $null
    $queryExit = $LASTEXITCODE
    if ($queryExit -ne 0) {
        Write-Log "Task '$TaskName' not found (schtasks /Query exit=$queryExit); not creating it"
        return 2
    }

    # Un elapsed negativo significa que la marca esta en el FUTURO: el reloj de
    # la caja se atraso (pila CMOS muerta, ajuste manual, sincronizacion). No es
    # una marca valida: se arranca igual. Sin el "-ge 0" la rama "recien
    # disparado" se cumplia para siempre y el watchdog salia 0 (exito) cada ciclo
    # mientras el servicio seguia muerto, sin reintentarlo nunca.
    $since = Get-SecondsSinceLastTrigger
    if ($since -ge 0 -and $since -lt $MinTriggerIntervalSeconds) {
        Write-Log ("Task '$TaskName' was already triggered " + [int]$since + "s ago (window ${MinTriggerIntervalSeconds}s), skipping this cycle")
        return 0
    }

    $output = (& schtasks.exe /Run /TN $TaskName 2>&1 | Out-String).Trim()
    $runExit = $LASTEXITCODE
    if ($output) { Write-Log "schtasks /Run said: $output" }
    Write-Log "Ran task '$TaskName' (schtasks /Run exit=$runExit)"

    if ($runExit -eq 0) {
        try {
            Set-Content -LiteralPath $StateFile -Value (Get-Date -Format o) -Encoding utf8
        } catch {
            # Sin marca se reintenta el proximo ciclo: es el comportamiento
            # previo, no un fallo.
        }
        return 0
    }
    return 3
}

$mutex = $null
$locked = $false
$code = 1

# Guarda de instancia unica: dos corridas solapadas (repeticion + AtLogOn) no
# deben disparar schtasks /Run dos veces. "Local\" alcanza porque la tarea corre
# en la sesion interactiva del usuario que la registro.
try {
    $mutex = New-Object -TypeName System.Threading.Mutex -ArgumentList @($false, "Local\MedizinFiscalWatchdog") -ErrorAction Stop
    try {
        $locked = $mutex.WaitOne(0, $false)
    } catch [System.Threading.AbandonedMutexException] {
        # La corrida anterior murio con el mutex tomado: se hereda y se sigue.
        $locked = $true
    }

    if (-not $locked) {
        Write-Log "Another watchdog run is in progress, skipping this cycle"
        $code = 0
    } else {
        $code = Invoke-Watchdog
    }
} catch {
    Write-Log "Watchdog failed: $($_.Exception.Message)"
    $code = 1
} finally {
    if ($locked -and $mutex) {
        try { $mutex.ReleaseMutex() } catch { }
    }
    if ($mutex) { $mutex.Dispose() }
}

if ($code -eq $null) { $code = 1 }
exit $code
'@
    Set-Content -Path (Join-Path $Dest "fiscal_watchdog.ps1") -Value $watchdogScript -Encoding utf8

    Write-Ok "Scripts creados."

    # 3. Wrapper VBS: lanza el .ps1 SIN ventana de consola.
    # Task Scheduler lanza powershell.exe con consola nueva; aunque se pase
    # -WindowStyle Hidden, la consola se crea igual y provoca un destello azul
    # cada vez que corre la tarea (cada 30 min). wscript.exe no crea consola y
    # WshShell.Run con ventana 0 (oculta) elimina el destello por completo.
    Write-Step "Creando wrapper oculto (run_hidden.vbs)..."
    $vbsScript = @'
' run_hidden.vbs - Ejecuta un .ps1 sin mostrar ventana de consola.
' Uso: wscript.exe run_hidden.vbs "C:\ruta\script.ps1" [arg1] [arg2] ...
Option Explicit
Dim shell, fso, ps1, cmd, i
If WScript.Arguments.Count < 1 Then WScript.Quit 1
ps1 = WScript.Arguments(0)
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FileExists(ps1) Then WScript.Quit 2
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """"
For i = 1 To WScript.Arguments.Count - 1
    cmd = cmd & " """ & WScript.Arguments(i) & """"
Next
shell.Run cmd, 0, False
WScript.Quit 0
'@
    Set-Content -Path (Join-Path $Dest "run_hidden.vbs") -Value $vbsScript -Encoding Default
    Write-Ok "run_hidden.vbs creado."

    # 4. Registrar tareas en el Programador de tareas.
    # RunLevel Highest: el servicio corre ELEVADO (admin) al iniciar sesion. Es
    # necesario para que la DLL Bematech pueda escribir BemaFI32.ini en System32
    # (la DLL lo lee de ahi). Sin elevacion, un proceso con token limitado no
    # puede escribir en C:\Windows\System32 aunque el usuario sea admin (UAC).
    # Se registra con el usuario actual (Interactive) y nivel mas alto.
    Write-Step "Registrando tareas en el Programador de tareas..."
    $VbsPath = Join-Path $Dest "run_hidden.vbs"
    $StartPrincipal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Highest
    $StartAction = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$VbsPath`" `"$(Join-Path $Dest 'start_fiscal_service.ps1')`""
    $StartTrigger = New-ScheduledTaskTrigger -AtLogOn
    Register-ScheduledTask -TaskName "Medizin Fiscal Service" -Action $StartAction -Trigger $StartTrigger -Principal $StartPrincipal -Description "Arranca el servicio fiscal al iniciar sesion (elevado para la DLL Bematech)" -Force | Out-Null

    $UpdatePrincipal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Highest
    $UpdateAction = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$VbsPath`" `"$(Join-Path $Dest 'update.ps1')`" -Restart"
    $UpdateTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Days 9999)
    Register-ScheduledTask -TaskName "Medizin Fiscal Update" -Action $UpdateAction -Trigger $UpdateTrigger -Principal $UpdatePrincipal -Description "Verifica actualizaciones del servicio fiscal cada 30 min" -Force | Out-Null

    # Watchdog: la tarea que cubre una caida con el usuario ya logueado. La de
    # arriba solo corre al iniciar sesion y la de update solo actualiza; ninguna
    # vuelve a arrancar el servicio si se cayo. Cada 2 min sondea /health y, si
    # no responde, dispara 'Medizin Fiscal Service'.
    # -RepetitionDuration de 9999 dias (no [TimeSpan]::MaxValue, que puede fallar
    #   al registrar): se repite indefinidamente.
    # -ExecutionTimeLimit corto: una corrida colgada no se acumula.
    # -MultipleInstances IgnoreNew: una corrida no se apila sobre la anterior.
    # -AllowStartIfOnBatteries/-DontStopIfGoingOnBatteries: en un portatil el
    #   Programador no puede negarse a correr el watchdog (ni cortarlo) por estar
    #   sin corriente. Es la capa que levanta el servicio sola: si se apaga por
    #   bateria, el POS se queda sin facturar hasta que alguien mire.
    $WatchdogPrincipal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Highest
    $WatchdogAction = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$VbsPath`" `"$(Join-Path $Dest 'fiscal_watchdog.ps1')`""
    $WatchdogTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 9999)
    $WatchdogLogonTrigger = New-ScheduledTaskTrigger -AtLogOn
    $WatchdogSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName "Medizin Fiscal Watchdog" -Action $WatchdogAction -Trigger @($WatchdogTrigger, $WatchdogLogonTrigger) -Principal $WatchdogPrincipal -Settings $WatchdogSettings -Description "Sondea /health cada 2 min y arranca el servicio fiscal si esta caido" -Force | Out-Null

    Write-Ok "Tareas creadas: 'Medizin Fiscal Service', 'Medizin Fiscal Update' y 'Medizin Fiscal Watchdog' (elevadas, sin ventana)."
    Write-Log "Tareas programadas registradas (RunLevel Highest, via wscript run_hidden.vbs; watchdog cada 2 min)"

    # 5. Registrar el protocolo medizin-fiscal://.
    Write-Step "Registrando protocolo medizin-fiscal:// ..."
    $LauncherPath = Join-Path $Dest "fiscal_launcher.ps1"
    $ProtocolCmd = "`"wscript.exe`" `"$VbsPath`" `"$LauncherPath`""
    foreach ($Root in @("HKCU:\Software\Classes", "HKLM:\Software\Classes")) {
        New-Item -Path (Join-Path $Root "medizin-fiscal") -Force | Out-Null
        Set-ItemProperty -Path (Join-Path $Root "medizin-fiscal") -Name "(default)" -Value "URL:Medizin Fiscal Protocol" -Force
        Set-ItemProperty -Path (Join-Path $Root "medizin-fiscal") -Name "URL Protocol" -Value "" -Force
        New-Item -Path (Join-Path $Root "medizin-fiscal\shell\open\command") -Force | Out-Null
        Set-ItemProperty -Path (Join-Path $Root "medizin-fiscal\shell\open\command") -Name "(default)" -Value $ProtocolCmd -Force
    }
    Write-Ok "Protocolo medizin-fiscal:// registrado."
    Write-Log "Protocolo registrado (HKCU + HKLM)"

    # 5b. Registrar el protocolo medizin:// (S4). Lo abre el boton del ERP
    # (medizin://fiscal/restart). Solo HKCU: es por usuario y no necesita admin.
    # Misma indireccion wscript + run_hidden.vbs que las tareas, apuntando al
    # fiscal_launcher.ps1. El "%1" entrega la URL como argumento; el launcher no
    # declara param(), asi que la recibe en $args y la ignora.
    Write-Step "Registrando protocolo medizin:// ..."
    $MedizinRoot = "HKCU:\Software\Classes\medizin"
    New-Item -Path $MedizinRoot -Force | Out-Null
    Set-ItemProperty -Path $MedizinRoot -Name "(default)" -Value "URL:Medizin Protocol" -Force
    Set-ItemProperty -Path $MedizinRoot -Name "URL Protocol" -Value "" -Force
    New-Item -Path (Join-Path $MedizinRoot "shell\open\command") -Force | Out-Null
    Set-ItemProperty -Path (Join-Path $MedizinRoot "shell\open\command") -Name "(default)" -Value "`"wscript.exe`" `"$VbsPath`" `"$LauncherPath`" `"%1`"" -Force
    Write-Ok "Protocolo medizin:// registrado."
    Write-Log "Protocolo medizin:// registrado (HKCU, via wscript run_hidden.vbs)"

    # 6. Arrancar el servicio.
    Write-Step "Arrancando el servicio..."
    Start-Process -FilePath "wscript.exe" -ArgumentList "`"$VbsPath`"", "`"$(Join-Path $Dest 'start_fiscal_service.ps1')`""

    Write-Step "Verificando servicio en http://127.0.0.1:8000/health"
    $health = $null
    for ($i = 0; $i -lt 12; $i++) {
        Start-Sleep -Seconds 5
        try {
            $health = Invoke-RestMethod "http://127.0.0.1:8000/health" -TimeoutSec 5
            break
        } catch {
            Write-Host "    Esperando al servicio... ($((($i+1)*5))s)" -ForegroundColor DarkYellow
        }
    }
    if ($health) {
        Write-Ok "Servicio instalado y corriendo: puerto $($health.serial_port)"
        Write-Log "Servicio verificado: $($health.serial_port)"
        Write-Host "`n=============================================" -ForegroundColor Green
        Write-Host "  INSTALACION COMPLETA. Listo para facturar." -ForegroundColor Green
        Write-Host "  Desde ahora, usa el boton del ERP: instala solo." -ForegroundColor Green
        Write-Host "=============================================" -ForegroundColor Green
        exit 0
    } else {
        Write-Fail "El servicio no respondio en /health. Revisa:"
        Write-Fail "  - La impresora fiscal esta conectada en el puerto serial correcto"
        Write-Fail "  - El log: $LogFile"
        Write-Log "Servicio no respondio en /health"
        exit 1
    }
} catch {
    Write-Fail "ERROR: $($_.Exception.Message)"
    Write-Log "ERROR: $($_.Exception.Message)"
    exit 1
}
