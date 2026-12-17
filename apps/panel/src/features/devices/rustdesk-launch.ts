const RUSTDESK_SERVER_HOST = '179.199.142.157:21116';
const RUSTDESK_RELAY_HOST = '179.199.142.157:21117';
const RUSTDESK_PUBLIC_KEY = '6qc86QUPst9+H4QjXyQvSLPbGU6ef25iO+ESoi3figk=';
const MAC_BRIDGE_SCHEME_STORAGE_KEY = 'xpoint_macos_bridge_scheme';

export type TechnicianPlatform = 'macos' | 'windows' | 'android' | 'other';
export type RustDeskLaunchAction = 'connect' | 'file-transfer';

export function detectTechnicianPlatform(userAgent?: string): TechnicianPlatform {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');
  if (/Android/i.test(ua)) return 'android';
  if (/(iPhone|iPad|iPod)/i.test(ua)) return 'other';
  if (/(Macintosh|Mac OS X|Mac_PowerPC)/i.test(ua)) return 'macos';
  if (/Windows/i.test(ua)) return 'windows';
  return 'other';
}

export function isMacBridgeExclusiveSchemeEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(MAC_BRIDGE_SCHEME_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setMacBridgeExclusiveSchemeEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (enabled) {
      window.localStorage.setItem(MAC_BRIDGE_SCHEME_STORAGE_KEY, '1');
    } else {
      window.localStorage.removeItem(MAC_BRIDGE_SCHEME_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction in private/iframe contexts
  }
}

export function sanitizePeerAlias(raw?: string): string {
  if (!raw) return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/__XPOINT_[A-Z_]+__/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function validatedUri(uri: string): URL {
  const parsed = new URL(uri);
  if (
    parsed.protocol !== 'rustdesk:' ||
    (parsed.hostname !== 'connect' && parsed.hostname !== 'file-transfer') ||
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

export function withRustDeskLaunchAction(uri: string, action: RustDeskLaunchAction): string {
  const parsed = validatedUri(uri);
  if (action !== 'connect' && action !== 'file-transfer') {
    throw new Error('Invalid launch action');
  }
  // Rebuild preserving validated pathname and query parameters with updated action host
  return `rustdesk://${action}${parsed.pathname}${parsed.search}`;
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
  const platform = detectTechnicianPlatform(userAgent);

  if (platform === 'android') {
    // Do NOT include S.browser_fallback_url on connection launches:
    // Samsung Internet and Android Chromium may trigger a background top-level navigation
    // to the fallback URL while handing focus to the RustDesk app, which fails with
    // "This page couldn't load" when Android suspends background browser sockets.
    return `intent://${parsed.hostname}${parsed.pathname}${parsed.search}#Intent;scheme=rustdesk;package=com.carriez.flutter_hbb;end`;
  }

  if (platform === 'macos' && isMacBridgeExclusiveSchemeEnabled()) {
    return `xpoint-rustdesk://${parsed.hostname}${parsed.pathname}${parsed.search}`;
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
  const isCustomProtocol =
    targetUri.startsWith('rustdesk:') || targetUri.startsWith('xpoint-rustdesk:');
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

export function launchRustDesk(
  uri: string,
  peerAlias?: string,
  action: RustDeskLaunchAction = 'connect'
): void {
  const actionUri = action === 'connect' ? uri : withRustDeskLaunchAction(uri, action);
  const uriWithAlias = peerAlias ? withRustDeskPeerAlias(actionUri, peerAlias) : actionUri;
  const targetUri = buildPlatformLaunchUri(uriWithAlias);
  // Handoff only: credentials never remain in rendered DOM, cache entry or stored value.
  triggerEphemeralAnchor(targetUri);
}

export function probeRustDeskApp(): void {
  const platform = detectTechnicianPlatform();
  if (platform === 'android') {
    triggerEphemeralAnchor(
      'intent://#Intent;scheme=rustdesk;package=com.carriez.flutter_hbb;end'
    );
    return;
  }
  if (platform === 'macos' && isMacBridgeExclusiveSchemeEnabled()) {
    triggerEphemeralAnchor('xpoint-rustdesk://');
    return;
  }
  triggerEphemeralAnchor('rustdesk://');
}

export function probeMacRustDeskBridge(): void {
  triggerEphemeralAnchor('xpoint-rustdesk://');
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

export function buildRustDeskTechnicianDefaultsMacCommand(): string {
  return buildRustDeskBulkAliasSyncMacCommand([]);
}

export function buildRustDeskPeerAliasMacCommand(rustdeskId: string, alias: string): string {
  const cleanId = rustdeskId.replace(/\s+/g, '').trim();
  const cleanAlias = sanitizePeerAlias(alias) || 'SERVIDOR';
  return buildRustDeskBulkAliasSyncMacCommand([{ rustdeskId: cleanId, alias: cleanAlias }]);
}

export function buildRustDeskBulkAliasSyncMacCommand(
  peers: Array<{ rustdeskId: string; alias: string }>
): string {
  const cleanPeers = peers
    .map((p) => ({
      id: p.rustdeskId.replace(/\s+/g, '').trim(),
      name: sanitizePeerAlias(p.alias) || 'SERVIDOR',
    }))
    .filter((p) => /^[0-9]{6,16}$/.test(p.id));

  const peersJson = JSON.stringify(cleanPeers);
  const srv = RUSTDESK_SERVER_HOST;
  const relay = RUSTDESK_RELAY_HOST;
  const key = RUSTDESK_PUBLIC_KEY;

  const jxaSharedHelpers = [
    `ObjC.import('Foundation');`,
    `ObjC.import('AppKit');`,
    `var SRV = '${srv}';`,
    `var RELAY = '${relay}';`,
    `var KEY = '${key}';`,
    `var fm = $.NSFileManager.defaultManager;`,
    `function ensureDir(p) {`,
    `  fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError($(p), true, $(), null);`,
    `}`,
    `function readText(p) {`,
    `  if (!fm.fileExistsAtPath($(p))) return '';`,
    `  var s = $.NSString.stringWithContentsOfFileEncodingError($(p), $.NSUTF8StringEncoding, null);`,
    `  return s.isNil() ? '' : ObjC.unwrap(s);`,
    `}`,
    `function writeText(p, text) {`,
    `  var parent = ObjC.unwrap($(p).stringByDeletingLastPathComponent);`,
    `  if (parent) ensureDir(parent);`,
    `  var clean = String(text || '').replace(/^\\uFEFF/, '').replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');`,
    `  $(clean).writeToFileAtomicallyEncodingError($(p), true, $.NSUTF8StringEncoding, null);`,
    `}`,
    `function toBase64(str) {`,
    `  var data = $(String(str)).dataUsingEncoding($.NSUTF8StringEncoding);`,
    `  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));`,
    `}`,
    `function fromBase64(b64) {`,
    `  var data = $.NSData.alloc.initWithBase64EncodedStringOptions($(String(b64)), 0);`,
    `  if (data.isNil()) return '';`,
    `  var s = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);`,
    `  return s.isNil() ? '' : ObjC.unwrap(s);`,
    `}`,
    `function normalizeToml(raw) {`,
    `  return String(raw || '').replace(/^\\uFEFF/, '').replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');`,
    `}`,
    `function upsertTopKey(content, k, rawVal) {`,
    `  var lines = normalizeToml(content).split('\\n');`,
    `  for (var i = 0; i < lines.length; i++) {`,
    `    var t = lines[i].trim();`,
    `    if (/^\\[[^\\]]+\\]$/.test(t)) break;`,
    `    var eq = t.indexOf('=');`,
    `    if (eq > 0 && t.substring(0, eq).trim() === k) {`,
    `      lines[i] = k + ' = ' + rawVal;`,
    `      return lines.join('\\n');`,
    `    }`,
    `  }`,
    `  var nl = k + ' = ' + rawVal;`,
    `  if (lines.length === 1 && lines[0] === '') return nl + '\\n';`,
    `  lines.splice(0, 0, nl);`,
    `  return lines.join('\\n');`,
    `}`,
    `function upsertSectionKey(content, sec, k, rawVal) {`,
    `  var lines = normalizeToml(content).split('\\n');`,
    `  var hdr = '[' + sec + ']';`,
    `  var start = -1;`,
    `  var end = lines.length;`,
    `  for (var i = 0; i < lines.length; i++) {`,
    `    var t = lines[i].trim();`,
    `    if (start < 0) { if (t === hdr) start = i; }`,
    `    else if (/^\\[[^\\]]+\\]$/.test(t)) { end = i; break; }`,
    `  }`,
    `  var nl = k + ' = ' + rawVal;`,
    `  if (start < 0) {`,
    `    var base = normalizeToml(content).replace(/\\s+$/, '');`,
    `    return (base ? base + '\\n\\n' : '') + hdr + '\\n' + nl + '\\n';`,
    `  }`,
    `  for (var j = start + 1; j < end; j++) {`,
    `    var tj = lines[j].trim();`,
    `    var eq = tj.indexOf('=');`,
    `    if (eq > 0 && tj.substring(0, eq).trim() === k) {`,
    `      lines[j] = nl;`,
    `      return lines.join('\\n');`,
    `    }`,
    `  }`,
    `  lines.splice(start + 1, 0, nl);`,
    `  return lines.join('\\n');`,
    `}`,
    `function hasKeyInSection(content, sec, k) {`,
    `  var lines = normalizeToml(content).split('\\n');`,
    `  var hdr = '[' + sec + ']';`,
    `  var inSec = false;`,
    `  for (var i = 0; i < lines.length; i++) {`,
    `    var t = lines[i].trim();`,
    `    if (!inSec) { if (t === hdr) inSec = true; continue; }`,
    `    if (/^\\[[^\\]]+\\]$/.test(t)) break;`,
    `    var eq = t.indexOf('=');`,
    `    if (eq > 0 && t.substring(0, eq).trim() === k) return true;`,
    `  }`,
    `  return false;`,
    `}`,
    `function readExistingAlias(filePath) {`,
    `  var c = readText(filePath);`,
    `  if (!c) return '';`,
    `  var m = c.match(/^\\s*alias\\s*=\\s*'([^']*)'/m);`,
    `  return m ? m[1].replace(/''/g, "'").trim() : '';`,
    `}`,
    `function applyMacPeerToml(filePath, alias, serverKey, clearHostname, downloadsDir) {`,
    `  var c = readText(filePath);`,
    `  var safeKey = String(serverKey || KEY).replace(/'/g, "''").trim();`,
    `  var topPairs = [`,
    `    ['view_style', "'adaptive'"],`,
    `    ['image_quality', "'balanced'"],`,
    `    ['show_remote_cursor', 'true'],`,
    `    ['disable_audio', 'true'],`,
    `    ['disable_clipboard', 'false'],`,
    `    ['enable-file-copy-paste', 'false']`,
    `  ];`,
    `  for (var i = 0; i < topPairs.length; i++) {`,
    `    c = upsertTopKey(c, topPairs[i][0], topPairs[i][1]);`,
    `  }`,
    `  c = upsertSectionKey(c, 'options', 'force-always-relay', "'Y'");`,
    `  c = upsertSectionKey(c, 'options', 'other-server-key', "'" + safeKey + "'");`,
    `  c = upsertSectionKey(c, 'options', 'custom-fps', "'30'");`,
    `  c = upsertSectionKey(c, 'options', 'codec-preference', "'auto'");`,
    `  if (downloadsDir && !hasKeyInSection(c, 'options', 'local_dir')) {`,
    `    c = upsertSectionKey(c, 'options', 'local_dir', "'" + String(downloadsDir).replace(/'/g, "''") + "'");`,
    `  }`,
    `  if (alias) {`,
    `    var safeAlias = String(alias).replace(/'/g, "''").trim();`,
    `    if (safeAlias) c = upsertSectionKey(c, 'options', 'alias', "'" + safeAlias + "'");`,
    `  }`,
    `  if (clearHostname) {`,
    `    c = upsertSectionKey(c, 'info', 'hostname', "''");`,
    `  }`,
    `  if (!hasKeyInSection(c, 'info', 'platform') || /^\\s*platform\\s*=\\s*''\\s*$/m.test(c)) {`,
    `    c = upsertSectionKey(c, 'info', 'platform', "'Windows'");`,
    `  }`,
    `  writeText(filePath, c);`,
    `}`,
    `function cleanupStaleRustDeskTemp() {`,
    `  try {`,
    `    var tmpItems = fm.contentsOfDirectoryAtPathError($('/tmp'), null);`,
    `    if (!tmpItems.isNil()) {`,
    `      var count = tmpItems.count;`,
    `      for (var i = 0; i < count; i++) {`,
    `        var name = ObjC.unwrap(tmpItems.objectAtIndex(i));`,
    `        if (name.indexOf('.rustdesk_') === 0) {`,
    `          fm.removeItemAtPathError($('/tmp/' + name), null);`,
    `        }`,
    `      }`,
    `    }`,
    `  } catch (e) {}`,
    `}`,
  ].join('\n');

  const bridgeJs = [
    jxaSharedHelpers,
    `function decodeParam(raw) {`,
    `  if (!raw) return '';`,
    `  try { return decodeURIComponent(String(raw).replace(/\\+/g, '%20')); } catch (e) { return String(raw); }`,
    `}`,
    `function decodeKeyParam(raw) {`,
    `  if (!raw) return '';`,
    `  try { return decodeURIComponent(String(raw)).replace(/ /g, '+').trim(); } catch (e) { return String(raw).replace(/ /g, '+').trim(); }`,
    `}`,
    `function launchOpenArgs(argsArray) {`,
    `  try {`,
    `    var task = $.NSTask.alloc.init;`,
    `    task.launchPath = $('/usr/bin/open');`,
    `    task.arguments = $(argsArray);`,
    `    var pipe = $.NSPipe.pipe;`,
    `    task.standardOutput = pipe;`,
    `    task.standardError = pipe;`,
    `    task.launch;`,
    `    task.waitUntilExit;`,
    `    return task.terminationStatus === 0;`,
    `  } catch (e) { return false; }`,
    `}`,
    `function openRustDeskApp(targetUri) {`,
    `  var home = ObjC.unwrap($.NSHomeDirectory());`,
    `  var candidates = [`,
    `    targetUri ? ['-b', 'com.carriez.RustDesk', targetUri] : ['-b', 'com.carriez.RustDesk'],`,
    `    targetUri ? ['-b', 'com.carriez.rustdesk', targetUri] : ['-b', 'com.carriez.rustdesk'],`,
    `    targetUri ? ['-a', '/Applications/RustDesk.app', targetUri] : ['-a', '/Applications/RustDesk.app'],`,
    `    targetUri ? ['-a', home + '/Applications/RustDesk.app', targetUri] : ['-a', home + '/Applications/RustDesk.app']`,
    `  ];`,
    `  for (var i = 0; i < candidates.length; i++) {`,
    `    if (launchOpenArgs(candidates[i])) return;`,
    `  }`,
    `}`,
    `function run(argv) {`,
    `  cleanupStaleRustDeskTemp();`,
    `  var rawUri = (argv && argv.length > 0) ? String(argv[0] || '').trim() : '';`,
    `  if (!rawUri || /^xpoint-rustdesk:\\/\\/?$/i.test(rawUri) || /^rustdesk:\\/\\/?$/i.test(rawUri)) {`,
    `    openRustDeskApp('');`,
    `    return;`,
    `  }`,
    `  var normalizedUri = rawUri.replace(/^xpoint-rustdesk:\\/\\//i, 'rustdesk://');`,
    `  var cleanUri = normalizedUri;`,
    `  try {`,
    `    var qIndex = normalizedUri.indexOf('?');`,
    `    if (qIndex > 0 && /^rustdesk:\\/\\//i.test(normalizedUri)) {`,
    `      var basePart = normalizedUri.substring(0, qIndex);`,
    `      var queryPart = normalizedUri.substring(qIndex + 1);`,
    `      var m = basePart.match(/^rustdesk:\\/\\/(?:connect|file-transfer|terminal|port-forward|view-camera)\\/([^/?#]+)/i);`,
    `      var peerHost = m ? m[1].replace(/^\\/+|\\/+$/g, '') : '';`,
    `      var alias = '';`,
    `      var serverKey = KEY;`,
    `      var keptParams = [];`,
    `      var pairs = queryPart.split('&');`,
    `      for (var i = 0; i < pairs.length; i++) {`,
    `        var pair = pairs[i];`,
    `        if (!pair) continue;`,
    `        var eq = pair.indexOf('=');`,
    `        var k = eq >= 0 ? pair.substring(0, eq) : pair;`,
    `        var v = eq >= 0 ? pair.substring(eq + 1) : '';`,
    `        if (k.toLowerCase() === 'alias') {`,
    `          alias = decodeParam(v);`,
    `        } else {`,
    `          if (k.toLowerCase() === 'key') {`,
    `            var dk = decodeKeyParam(v);`,
    `            if (dk) serverKey = dk;`,
    `          }`,
    `          keptParams.push(pair);`,
    `        }`,
    `      }`,
    `      cleanUri = keptParams.length > 0 ? (basePart + '?' + keptParams.join('&')) : basePart;`,
    `      if (peerHost) {`,
    `        var home = ObjC.unwrap($.NSHomeDirectory());`,
    `        var peersDir = home + '/Library/Preferences/com.carriez.RustDesk/peers';`,
    `        var downloadsDir = home + '/Downloads';`,
    `        ensureDir(peersDir);`,
    `        var rawId = peerHost.split('@')[0].replace(/\\/r$/i, '');`,
    `        var srvPart = peerHost.indexOf('@') >= 0 ? peerHost.substring(peerHost.indexOf('@') + 1) : SRV;`,
    `        var hostPeer = rawId + '@' + srvPart;`,
    `        var keyedPeer = hostPeer + '?key=' + serverKey;`,
    `        var pathWithKey = peersDir + '/base64_' + toBase64(keyedPeer) + '.toml';`,
    `        var pathHost = peersDir + '/base64_' + toBase64(hostPeer) + '.toml';`,
    `        var pathIdB64 = peersDir + '/base64_' + toBase64(rawId) + '.toml';`,
    `        var pathIdRaw = peersDir + '/' + rawId + '.toml';`,
    `        if (!alias) {`,
    `          alias = readExistingAlias(pathHost) || readExistingAlias(pathWithKey) || readExistingAlias(pathIdRaw);`,
    `        }`,
    `        if (alias) {`,
    `          applyMacPeerToml(pathWithKey, alias, serverKey, true, downloadsDir);`,
    `          applyMacPeerToml(pathHost, alias, serverKey, true, downloadsDir);`,
    `          if (/^[0-9]{6,16}$/.test(rawId)) {`,
    `            applyMacPeerToml(pathIdB64, alias, serverKey, false, downloadsDir);`,
    `            applyMacPeerToml(pathIdRaw, alias, serverKey, false, downloadsDir);`,
    `          }`,
    `        }`,
    `      }`,
    `    }`,
    `  } catch (e) {}`,
    `  openRustDeskApp(cleanUri);`,
    `}`,
  ].join('\n');

  const syncJs = [
    jxaSharedHelpers,
    `ObjC.import('CoreServices');`,
    `function syncConfigRoot(cfgDir, peersList, downloadsDir) {`,
    `  var peersDir = cfgDir + '/peers';`,
    `  ensureDir(peersDir);`,
    `  var defFile = cfgDir + '/RustDesk_default.toml';`,
    `  var dc = readText(defFile);`,
    `  var defOpts = [`,
    `    ['view_style', "'adaptive'"],`,
    `    ['show_remote_cursor', "'Y'"],`,
    `    ['disable_audio', "'Y'"],`,
    `    ['enable-file-copy-paste', "'N'"]`,
    `  ];`,
    `  for (var i = 0; i < defOpts.length; i++) {`,
    `    dc = upsertSectionKey(dc, 'options', defOpts[i][0], defOpts[i][1]);`,
    `  }`,
    `  writeText(defFile, dc);`,
    `  var rd2File = cfgDir + '/RustDesk2.toml';`,
    `  var rc = normalizeToml(readText(rd2File)).replace(/^stop-service\\s*=.*\\n?/gm, '');`,
    `  var rd2Opts = [`,
    `    ['custom-rendezvous-server', "'" + SRV + "'"],`,
    `    ['relay-server', "'" + RELAY + "'"],`,
    `    ['key', "'" + KEY + "'"],`,
    `    ['force-always-relay', "'Y'"],`,
    `    ['allow-hide-cm', "'Y'"],`,
    `    ['allow-auto-disconnect', "'N'"],`,
    `    ['enable-hwcodec', "'Y'"],`,
    `    ['enable-abr', "'Y'"],`,
    `    ['allow-always-software-render', "'N'"],`,
    `    ['enable-file-copy-paste', "'N'"]`,
    `  ];`,
    `  for (var j = 0; j < rd2Opts.length; j++) {`,
    `    rc = upsertSectionKey(rc, 'options', rd2Opts[j][0], rd2Opts[j][1]);`,
    `  }`,
    `  writeText(rd2File, rc);`,
    `  var existing = fm.contentsOfDirectoryAtPathError($(peersDir), null);`,
    `  if (!existing.isNil()) {`,
    `    var cnt = existing.count;`,
    `    for (var k = 0; k < cnt; k++) {`,
    `      var fn = ObjC.unwrap(existing.objectAtIndex(k));`,
    `      if (!/\\.toml$/i.test(fn)) continue;`,
    `      var bn = fn.replace(/\\.toml$/i, '');`,
    `      var isKeyed = false;`,
    `      if (bn.indexOf('base64_') === 0) {`,
    `        var dec = fromBase64(bn.substring(7));`,
    `        isKeyed = dec.indexOf('?key=') >= 0 || dec.indexOf('@') >= 0;`,
    `      }`,
    `      applyMacPeerToml(peersDir + '/' + fn, '', KEY, isKeyed, downloadsDir);`,
    `    }`,
    `  }`,
    `  for (var p = 0; p < peersList.length; p++) {`,
    `    var item = peersList[p];`,
    `    if (!item || !item.id) continue;`,
    `    var id = String(item.id);`,
    `    var name = String(item.name || 'SERVIDOR');`,
    `    var variants = [id + '@' + SRV + '?key=' + KEY, id + '@' + SRV, id];`,
    `    for (var v = 0; v < variants.length; v++) {`,
    `      var pk = variants[v];`,
    `      var clearH = pk.indexOf('@') >= 0;`,
    `      applyMacPeerToml(peersDir + '/base64_' + toBase64(pk) + '.toml', name, KEY, clearH, downloadsDir);`,
    `      if (pk === id) applyMacPeerToml(peersDir + '/' + id + '.toml', name, KEY, false, downloadsDir);`,
    `    }`,
    `  }`,
    `}`,
    `function registerSchemeDefaults(appPath) {`,
    `  try {`,
    `    $.LSSetDefaultHandlerForURLScheme($('xpoint-rustdesk'), $('br.com.xpoint.rustdesk-bridge'));`,
    `    $.LSSetDefaultHandlerForURLScheme($('rustdesk'), $('br.com.xpoint.rustdesk-bridge'));`,
    `  } catch (e) {}`,
    `  try {`,
    `    var ws = $.NSWorkspace.sharedWorkspace;`,
    `    var appUrl = $.NSURL.fileURLWithPath($(appPath));`,
    `    if (ws.respondsToSelector('setDefaultApplicationAtURL:toOpenURLsWithScheme:completionHandler:')) {`,
    `      ws.setDefaultApplicationAtURLToOpenURLsWithSchemeCompletionHandler(appUrl, $('xpoint-rustdesk'), function(_err) {});`,
    `      ws.setDefaultApplicationAtURLToOpenURLsWithSchemeCompletionHandler(appUrl, $('rustdesk'), function(_err) {});`,
    `      $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.6));`,
    `    }`,
    `  } catch (e) {}`,
    `}`,
    `function run(argv) {`,
    `  cleanupStaleRustDeskTemp();`,
    `  var home = ObjC.unwrap($.NSHomeDirectory());`,
    `  var downloadsDir = home + '/Downloads';`,
    `  var peersJsonPath = argv && argv.length > 0 ? String(argv[0]) : '';`,
    `  var appPath = argv && argv.length > 1 ? String(argv[1]) : (home + '/Applications/XPointRustDeskBridge.app');`,
    `  var peersList = [];`,
    `  try { peersList = JSON.parse(readText(peersJsonPath) || '[]'); } catch (e) { peersList = []; }`,
    `  var primaryCfg = home + '/Library/Preferences/com.carriez.RustDesk';`,
    `  syncConfigRoot(primaryCfg, peersList, downloadsDir);`,
    `  var altCfg = home + '/.config/rustdesk';`,
    `  if (fm.fileExistsAtPath($(altCfg))) { syncConfigRoot(altCfg, peersList, downloadsDir); }`,
    `  registerSchemeDefaults(appPath);`,
    `}`,
  ].join('\n');

  return [
    `#!/bin/zsh`,
    `set -e`,
    `SUPPORT_DIR="$HOME/Library/Application Support/XPointRustDeskBridge"`,
    `APP_DIR="$HOME/Applications/XPointRustDeskBridge.app"`,
    `BRIDGE_JS="$SUPPORT_DIR/bridge.js"`,
    `SYNC_JS="$SUPPORT_DIR/sync.js"`,
    `PEERS_JSON="$SUPPORT_DIR/peers.json"`,
    `mkdir -p "$SUPPORT_DIR" "$HOME/Applications" "$HOME/Library/Preferences/com.carriez.RustDesk/peers"`,
    `cat <<'__XPOINT_BRIDGE_EOF__' > "$BRIDGE_JS"`,
    bridgeJs,
    `__XPOINT_BRIDGE_EOF__`,
    `cat <<'__XPOINT_SYNC_EOF__' > "$SYNC_JS"`,
    syncJs,
    `__XPOINT_SYNC_EOF__`,
    `cat <<'__XPOINT_PEERS_EOF__' > "$PEERS_JSON"`,
    peersJson,
    `__XPOINT_PEERS_EOF__`,
    `rm -rf "$APP_DIR"`,
    `/usr/bin/osacompile -o "$APP_DIR" <<'__XPOINT_OSA_EOF__'`,
    `on open location incoming_url`,
    `  set handlerPath to (POSIX path of (path to home folder)) & "Library/Application Support/XPointRustDeskBridge/bridge.js"`,
    `  do shell script "/usr/bin/osascript -l JavaScript " & quoted form of handlerPath & " " & quoted form of incoming_url`,
    `end open location`,
    `on run`,
    `  set handlerPath to (POSIX path of (path to home folder)) & "Library/Application Support/XPointRustDeskBridge/bridge.js"`,
    `  do shell script "/usr/bin/osascript -l JavaScript " & quoted form of handlerPath & " ''"`,
    `end run`,
    `__XPOINT_OSA_EOF__`,
    `PLIST="$APP_DIR/Contents/Info.plist"`,
    `/usr/bin/plutil -replace CFBundleIdentifier -string "br.com.xpoint.rustdesk-bridge" "$PLIST"`,
    `/usr/bin/plutil -replace CFBundleName -string "XPoint RustDesk Bridge" "$PLIST"`,
    `/usr/bin/plutil -replace LSUIElement -bool true "$PLIST"`,
    `/usr/bin/plutil -replace CFBundleURLTypes -json '[{"CFBundleURLName":"XPoint RustDesk Bridge","CFBundleURLSchemes":["xpoint-rustdesk","rustdesk"]}]' "$PLIST"`,
    `/usr/bin/xattr -cr "$APP_DIR" 2>/dev/null || true`,
    `/usr/bin/codesign --force --deep --sign - "$APP_DIR" 2>/dev/null || true`,
    `for LSR in "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister" "/System/Library/Frameworks/CoreServices.framework/Versions/Current/Frameworks/LaunchServices.framework/Versions/Current/Support/lsregister"; do`,
    `  if [ -x "$LSR" ]; then "$LSR" -f "$APP_DIR" 2>/dev/null || true; break; fi`,
    `done`,
    `/usr/bin/defaults write com.carriez.RustDesk NSAppSleepDisabled -bool YES 2>/dev/null || true`,
    `/usr/bin/defaults write com.apple.desktopservices DSDontWriteNetworkStores -bool TRUE 2>/dev/null || true`,
    `rm -rf /tmp/.rustdesk_* 2>/dev/null || true`,
    `/usr/bin/osascript -l JavaScript "$SYNC_JS" "$PEERS_JSON" "$APP_DIR"`,
    `echo ""`,
    `echo "✅ XPoint Padrão Técnico macOS aplicado com sucesso!"`,
    `echo "   • Ponte de nomes nas abas instalada: ~/Applications/XPointRustDeskBridge.app (${cleanPeers.length} máquina(s) sincronizada(s))"`,
    `echo "   • Proteção contra corrupção/troca de extensão de arquivos no Mac ativada (clipboard texto ativo + transferência binária direta)"`,
    `echo "   • Aceleração de hardware Apple VideoToolbox (enable-hwcodec) + Anti-App Nap ativados"`,
  ].join('\n');
}

export function buildRustDeskPlatformPresetCommand(
  peers: Array<{ rustdeskId: string; alias: string }>,
  platform: 'macos' | 'windows'
): string {
  return platform === 'macos'
    ? buildRustDeskBulkAliasSyncMacCommand(peers)
    : buildRustDeskBulkAliasSyncPowerShellCommand(peers);
}

export function downloadRustDeskPresetFile(
  peers: Array<{ rustdeskId: string; alias: string }>,
  platform: 'macos' | 'windows'
): void {
  if (typeof document === 'undefined' || !document.body) return;
  const content = buildRustDeskPlatformPresetCommand(peers, platform);
  const filename =
    platform === 'macos'
      ? 'XPoint-Configurar-RustDesk-Mac.command'
      : 'XPoint-Configurar-RustDesk-Windows.ps1';
  const mime = platform === 'macos' ? 'text/x-shellscript;charset=utf-8' : 'text/plain;charset=utf-8';
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  try {
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
