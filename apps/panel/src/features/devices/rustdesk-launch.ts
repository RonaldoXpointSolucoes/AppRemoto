const RUSTDESK_SERVER_HOST = '179.199.142.157:21116';
const RUSTDESK_RELAY_HOST = '179.199.142.157:21117';
const RUSTDESK_PUBLIC_KEY = '6qc86QUPst9+H4QjXyQvSLPbGU6ef25iO+ESoi3figk=';

export function sanitizePeerAlias(raw?: string): string {
  if (!raw) return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function validatedUri(uri: string): URL {
  const parsed = new URL(uri);
  if (
    parsed.protocol !== 'rustdesk:' ||
    parsed.hostname !== 'connect' ||
    !/^\/[0-9]{6,16}@179\.199\.142\.157:21116$/.test(parsed.pathname) ||
    parsed.hash ||
    !parsed.searchParams.get('key') ||
    [...parsed.searchParams.keys()].some(
      (key) => key !== 'key' && key !== 'password' && key !== 'alias'
    )
  ) {
    throw new Error('Invalid connection protocol');
  }
  return parsed;
}

export function withRustDeskPeerAlias(uri: string, alias?: string): string {
  const parsed = validatedUri(uri);
  const cleanAlias = sanitizePeerAlias(alias);
  if (cleanAlias) {
    parsed.searchParams.set('alias', cleanAlias);
  }
  return parsed.toString();
}

export function manualRustDeskUri(baseUri: string, password: string, alias?: string): string {
  const parsed = validatedUri(baseUri);
  if (
    parsed.searchParams.has('password') ||
    !password ||
    password.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(password)
  ) {
    throw new Error('Invalid manual handoff');
  }
  parsed.searchParams.set('password', password);
  const cleanAlias = sanitizePeerAlias(alias);
  if (cleanAlias) {
    parsed.searchParams.set('alias', cleanAlias);
  }
  return parsed.toString();
}

export function buildPlatformLaunchUri(
  uri: string,
  userAgent?: string,
  _currentHref?: string
): string {
  const parsed = validatedUri(uri);
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');

  if (/Android/i.test(ua)) {
    // Do NOT include S.browser_fallback_url on connection launches:
    // Samsung Internet and Android Chromium may trigger a background top-level navigation
    // to the fallback URL while handing focus to the RustDesk app, which fails with
    // "This page couldn't load" when Android suspends background browser sockets.
    return `intent://${parsed.hostname}${parsed.pathname}${parsed.search}#Intent;scheme=rustdesk;package=com.carriez.flutter_hbb;end`;
  }

  return parsed.toString();
}

function installBackgroundNavigationGuard(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  let cleaned = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timerId !== undefined) clearTimeout(timerId);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
  };

  const cancelPendingNavigation = () => {
    try {
      window.stop();
    } catch {
      // Ignore if unsupported by environment
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      cancelPendingNavigation();
      cleanup();
    }
  };

  const onPageHide = () => {
    cancelPendingNavigation();
    cleanup();
  };

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);
  timerId = setTimeout(cleanup, 5000);
}

export function ensureRustDeskLaunchFrame(): HTMLIFrameElement | null {
  if (typeof document === 'undefined' || !document.body) return null;
  let launchFrame = document.querySelector<HTMLIFrameElement>('iframe[name="rustdesk-launch-frame"]');
  if (!launchFrame) {
    launchFrame = document.createElement('iframe');
    launchFrame.name = 'rustdesk-launch-frame';
    launchFrame.style.display = 'none';
    launchFrame.setAttribute('aria-hidden', 'true');
    document.body.appendChild(launchFrame);
  }
  return launchFrame;
}

function triggerEphemeralAnchor(targetUri: string): void {
  if (typeof document === 'undefined' || !document.body) {
    window.location.assign(targetUri);
    return;
  }
  installBackgroundNavigationGuard();
  const isCustomProtocol = targetUri.startsWith('rustdesk:');
  const launchFrame = isCustomProtocol ? ensureRustDeskLaunchFrame() : null;
  const anchor = document.createElement('a');
  try {
    anchor.href = targetUri;
    if (launchFrame) {
      anchor.target = 'rustdesk-launch-frame';
    } else {
      anchor.rel = 'noopener noreferrer';
    }
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.removeAttribute('href');
    anchor.remove();
  }
}

export function launchRustDesk(uri: string, peerAlias?: string): void {
  const uriWithAlias = peerAlias ? withRustDeskPeerAlias(uri, peerAlias) : uri;
  const targetUri = buildPlatformLaunchUri(uriWithAlias);
  // Handoff only: credentials never remain in rendered DOM, cache entry or stored value.
  triggerEphemeralAnchor(targetUri);
}

export function probeRustDeskApp(): void {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (/Android/i.test(ua)) {
    triggerEphemeralAnchor(
      'intent://#Intent;scheme=rustdesk;package=com.carriez.flutter_hbb;end'
    );
    return;
  }
  triggerEphemeralAnchor('rustdesk://');
}

export function buildRustDeskTechnicianDefaultsPowerShellCommand(): string {
  return buildRustDeskBulkAliasSyncPowerShellCommand([]);
}

export function buildRustDeskPeerAliasPowerShellCommand(rustdeskId: string, alias: string): string {
  const cleanId = rustdeskId.replace(/\s+/g, '').trim();
  const cleanAlias = (sanitizePeerAlias(alias) || 'SERVIDOR').replace(/'/g, "''");
  return buildRustDeskBulkAliasSyncPowerShellCommand([{ rustdeskId: cleanId, alias: cleanAlias }]);
}

export function buildRustDeskBulkAliasSyncPowerShellCommand(
  peers: Array<{ rustdeskId: string; alias: string }>
): string {
  const entries = peers
    .map((p) => ({
      id: p.rustdeskId.replace(/\s+/g, '').trim(),
      alias: (sanitizePeerAlias(p.alias) || 'SERVIDOR').replace(/'/g, "''"),
    }))
    .filter((p) => /^[0-9]{6,16}$/.test(p.id))
    .map((p) => `@{id='${p.id}';name='${p.alias}'}`)
    .join(',');

  const srv = RUSTDESK_SERVER_HOST;
  const relay = RUSTDESK_RELAY_HOST;
  const key = RUSTDESK_PUBLIC_KEY;

  return [
    `$srv='${srv}'; $relay='${relay}'; $key='${key}'; $utf8=[Text.UTF8Encoding]::new($false);`,
    `$cfg="$env:APPDATA\\RustDesk\\config"; $dir="$cfg\\peers"; New-Item -Force -ItemType Directory -Path $dir | Out-Null;`,
    // Helper: upsert a top-level TOML key (always before any [section] header).
    `$setTop={param([string]$c,[string]$k,[string]$v)`,
    `  $esc=[regex]::Escape($k);`,
    `  if($c -match "(?m)^$esc\\s*="){ return [regex]::Replace($c,"(?m)^$esc\\s*=.*$","$k = $v") }`,
    `  if([string]::IsNullOrWhiteSpace($c)){ return "$k = $v\`r\`n" }`,
    `  return "$k = $v\`r\`n" + $c.TrimStart([char[]]@(0xFEFF,13,10))`,
    `};`,
    // Helper: upsert a key within a specific [section] without touching other sections.
    `$setSec={param([string]$c,[string]$sec,[string]$k,[string]$v)`,
    `  $escK=[regex]::Escape($k); $escS=[regex]::Escape($sec);`,
    `  if($c -match "(?ms)^\\[$escS\\](.*?)((?=^\\[)|\\z)"){`,
    `    $blk=$Matches[1];`,
    `    if($blk -match "(?m)^$escK\\s*="){ $nb=[regex]::Replace($blk,"(?m)^$escK\\s*=.*$","$k = $v") }`,
    `    else { $nb="\`r\`n$k = $v" + $blk };`,
    `    return [regex]::Replace($c,"(?ms)^\\[$escS\\].*?((?=^\\[)|\\z)", "[$sec]$nb", 1)`,
    `  };`,
    `  return ($c.TrimEnd() + "\`r\`n\`r\`n[$sec]\`r\`n$k = $v\`r\`n").TrimStart([char[]]@(13,10))`,
    `};`,
    // 1) Global viewer defaults for ALL future connections (RustDesk_default.toml).
    `$defFile="$cfg\\RustDesk_default.toml";`,
    `$dc=if(Test-Path $defFile){[IO.File]::ReadAllText($defFile,$utf8).TrimStart([char]0xFEFF)}else{''};`,
    `foreach($kv in @(@('view_style',"'adaptive'"),@('show_remote_cursor',"'Y'"),@('disable_audio',"'Y'"),@('enable-file-copy-paste',"'Y'"))){ $dc=& $setSec $dc 'options' $kv[0] $kv[1] };`,
    `[IO.File]::WriteAllText($defFile,$dc,$utf8);`,
    // 2) Global client stability & multi-technician relay routing (RustDesk2.toml).
    `$rd2File="$cfg\\RustDesk2.toml";`,
    `$rc=if(Test-Path $rd2File){[IO.File]::ReadAllText($rd2File,$utf8).TrimStart([char]0xFEFF)}else{''};`,
    `$rc=[regex]::Replace($rc,"(?m)^stop-service\\s*=.*\`r?\`n?",'');`,
    `foreach($kv in @(@('custom-rendezvous-server',"'$srv'"),@('relay-server',"'$relay'"),@('key',"'$key'"),@('force-always-relay',"'Y'"),@('allow-hide-cm',"'Y'"),@('allow-auto-disconnect',"'N'"))){ $rc=& $setSec $rc 'options' $kv[0] $kv[1] };`,
    `[IO.File]::WriteAllText($rd2File,$rc,$utf8);`,
    // Helper: enforce locked viewer options + always-relay on any peer TOML file.
    `$applyPeer={param([string]$f,[string]$alias,[bool]$isKeyed)`,
    `  New-Item -Force -ItemType Directory -Path ([IO.Path]::GetDirectoryName($f)) | Out-Null;`,
    `  $c=if(Test-Path $f){[IO.File]::ReadAllText($f,$utf8).TrimStart([char]0xFEFF)}else{''};`,
    `  foreach($kv in @(@('enable-file-copy-paste','true'),@('disable_audio','true'),@('show_remote_cursor','true'),@('view_style',"'adaptive'"))){ $c=& $setTop $c $kv[0] $kv[1] };`,
    `  $c=& $setSec $c 'options' 'force-always-relay' "'Y'";`,
    `  if($c -notmatch '(?m)^other-server-key\\s*='){ $c=& $setSec $c 'options' 'other-server-key' "'$key'" };`,
    `  if($alias){ $c=& $setSec $c 'options' 'alias' "'$alias'" };`,
    `  if($isKeyed -and ($c -match '(?m)^hostname\\s*=')){ $c=[regex]::Replace($c,'(?m)^hostname\\s*=.*$',"hostname = ''") };`,
    `  if($c -match "(?m)^platform\\s*=\\s*''\\s*$"){ $c=[regex]::Replace($c,"(?m)^platform\\s*=\\s*''\\s*$","platform = 'Windows'") }`,
    `  elseif($c -notmatch '(?m)^platform\\s*='){ $c=& $setSec $c 'info' 'platform' "'Windows'" };`,
    `  [IO.File]::WriteAllText($f,$c,$utf8)`,
    `};`,
    // 3) Apply locked defaults across ALL already-saved peer TOMLs on this technician PC.
    `Get-ChildItem -Path $dir -Filter '*.toml' -ErrorAction SilentlyContinue | ForEach-Object {`,
    `  $isK=$false; if($_.BaseName -like 'base64_*'){ try{ $isK=([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_.BaseName.Substring(7))) -like '*?key=*') }catch{} };`,
    `  & $applyPeer $_.FullName '' $isK`,
    `};`,
    // 4) Sync requested device aliases and ensure all 3 peer key files exist.
    `$peers=@(${entries});`,
    `foreach($item in $peers){`,
    `  $id=$item.id; $name=$item.name;`,
    `  foreach($pk in @("\${id}@\${srv}?key=\${key}","\${id}@\${srv}","\${id}")){`,
    `    $b=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pk));`,
    `    $files=@("$dir\\base64_$b.toml"); if($pk -eq $id){$files+="$dir\\$id.toml"};`,
    `    foreach($f in $files){ & $applyPeer $f $name ($pk -like '*?key=*') }`,
    `  }`,
    `}`,
  ].join(' ');
}
