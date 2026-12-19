#Requires -Version 5.1
<#
  Tiroir-caisse Café DUGOUT — petit pont local (Primax, Windows).

  Pourquoi ce script : le navigateur ne peut pas parler directement à
  l'imprimante ticket (USB). Ce pont écoute sur http://localhost:8787/
  et, quand l'appli lui demande (après un paiement en espèces), il envoie
  la commande d'ouverture ESC/POS au tiroir via l'imprimante.

  Installation (voir README-tiroir-caisse.md pour le détail) :
    1. Copier ce fichier sur le Primax, par exemple C:\CafeDugout\
    2. Le lancer (clic droit > Exécuter avec PowerShell, ou la commande
       powershell -ExecutionPolicy Bypass -File "C:\CafeDugout\cash-drawer-bridge.ps1")
    3. Tester avec le bouton « Tester le tiroir » (onglet Clôture, dans l'appli)
       ou avec un vrai paiement en espèces.
  Laisser la fenêtre ouverte tant que la caisse tourne (ou démarrage auto).
#>

# --- Réglages (à adapter une fois) -----------------------------------------
$PrinterName = ""    # Nom de l'imprimante ticket tel qu'il apparaît dans Windows
                      # (Paramètres > Bluetooth et appareils > Imprimantes).
                      # Laisser vide ("") = utiliser l'imprimante par défaut.
$DrawerPin   = 0      # 0 = tiroir branché sur la sortie 1 de l'imprimante
                      # (le plus courant). Mettre 1 si le tiroir est sur la 2.
$Port        = 8787   # Port local écouté. Ne pas changer sans changer lib/drawer.js.

# --- Envoi brut à l'imprimante (spooler Windows, ESC/POS) ------------------
Add-Type @'
using System;
using System.Runtime.InteropServices;

public static class RawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DOCINFO {
    public int cbSize;
    [MarshalAs(UnmanagedType.LPWStr)] public string lpszDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string lpszOutput;
    [MarshalAs(UnmanagedType.LPWStr)] public string lpszDatatype;
  }

  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern int StartDocPrinter(IntPtr hPrinter, int level, ref DOCINFO pDocInfo);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

  public static void SendBytes(string printerName, byte[] bytes) {
    IntPtr hPrinter = IntPtr.Zero;
    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) {
      throw new Exception("OpenPrinter a échoué (code " + Marshal.GetLastWin32Error() + "). Vérifiez le nom de l'imprimante.");
    }
    try {
      DOCINFO di = new DOCINFO();
      di.cbSize = Marshal.SizeOf(typeof(DOCINFO));
      di.lpszDocName = "Ouvrir tiroir-caisse";
      di.lpszDatatype = "RAW";
      int job = StartDocPrinter(hPrinter, 1, ref di);
      if (job <= 0) throw new Exception("StartDocPrinter a échoué (code " + Marshal.GetLastWin32Error() + ").");
      try {
        if (!StartPagePrinter(hPrinter)) throw new Exception("StartPagePrinter a échoué (code " + Marshal.GetLastWin32Error() + ").");
        int written;
        if (!WritePrinter(hPrinter, bytes, bytes.Length, out written) || written != bytes.Length) {
          throw new Exception("WritePrinter a échoué (code " + Marshal.GetLastWin32Error() + ").");
        }
        EndPagePrinter(hPrinter);
      } finally {
        EndDocPrinter(hPrinter);
      }
    } finally {
      ClosePrinter(hPrinter);
    }
  }
}
'@

function Get-DefaultPrinterName {
  $d = Get-CimInstance -ClassName Win32_Printer -Filter "Default = TRUE" | Select-Object -First 1
  if ($d) { return $d.Name }
  return $null
}

# --- Choix de l'imprimante --------------------------------------------------
if ([string]::IsNullOrWhiteSpace($PrinterName)) {
  $PrinterName = Get-DefaultPrinterName
}
if ([string]::IsNullOrWhiteSpace($PrinterName)) {
  Write-Host "Aucune imprimante par défaut trouvée. Imprimantes installées :"
  Get-CimInstance -ClassName Win32_Printer | ForEach-Object { Write-Host " - $($_.Name)" }
  Write-Host "Mettez le nom exact dans `$PrinterName en haut du script."
  exit 1
}
$found = Get-CimInstance -ClassName Win32_Printer | Where-Object { $_.Name -eq $PrinterName }
if (-not $found) {
  Write-Host "Imprimante '$PrinterName' introuvable. Imprimantes installées :"
  Get-CimInstance -ClassName Win32_Printer | ForEach-Object { Write-Host " - $($_.Name)" }
  Write-Host "Corrigez `$PrinterName en haut du script."
  exit 1
}

# Commande ESC/POS d'ouverture du tiroir : ESC p m t1 t2
# m = sortie du tiroir (0 ou 1), t1 = 25 ms, t2 = 250 ms.
$kick = [byte[]](0x1B, 0x70, [byte]$DrawerPin, 0x19, 0xFA)

# --- Serveur local -----------------------------------------------------------
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try {
  $listener.Start()
} catch {
  Write-Host "Impossible d'écouter sur http://localhost:$Port/ : $($_.Exception.Message)"
  Write-Host "Essayez de lancer PowerShell en administrateur, ou : netsh http add urlacl url=http://localhost:$Port/ user=$env:USERNAME"
  exit 1
}
Write-Host "Pont tiroir-caisse prêt."
Write-Host "Imprimante : $PrinterName (tiroir sortie $($DrawerPin + 1))"
Write-Host "Écoute : http://localhost:$Port/open-drawer"
Write-Host "Laissez cette fenêtre ouverte (ou mettez le script en démarrage auto, voir README)."
Write-Host "Ctrl+C pour arrêter."

while ($listener.IsListening) {
  try {
    $ctx = $listener.GetContext()
  } catch {
    break
  }
  $req = $ctx.Request
  $res = $ctx.Response
  $res.Headers.Add("Access-Control-Allow-Origin", "*")
  $res.Headers.Add("Access-Control-Allow-Methods", "POST, OPTIONS")
  $res.Headers.Add("Access-Control-Allow-Headers", "Content-Type")
  $res.Headers.Add("Access-Control-Allow-Private-Network", "true")
  try {
    if ($req.HttpMethod -eq "OPTIONS") {
      $res.StatusCode = 204
    } elseif ($req.HttpMethod -eq "POST" -and $req.Url.AbsolutePath -eq "/open-drawer") {
      [RawPrint]::SendBytes($PrinterName, $kick)
      $res.StatusCode = 200
      $body = [System.Text.Encoding]::UTF8.GetBytes("OK")
      $res.ContentType = "text/plain"
      $res.ContentLength64 = $body.Length
      $res.OutputStream.Write($body, 0, $body.Length)
      Write-Host "$(Get-Date -Format 'HH:mm:ss') Tiroir ouvert."
    } else {
      $res.StatusCode = 404
    }
  } catch {
    $res.StatusCode = 500
    $body = [System.Text.Encoding]::UTF8.GetBytes("Erreur : $($_.Exception.Message)")
    $res.ContentType = "text/plain"
    $res.ContentLength64 = $body.Length
    $res.OutputStream.Write($body, 0, $body.Length)
    Write-Host "$(Get-Date -Format 'HH:mm:ss') ERREUR : $($_.Exception.Message)"
  } finally {
    $res.Close()
  }
}
