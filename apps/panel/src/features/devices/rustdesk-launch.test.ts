// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildPlatformLaunchUri,
  buildRustDeskBulkAliasSyncMacCommand,
  buildRustDeskPeerAliasMacCommand,
  buildRustDeskPeerAliasPowerShellCommand,
  buildRustDeskTechnicianDefaultsMacCommand,
  buildRustDeskTechnicianDefaultsPowerShellCommand,
  detectTechnicianPlatform,
  launchRustDesk,
  manualRustDeskUri,
  setMacBridgeExclusiveSchemeEnabled,
  withRustDeskLaunchAction,
  withRustDeskPeerAlias,
} from './rustdesk-launch';

afterEach(() => {
  window.localStorage.clear();
});

it('adds exactly one encoded password to the authorized passwordless RustDesk target', () => {
  const value = new URL(manualRustDeskUri('rustdesk://connect/123456789@179.199.142.157:21116?key=public%2Bkey', 'one&two+#@'));
  expect(value.searchParams.get('key')).toBe('public+key');
  expect(value.searchParams.get('password')).toBe('one&two+#@');
  expect([...value.searchParams.keys()]).toEqual(['key', 'password']);
});

it('attaches the concatenated nickname (alias) to the RustDesk launch URI', () => {
  const rawUri = 'rustdesk://connect/246221500@179.199.142.157:21116?key=public%2Bkey&password=ephemeral-secret';
  const withAlias = new URL(withRustDeskPeerAlias(rawUri, 'PANAMBY - SERVIDOR'));
  expect(withAlias.searchParams.get('alias')).toBe('PANAMBY - SERVIDOR');
  expect(withAlias.searchParams.get('key')).toBe('public+key');
  expect(withAlias.searchParams.get('password')).toBe('ephemeral-secret');
});

it('builds a PowerShell command that writes the alias, platform=Windows and locked viewer/relay defaults across RustDesk_default.toml, RustDesk2.toml and all 3 peer TOML files', () => {
  const cmd = buildRustDeskPeerAliasPowerShellCommand('124728515', 'BURGUER PLUS - SERVIDOR');
  expect(cmd).toContain("id='124728515'");
  expect(cmd).toContain("name='BURGUER PLUS - SERVIDOR'");
  expect(cmd).toContain('"${id}@${srv}?key=${key}"');
  expect(cmd).toContain('"${id}@${srv}"');
  expect(cmd).toContain("'alias' \"'$alias'\"");
  expect(cmd).toContain("platform = 'Windows'");
  expect(cmd).toContain('RustDesk_default.toml');
  expect(cmd).toContain("view_style',\"'adaptive'\"");
  expect(cmd).toContain("show_remote_cursor',\"'Y'\"");
  expect(cmd).toContain("disable_audio',\"'Y'\"");
  expect(cmd).toContain("enable-file-copy-paste',\"'Y'\"");
  expect(cmd).toContain("('show_remote_cursor','true')");
  expect(cmd).toContain("('disable_audio','true')");
  expect(cmd).toContain("('enable-file-copy-paste','true')");
  expect(cmd).toContain("force-always-relay");
});

it('builds a global technician defaults command that locks viewer options and updates all existing peers even with no explicit peer list', () => {
  const cmd = buildRustDeskTechnicianDefaultsPowerShellCommand();
  expect(cmd).toContain('RustDesk_default.toml');
  expect(cmd).toContain('RustDesk2.toml');
  expect(cmd).toContain('stop-service');
  expect(cmd).toContain('$peers=@()');
});

it.each(['https://example.test', 'rustdesk://connect/123456789@other:21116?key=public',
  'rustdesk://connect/123456789@179.199.142.157:21116?key=public&password=old',
  'rustdesk://connect/123456789@179.199.142.157:21116?key=public&other=value'])('rejects nonapproved manual target %s', (uri) => {
  expect(() => manualRustDeskUri(uri, 'synthetic')).toThrow();
});

it('builds an Android intent:// URI without browser_fallback_url so Samsung Internet does not trigger a failing background reload when switching to RustDesk', () => {
  const rawUri = 'rustdesk://connect/1546924957@179.199.142.157:21116?key=public%2Bkey&password=synthetic-pass';
  const androidUa = 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36';
  const fallback = 'https://remoto.xpointsolucoes.com.br/devices';

  const result = buildPlatformLaunchUri(rawUri, androidUa, fallback);
  expect(result).toBe(
    'intent://connect/1546924957@179.199.142.157:21116?key=public%2Bkey&password=synthetic-pass#Intent;scheme=rustdesk;package=com.carriez.flutter_hbb;end'
  );
  expect(result).not.toContain('browser_fallback_url');
});

it('preserves standard rustdesk:// scheme on desktop platforms', () => {
  const rawUri = 'rustdesk://connect/1546924957@179.199.142.157:21116?key=public%2Bkey';
  const desktopUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36';
  expect(buildPlatformLaunchUri(rawUri, desktopUa, 'https://remoto.xpointsolucoes.com.br/devices')).toBe(rawUri);
});

it('launches via an ephemeral anchor click without leaving credentials in the DOM and cancels pending navigation when tab becomes hidden', () => {
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const stopSpy = vi.spyOn(window, 'stop').mockImplementation(() => {});
  const rawUri = 'rustdesk://connect/1546924957@179.199.142.157:21116?key=public&password=ephemeral-secret';
  launchRustDesk(rawUri, 'PANAMBY - SERVIDOR');
  expect(clickSpy).toHaveBeenCalledTimes(1);
  expect(document.body.innerHTML).not.toContain('ephemeral-secret');
  expect(document.querySelector('a')).toBeNull();

  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  expect(stopSpy).toHaveBeenCalledTimes(1);

  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  clickSpy.mockRestore();
  stopSpy.mockRestore();
});

it('detects macOS, Windows, and Android technician environments accurately', () => {
  expect(
    detectTechnicianPlatform(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
    )
  ).toBe('macos');
  expect(
    detectTechnicianPlatform(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
    )
  ).toBe('windows');
  expect(
    detectTechnicianPlatform(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36'
    )
  ).toBe('android');
  expect(
    detectTechnicianPlatform(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
    )
  ).toBe('other');
});

it('switches validated launch URI to dedicated binary file-transfer mode while preserving key, password and alias', () => {
  const rawUri = 'rustdesk://connect/124728515@179.199.142.157:21116?key=public%2Bkey&password=ephemeral-secret';
  const fileTransferUri = withRustDeskLaunchAction(
    withRustDeskPeerAlias(rawUri, 'BURGUER PLUS - SERVIDOR'),
    'file-transfer'
  );
  const parsed = new URL(fileTransferUri);
  expect(parsed.protocol).toBe('rustdesk:');
  expect(parsed.hostname).toBe('file-transfer');
  expect(parsed.pathname).toBe('/124728515@179.199.142.157:21116');
  expect(parsed.searchParams.get('key')).toBe('public+key');
  expect(parsed.searchParams.get('password')).toBe('ephemeral-secret');
  expect(parsed.searchParams.get('alias')).toBe('BURGUER PLUS - SERVIDOR');
});

it('uses xpoint-rustdesk:// exclusive bridge scheme on macOS only when explicitly enabled by technician', () => {
  const macUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const rawUri = 'rustdesk://connect/124728515@179.199.142.157:21116?key=public%2Bkey&alias=BURGUER+PLUS+-+SERVIDOR';

  expect(buildPlatformLaunchUri(rawUri, macUa)).toBe(rawUri);

  setMacBridgeExclusiveSchemeEnabled(true);
  expect(buildPlatformLaunchUri(rawUri, macUa)).toBe(
    'xpoint-rustdesk://connect/124728515@179.199.142.157:21116?key=public%2Bkey&alias=BURGUER+PLUS+-+SERVIDOR'
  );
});

it('builds an automated macOS script with LF line endings that installs XPointRustDeskBridge.app, syncs peer aliases, prevents pasteboard file corruption, and tunes VideoToolbox + App Nap', () => {
  const script = buildRustDeskPeerAliasMacCommand('124728515', 'BURGUER PLUS - SERVIDOR');
  expect(script).not.toContain('\r\n');
  expect(script).toContain('Library/Preferences/com.carriez.RustDesk');
  expect(script).toContain('XPointRustDeskBridge.app');
  expect(script).toContain('br.com.xpoint.rustdesk-bridge');
  expect(script).toContain('xpoint-rustdesk');
  expect(script).toContain('osacompile');
  expect(script).toContain('codesign --force --deep --sign -');
  expect(script).toContain('com.carriez.RustDesk');
  expect(script).toContain('124728515');
  expect(script).toContain('BURGUER PLUS - SERVIDOR');
  // File transfer extension/corruption protections on macOS:
  expect(script).toContain("'enable-file-copy-paste', \"'N'\"");
  expect(script).toContain("'enable-file-copy-paste', 'false'");
  expect(script).toContain("'disable_clipboard', 'false'");
  expect(script).toContain('.rustdesk_');
  expect(script).toContain('DSDontWriteNetworkStores');
  // macOS performance & anti-App Nap socket protection:
  expect(script).toContain('NSAppSleepDisabled');
  expect(script).toContain('enable-hwcodec');
  expect(script).toContain('enable-abr');
  expect(script).toContain('force-always-relay');

  const globalMac = buildRustDeskTechnicianDefaultsMacCommand();
  expect(globalMac).toContain('XPointRustDeskBridge.app');
  expect(buildRustDeskBulkAliasSyncMacCommand([{ rustdeskId: '247357244', alias: 'X-POINT - SERVER' }])).toContain(
    'X-POINT - SERVER'
  );

  // Verify embedded JXA scripts (bridge.js and sync.js) parse and execute accurately against a virtual macOS filesystem
  const bridgeMatch = script.match(/cat <<'__XPOINT_BRIDGE_EOF__' > "\$BRIDGE_JS"\n([\s\S]*?)\n__XPOINT_BRIDGE_EOF__/);
  const syncMatch = script.match(/cat <<'__XPOINT_SYNC_EOF__' > "\$SYNC_JS"\n([\s\S]*?)\n__XPOINT_SYNC_EOF__/);
  expect(bridgeMatch?.[1]).toBeTruthy();
  expect(syncMatch?.[1]).toBeTruthy();

  const vfs = new Map<string, string>();
  vfs.set('/tmp/.rustdesk_corrupted_uuid', '');
  vfs.set(
    '/Users/tecnico/Library/Application Support/XPointRustDeskBridge/peers.json',
    JSON.stringify([{ id: '124728515', name: 'BURGUER PLUS - SERVIDOR' }])
  );
  const launchedTasks: Array<{ path: string; args: string[] }> = [];

  const wrapVal = (v: unknown): Record<string, unknown> => ({
    __val: v,
    isNil: () => v === null || v === undefined,
    get stringByDeletingLastPathComponent() {
      return typeof v === 'string' && v.includes('/') ? wrapVal(v.slice(0, v.lastIndexOf('/'))) : wrapVal('');
    },
    writeToFileAtomicallyEncodingError: (p: { __val: string }) => {
      vfs.set(p.__val, String(v));
      return true;
    },
    dataUsingEncoding: () => ({
      base64EncodedStringWithOptions: () => wrapVal(Buffer.from(String(v), 'utf8').toString('base64')),
    }),
  });

  const mockDollar = Object.assign((v: unknown) => wrapVal(v), {
    NSUTF8StringEncoding: 4,
    NSHomeDirectory: () => wrapVal('/Users/tecnico'),
    NSFileManager: {
      defaultManager: {
        createDirectoryAtPathWithIntermediateDirectoriesAttributesError: () => true,
        fileExistsAtPath: (p: { __val: string }) => vfs.has(p.__val),
        removeItemAtPathError: (p: { __val: string }) => {
          vfs.delete(p.__val);
          return true;
        },
        contentsOfDirectoryAtPathError: (dir: { __val: string }) => {
          const prefix = dir.__val.endsWith('/') ? dir.__val : `${dir.__val}/`;
          const names = [...vfs.keys()]
            .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
            .map((k) => k.slice(prefix.length));
          return {
            isNil: () => false,
            count: names.length,
            objectAtIndex: (idx: number) => wrapVal(names[idx]),
          };
        },
      },
    },
    NSString: {
      stringWithContentsOfFileEncodingError: (p: { __val: string }) => wrapVal(vfs.get(p.__val) ?? null),
      alloc: {
        initWithDataEncoding: (d: { __buf: Buffer }) => wrapVal(d.__buf.toString('utf8')),
      },
    },
    NSData: {
      alloc: {
        initWithBase64EncodedStringOptions: (b64: { __val: string }) => ({
          isNil: () => false,
          __buf: Buffer.from(b64.__val, 'base64'),
        }),
      },
    },
    NSPipe: { pipe: {} },
    NSTask: {
      alloc: {
        get init() {
          const taskObj = {
            launchPath: { __val: '' },
            arguments: { __val: [] as string[] },
            terminationStatus: 0,
            get launch() {
              launchedTasks.push({ path: taskObj.launchPath.__val, args: taskObj.arguments.__val });
              return undefined;
            },
            waitUntilExit: undefined,
          };
          return taskObj;
        },
      },
    },
    LSSetDefaultHandlerForURLScheme: () => 0,
    NSURL: { fileURLWithPath: (p: { __val: string }) => p },
    NSWorkspace: { sharedWorkspace: { respondsToSelector: () => false } },
  });

  const mockObjC = {
    import: () => {},
    unwrap: (x: unknown) => (x && typeof x === 'object' && '__val' in x ? (x as { __val: unknown }).__val : x),
  };

  // 1) Execute sync.js in virtual macOS environment
  const runSync = new Function('ObjC', '$', `${syncMatch![1]}\nreturn run;`)(mockObjC, mockDollar) as (
    argv: string[]
  ) => void;
  runSync([
    '/Users/tecnico/Library/Application Support/XPointRustDeskBridge/peers.json',
    '/Users/tecnico/Applications/XPointRustDeskBridge.app',
  ]);

  expect(vfs.has('/tmp/.rustdesk_corrupted_uuid')).toBe(false);
  const rd2Toml = vfs.get('/Users/tecnico/Library/Preferences/com.carriez.RustDesk/RustDesk2.toml') ?? '';
  expect(rd2Toml).toContain("enable-hwcodec = 'Y'");
  expect(rd2Toml).toContain("enable-abr = 'Y'");
  expect(rd2Toml).toContain("enable-file-copy-paste = 'N'");
  expect(rd2Toml).toContain("force-always-relay = 'Y'");

  const keyedB64 = Buffer.from(
    '124728515@179.199.142.157:21116?key=6qc86QUPst9+H4QjXyQvSLPbGU6ef25iO+ESoi3figk=',
    'utf8'
  ).toString('base64');
  const syncedPeerToml =
    vfs.get(`/Users/tecnico/Library/Preferences/com.carriez.RustDesk/peers/base64_${keyedB64}.toml`) ?? '';
  expect(syncedPeerToml).toContain("alias = 'BURGUER PLUS - SERVIDOR'");
  expect(syncedPeerToml).toContain('disable_clipboard = false');
  expect(syncedPeerToml).toContain('enable-file-copy-paste = false');
  expect(syncedPeerToml).toContain("hostname = ''");
  expect(syncedPeerToml).toContain("local_dir = '/Users/tecnico/Downloads'");

  // 2) Execute bridge.js simulating clicking Conectar on a brand-new renamed client on macOS
  const runBridge = new Function('ObjC', '$', `${bridgeMatch![1]}\nreturn run;`)(mockObjC, mockDollar) as (
    argv: string[]
  ) => void;
  runBridge([
    'xpoint-rustdesk://connect/99902318@179.199.142.157:21116?key=6qc86QUPst9%2BH4QjXyQvSLPbGU6ef25iO%2BESoi3figk%3D&password=sec%26ret&alias=MICROSOFT-1',
  ]);

  expect(launchedTasks).toHaveLength(1);
  expect(launchedTasks[0]).toEqual({
    path: '/usr/bin/open',
    args: [
      '-b',
      'com.carriez.RustDesk',
      'rustdesk://connect/99902318@179.199.142.157:21116?key=6qc86QUPst9%2BH4QjXyQvSLPbGU6ef25iO%2BESoi3figk%3D&password=sec%26ret',
    ],
  });
  const dynamicB64 = Buffer.from(
    '99902318@179.199.142.157:21116?key=6qc86QUPst9+H4QjXyQvSLPbGU6ef25iO+ESoi3figk=',
    'utf8'
  ).toString('base64');
  const dynamicPeerToml =
    vfs.get(`/Users/tecnico/Library/Preferences/com.carriez.RustDesk/peers/base64_${dynamicB64}.toml`) ?? '';
  expect(dynamicPeerToml).toContain("alias = 'MICROSOFT-1'");
  expect(dynamicPeerToml).toContain("hostname = ''");
  expect(dynamicPeerToml).toContain('enable-file-copy-paste = false');

  // 3) Execute bridge.js simulating dedicated binary file-transfer launch on macOS
  runBridge([
    'rustdesk://file-transfer/1769246575@179.199.142.157:21116?key=6qc86QUPst9%2BH4QjXyQvSLPbGU6ef25iO%2BESoi3figk%3D&password=ftpass&alias=EDILZA',
  ]);
  expect(launchedTasks).toHaveLength(2);
  expect(launchedTasks[1]).toEqual({
    path: '/usr/bin/open',
    args: [
      '-b',
      'com.carriez.RustDesk',
      'rustdesk://file-transfer/1769246575@179.199.142.157:21116?key=6qc86QUPst9%2BH4QjXyQvSLPbGU6ef25iO%2BESoi3figk%3D&password=ftpass',
    ],
  });
  const ftB64 = Buffer.from(
    '1769246575@179.199.142.157:21116?key=6qc86QUPst9+H4QjXyQvSLPbGU6ef25iO+ESoi3figk=',
    'utf8'
  ).toString('base64');
  expect(vfs.get(`/Users/tecnico/Library/Preferences/com.carriez.RustDesk/peers/base64_${ftB64}.toml`) ?? '').toContain(
    "alias = 'EDILZA'"
  );
});
