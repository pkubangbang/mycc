$root = "D:/dev/mycc/adhoc/tm-liveness"
$jar  = "D:\dev\mycc\.mycc\temp\tla\tla2tools.jar"
Set-Location $root
$q = [char]34

$base = @{
  Names='{"a"}'; MaxLen="3"; MaxInc="2"; MaxQ="2"; MaxStep="5"
  SOURCE='"log"'; KEY='"name+inc"'; DEATH='"recorded"'; VISIBLE='"log"'
  STALE='"absent"'; SHAREDFILE='"shared"'; READERS='"single"'; TEAR='"on"'
  TORN_FIX='"repair"'; RESPAWN_CLEARS='"yes"'; STAMP='"on"'
  REPLAY_SCOPE='"incarnation"'; RETURN_GUARD='"armed"'; RESPAWN_TEAR='"drop"'
}

$cases = @(
  @{ Inv="K1"; Over=@{ STALE='"present"' } },
  @{ Inv="K2"; Over=@{ SHAREDFILE='"reset"' } },
  @{ Inv="K3"; Over=@{ SHAREDFILE='"reset"' } },
  @{ Inv="K4"; Over=@{ SOURCE='"wire"' } },
  @{ Inv="K5"; Over=@{ RETURN_GUARD='"raw"'; READERS='"dual"' } },
  @{ Inv="K6"; Over=@{ TORN_FIX='"overwrite"' } },
  @{ Inv="K7"; Over=@{ STALE='"present"' } },
  @{ Inv="K8"; Over=@{ STAMP='"off"' } },
  @{ Inv="K7"; Over=@{ REPLAY_SCOPE='"log"'; RESPAWN_CLEARS='"no"' } }
)

foreach ($c in $cases) {
  $p = $base.Clone()
  foreach ($k in $c.Over.Keys) { $p[$k] = $c.Over[$k] }
  $tag = ($c.Over.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Key.ToLower())=" + ($_.Value -replace '"','') }) -join "+"
  $name = "c4-$($c.Inv.ToLower())-$tag"
  $cfg = "$name.cfg"; $log = "$name.log"
  $lines = @()
  foreach ($k in @("Names","MaxLen","MaxInc","MaxQ","MaxStep","SOURCE","KEY","DEATH","VISIBLE","STALE","SHAREDFILE","READERS","TEAR","TORN_FIX","RESPAWN_CLEARS","STAMP","REPLAY_SCOPE","RETURN_GUARD","RESPAWN_TEAR")) {
    $lines += "CONSTANT $k = $($p[$k])"
  }
  $lines += "SPECIFICATION Spec"
  $lines += "CHECK_DEADLOCK FALSE"
  $lines += "INVARIANT $($c.Inv)"
  Set-Content -Path "$root/$cfg" -Value ($lines -join "`r`n")
  java -XX:+UseParallelGC -cp $jar tlc2.TLC -config $cfg -metadir .mycc-tlc2 -deadlock C4concurrency.tla > $log
  $txt = Get-Content $log -Raw
  $states = "?"
  if ($txt -match "([0-9]+) states generated, ([0-9]+) distinct") { $states = $Matches[1] + ":" + $Matches[2] }
  if ($txt -match "No error has been found") { "HOLDS`t$states`t$name" }
  elseif ($txt -match "Invariant $($c.Inv) is violated") { "REFUTED`t$states`t$name" }
  else { "ERROR`t$states`t$name" }
}
