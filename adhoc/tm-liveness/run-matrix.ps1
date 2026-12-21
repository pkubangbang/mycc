$root = "D:/dev/mycc/adhoc/tm-liveness"
$jar  = "D:\dev\mycc\.mycc\temp\tla\tla2tools.jar"
Set-Location $root

# claim -> (SOURCE, KEY, DEATH, VISIBLE) variants to run
$cases = @(
  @{ Inv="WriteOnlyByLiveWriter";      S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="WriteOnlyByLiveWriter";      S="wire"; K="name";     D="silent";   V="wire" },
  @{ Inv="LedgerFromLog";              S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="LedgerFromLog";              S="wire"; K="name";     D="silent";   V="wire" },
  @{ Inv="CursorWithinReadable";       S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="CursorWithinReadable";       S="wire"; K="name";     D="silent";   V="wire" },
  @{ Inv="RespawnGetsOwnCursor";       S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="RespawnGetsOwnCursor";       S="log";  K="name";     D="recorded"; V="log"  },
  @{ Inv="DeathIsInTheLog";            S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="DeathIsInTheLog";            S="log";  K="name+inc"; D="silent";   V="log"  },
  @{ Inv="ReceiptSound";               S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="ReceiptSound";               S="log";  K="name+inc"; D="recorded"; V="wire" },
  @{ Inv="NoSilentDrop";               S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="NoSilentDrop";               S="wire"; K="name+inc"; D="silent";   V="wire" },
  @{ Inv="SyncQLossIsLatencyOnly";     S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="SyncQLossIsLatencyOnly";     S="wire"; K="name+inc"; D="silent";   V="wire" },
  @{ Inv="RowBelongsToIncarnation";    S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="RowBelongsToIncarnation";    S="wire"; K="name";     D="silent";   V="wire" },
  @{ Inv="UnsafeIsFault";              S="log";  K="name+inc"; D="recorded"; V="log"  },
  @{ Inv="UnsafeIsFault";              S="wire"; K="name+inc"; D="silent";   V="wire" }
)

$i = 0
foreach ($c in $cases) {
  $i++
  $name = "m{0:D2}-{1}-{2}-{3}-{4}-{5}" -f $i, $c.Inv, $c.S, $c.K, $c.D, $c.V
  $cfg  = "$name.cfg"
  $log  = "$name.log"
  $body = "CONSTANT Names = {a}`r`nCONSTANT MaxLen = 2`r`nCONSTANT MaxInc = 2`r`nCONSTANT MaxQ = 1`r`nCONSTANT MaxStep = 5`r`nCONSTANT SOURCE = `"$($c.S)`"`r`nCONSTANT KEY = `"$($c.K)`"`r`nCONSTANT DEATH = `"$($c.D)`"`r`nCONSTANT VISIBLE = `"$($c.V)`"`r`nSPECIFICATION Spec`r`nINVARIANT $($c.Inv)`r`n"
  Set-Content -Path "$root/$cfg" -Value $body -NoNewline
  java -XX:+UseParallelGC -cp $jar tlc2.TLC -config $cfg -deadlock WalSync.tla > $log 2>$log.err
  $txt = (Get-Content $log -Raw) + (Get-Content "$log.err" -Raw)
  if ($txt -match "No error has been found") {
    $states = "?"
    if ($txt -match "([0-9]+) states generated, ([0-9]+) distinct") { $states = $Matches[1] + "/" + $Matches[2] }
    "HOLDS`t$states`t$name"
  } elseif ($txt -match "Invariant $($c.Inv) is violated") {
    $states = "?"
    if ($txt -match "([0-9]+) states generated, ([0-9]+) distinct") { $states = $Matches[1] + "/" + $Matches[2] }
    "VIOLATED`t$states`t$name"
  } elseif ($txt -match "not assigned a value") {
    "CONFIGERR`t-\t$name"
  } elseif ($txt -match "Unknown operator|Parse Error|Semantic errors") {
    "SPECERR`t-\t$name"
  } else {
    "OTHER`t-\t$name"
  }
}
